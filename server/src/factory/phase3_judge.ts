/**
 * Screenshot judge. Compares playground captures with the locked reference shots
 * and writes the result to the Floor ledger. Vision-model judging stays off
 * unless the Floor turns it on and raises its cap.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { HttpError } from "../auth";
import { isVerifiedHumanActor } from "./actor";
import { enforceDanChecks, listDanChecks } from "./phase3_checks";
import { getFloor } from "./floors";
import { readEntries } from "./ledger";
import { activeKit, styleOptionFromKit } from "./phase3_lock";
import { recordPhase3Ledger } from "./phase3_log";
import {
  JUDGE_VIEWPORTS,
  judgeMatrix,
  renderStylePlayground,
  shotId,
  type JudgeState,
  type JudgeTheme,
  type JudgeViewport,
} from "./phase3_playground";
import { assertPhase3Flag, assertUnderCap, getPhase3Settings } from "./phase3_settings";

export type ShotCapture = { png: Uint8Array; text: string };

export type CaptureRequest = {
  html: string;
  viewport: JudgeViewport;
  width: number;
  height: number;
  theme: JudgeTheme;
  state: JudgeState;
};

export type CaptureFn = (shot: CaptureRequest) => Promise<ShotCapture>;

export type VisionFn = (shot: { png: Uint8Array; text: string }) => Promise<{ note: string }>;

export type JudgeShotResult = {
  viewport: JudgeViewport;
  theme: JudgeTheme;
  state: JudgeState;
  pass: boolean;
  sha256: string;
  reason?: string;
};

export type JudgeReport = {
  pass: boolean;
  optionId: string;
  shots: JudgeShotResult[];
  danChecks: ReturnType<typeof enforceDanChecks>;
  vision: { ran: boolean; reason?: string };
  entryId: string;
};

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function compareShot(capturedSha: string, referenceSha: string | undefined): { pass: boolean; reason?: string } {
  if (!referenceSha) return { pass: false, reason: "no reference screenshot" };
  if (capturedSha !== referenceSha) return { pass: false, reason: "differs from the reference screenshot" };
  return { pass: true };
}

export function countScreenshotRuns(floorId: string): number {
  return readEntries(floorId).filter((entry) => entry.data?.phase3 === "screenshot_judge").length;
}

function countVisionRuns(floorId: string): number {
  return readEntries(floorId).filter((entry) => {
    const vision = (entry.data as { vision?: { ran?: boolean } } | undefined)?.vision;
    return vision?.ran === true;
  }).length;
}

type PwPage = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: (fn: (arg: { theme: string; state: string }) => void, arg: { theme: string; state: string }) => Promise<void>;
  locator: (sel: string) => { innerText: () => Promise<string> };
  screenshot: (opts: { type: "png" }) => Promise<Uint8Array>;
};

type PwBrowser = {
  newPage: (opts: { viewport: { width: number; height: number } }) => Promise<PwPage>;
  close: () => Promise<void>;
};

type PwModule = {
  chromium: {
    launch: (opts: { headless: boolean; args: string[] }) => Promise<PwBrowser>;
  };
};

async function loadPlaywright(): Promise<PwModule> {
  const dynamic = new Function("name", "return import(name)") as (name: string) => Promise<PwModule>;
  const names = ["playwright", "@playwright/test"];
  const checkout = join(import.meta.dir, "../../../web/node_modules/playwright/index.mjs");
  if (existsSync(checkout)) names.push(pathToFileURL(checkout).href);
  for (const name of names) {
    try {
      return await dynamic(name);
    } catch {
      /* try the next resolver */
    }
  }
  throw new HttpError(500, "playwright is not available");
}

export async function captureWithPlaywright(shot: CaptureRequest): Promise<ShotCapture> {
  const pw = await loadPlaywright();
  const browser = await pw.chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const page = await browser.newPage({ viewport: { width: shot.width, height: shot.height } });
    await page.setContent(shot.html, { waitUntil: "load" });
    await page.evaluate(
      (arg) => {
        const root = (globalThis as { document?: { documentElement: { dataset: Record<string, string> } } }).document;
        if (!root) return;
        root.documentElement.dataset.theme = arg.theme;
        root.documentElement.dataset.state = arg.state;
      },
      { theme: shot.theme, state: shot.state },
    );
    const text = await page.locator("body").innerText();
    const png = await page.screenshot({ type: "png" });
    return { png, text };
  } finally {
    await browser.close();
  }
}

export async function runScreenshotJudge(input: {
  floorId: string;
  actor: unknown;
  capture?: CaptureFn;
  vision?: VisionFn | null;
}): Promise<JudgeReport> {
  if (!isVerifiedHumanActor(input.actor)) throw new HttpError(403, "verified human session required");
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertPhase3Flag(floor.id, "screenshotJudge");
  assertUnderCap(floor.id, "screenshotRuns", countScreenshotRuns(floor.id));
  const kit = activeKit(floor.id);
  if (!kit) throw new HttpError(409, "design is not locked");
  const html = renderStylePlayground(styleOptionFromKit(kit));
  const capture = input.capture || captureWithPlaywright;
  const shots: JudgeShotResult[] = [];
  const visible: Array<{ viewport: JudgeViewport; theme: JudgeTheme; state: JudgeState; text: string }> = [];
  let firstPng: Uint8Array | null = null;
  for (const key of judgeMatrix()) {
    const size = JUDGE_VIEWPORTS[key.viewport];
    const taken = await capture({
      html,
      viewport: key.viewport,
      width: size.width,
      height: size.height,
      theme: key.theme,
      state: key.state,
    });
    if (!firstPng) firstPng = taken.png;
    const sha256 = sha256Bytes(taken.png);
    const reference = kit.referenceScreenshots.find((shot) => shotId(shot) === shotId(key));
    const compared = compareShot(sha256, reference?.sha256);
    shots.push({
      viewport: key.viewport,
      theme: key.theme,
      state: key.state,
      pass: compared.pass,
      sha256,
      ...(compared.reason ? { reason: compared.reason } : {}),
    });
    visible.push({ ...key, text: taken.text });
  }
  const danChecks = enforceDanChecks(listDanChecks(floor.id), visible);
  const settings = getPhase3Settings(floor.id);
  let vision: JudgeReport["vision"] = { ran: false, reason: "vision model judging is off" };
  if (settings.visionModelJudge === true) {
    const used = countVisionRuns(floor.id);
    if (settings.caps.visionJudgeRuns <= 0 || used >= settings.caps.visionJudgeRuns) {
      vision = { ran: false, reason: `visionJudgeRuns cap is ${settings.caps.visionJudgeRuns}` };
    } else if (input.vision && firstPng && visible[0]) {
      await input.vision({ png: firstPng, text: visible[0].text });
      vision = { ran: true };
    }
  }
  const pass = shots.every((shot) => shot.pass) && danChecks.ok;
  const entry = recordPhase3Ledger({
    floorId: floor.id,
    kind: "note",
    actor: { type: "human", id: input.actor.id },
    stage: "ui_judge",
    evidence: shots.map((shot) => ({
      type: "screenshot" as const,
      ref: `playground/${shot.viewport}/${shot.theme}/${shot.state}`,
      sha256: shot.sha256,
    })),
    evidenceNote: pass ? "screenshot judge passed" : "screenshot judge found gaps",
    data: {
      phase3: "screenshot_judge",
      pass,
      optionId: kit.optionId,
      shots,
      danChecks: danChecks.results,
      vision,
    },
    source: "human",
  });
  return {
    pass,
    optionId: kit.optionId,
    shots,
    danChecks,
    vision,
    entryId: entry.id,
  };
}
