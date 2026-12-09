/**
 * Phase 3: spec validation, request mapping, contrast, icon sizes,
 * human-only design lock, and the default-off setting.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { HttpError } from "../../src/auth";
import * as auth from "../../src/auth";
import { app } from "../../src/app";
import { _resetBotsStoreForTests } from "../../src/bots";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { enforceDanChecks, addDanUiCheck, listDanChecks, parseDanCorrection } from "../../src/factory/phase3_checks";
import {
  checkDesignPack,
  checkIconSizes,
  checkTextContrast,
  contrastRatio,
  formatContrastRatio,
  meetsContrast,
  passingPalette,
  proposeDesignPack,
  ICON_SOURCE_SIZE,
  LARGE_TEXT_MIN,
  NORMAL_TEXT_MIN,
} from "../../src/factory/phase3_design";
import { compareShot, runScreenshotJudge, sha256Bytes, type CaptureRequest } from "../../src/factory/phase3_judge";
import { activeKit, approveDesignLock, reviseFrozenKit } from "../../src/factory/phase3_lock";
import { _phase3LogPathForTests, _resetPhase3ForTests } from "../../src/factory/phase3_log";
import { judgeMatrix, optionColorLiterals, renderStylePlayground, shotId } from "../../src/factory/phase3_playground";
import { defaultsForPhase3, getPhase3Settings, patchPhase3Settings, phase3DefaultsOff } from "../../src/factory/phase3_settings";
import {
  acceptanceIssues,
  latestSpec,
  listSpecVersions,
  listSpikes,
  saveSpecPart1,
  saveSpike,
  validateSpecPart1,
  type SpecPart1,
} from "../../src/factory/phase3_specs";
import { saveDesignPack as savePack } from "../../src/factory/phase3_design";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const human = () => verifiedHumanFromSession({ sub: "operator" });
const PASSWORD = "Factory-phase3-auth-ok-1!";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetPhase3ForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function floor(name = "Phase Three") {
  return createFloor({
    name,
    idea: "A small app with a list and a detail view",
    createdBy: { type: "human", id: "operator" },
  });
}

function readySpec(): SpecPart1 {
  return {
    requestItems: [{ id: "r1", text: "Export a PDF report" }],
    features: [
      {
        id: "feat1",
        title: "Export the PDF report",
        summary: "Writes a file the operator can download",
        requestIds: ["r1"],
      },
    ],
    architecture: {
      stack: ["typescript"],
      data: ["json file"],
      apis: ["GET /items"],
      services: ["worker"],
    },
    acceptance: [
      {
        id: "ac1",
        statement: "The export screen must reject an empty title",
        requestIds: ["r1"],
      },
    ],
    screens: [
      { id: "export", name: "Export", requestIds: ["r1"] },
      { id: "list", name: "List", requestIds: ["r1"] },
      { id: "detail", name: "Detail", requestIds: ["r1"] },
    ],
  };
}

function gappedSpec(): SpecPart1 {
  return {
    requestItems: [
      { id: "r1", text: "Export a PDF report for the account" },
      { id: "r2", text: "Keyboard shortcut for search" },
      { id: "r3", text: "Remember the last folder" },
    ],
    features: [
      {
        id: "feat_export",
        title: "Export the PDF report",
        summary: "Writes a downloadable file",
        requestIds: [],
      },
      {
        id: "feat_search",
        title: "Unrelated calendar widget",
        summary: "Shows a month grid",
        requestIds: ["r2"],
      },
    ],
    architecture: {
      stack: ["typescript"],
      data: ["json file"],
      apis: ["GET /items"],
      services: ["worker"],
    },
    acceptance: [
      {
        id: "ac_ready",
        statement: "The home screen must display the word Ready",
        requestIds: [],
      },
    ],
    screens: [
      { id: "export", name: "Export", requestIds: [] },
      { id: "search", name: "Search", requestIds: [] },
      { id: "settings", name: "Settings", requestIds: [] },
    ],
  };
}

function refsFor(bytesFor: (shot: ReturnType<typeof judgeMatrix>[number]) => Uint8Array) {
  return judgeMatrix().map((shot) => ({
    viewport: shot.viewport,
    theme: shot.theme,
    state: shot.state,
    sha256: sha256Bytes(bytesFor(shot)),
    ref: `shots/${shot.viewport}-${shot.theme}-${shot.state}.png`,
  }));
}

function enable(id: string, patch: Parameters<typeof patchPhase3Settings>[1]) {
  return patchPhase3Settings(id, patch, human());
}

describe("spec validation", () => {
  test("a checkable criterion passes and a vague one is flagged", () => {
    expect(acceptanceIssues("The login screen must reject an empty password")).toEqual([]);
    const vague = acceptanceIssues("The app should feel fast and intuitive");
    expect(vague).toContain("fast");
    expect(vague).toContain("intuitive");
    expect(vague).toContain("should without a measurable outcome");

    const spec = readySpec();
    spec.acceptance[0] = {
      id: "ac1",
      statement: "The app should feel fast and intuitive",
      requestIds: ["r1"],
    };
    const report = validateSpecPart1(spec);
    expect(report.ok).toBe(false);
    expect(report.vague.map((item) => item.id)).toEqual(["ac1"]);
    expect(report.structural).toEqual([]);
  });
});

describe("request to spec mapping", () => {
  test("reports request items with no spec item and spec items with no request item", () => {
    const report = validateSpecPart1(gappedSpec());
    expect(report.requestItemsWithoutSpec.map((item) => item.id)).toEqual(["r3"]);
    expect(report.specItemsWithoutRequest.map((item) => item.id).sort()).toEqual(["ac_ready", "settings"]);
    expect(report.requestItemsWithoutSpec[0]?.text).toMatch(/folder/);
  });
});

describe("contrast and icon sizes", () => {
  test("WCAG AA thresholds and the passing palette", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 1);
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 1);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(meetsContrast(NORMAL_TEXT_MIN, "normal")).toBe(true);
    expect(meetsContrast(NORMAL_TEXT_MIN - 0.01, "normal")).toBe(false);
    expect(meetsContrast(LARGE_TEXT_MIN, "large")).toBe(true);
    expect(meetsContrast(LARGE_TEXT_MIN - 0.01, "large")).toBe(false);
    const palette = passingPalette();
    expect(checkTextContrast(palette.light, "light")).toEqual([]);
    expect(checkTextContrast(palette.dark, "dark")).toEqual([]);
    const weak = { ...palette.light, text: "#ffffff" };
    expect(checkTextContrast(weak, "light").join(" ")).toMatch(/text on background/);
  });

  test("a failing ratio is not printed as if it met the threshold", () => {
    expect(formatContrastRatio(2.995, LARGE_TEXT_MIN)).toBe("2.99");
    expect(formatContrastRatio(4.499, NORMAL_TEXT_MIN)).toBe("4.49");
    expect(Number(formatContrastRatio(2.995, LARGE_TEXT_MIN))).toBeLessThan(LARGE_TEXT_MIN);
    expect(formatContrastRatio(LARGE_TEXT_MIN, LARGE_TEXT_MIN)).toBe("3.00");
    const weakHeading = { ...passingPalette().light, heading: "#959595" };
    const heading = checkTextContrast(weakHeading, "light").find((line) => line.includes("heading on background"));
    expect(heading).toBe("light heading on background is 2.99:1, below 3:1");
  });

  test("the 1024 source and the generated sizes must match", () => {
    const pack = proposeDesignPack(["Export", "List", "Detail"]);
    expect(checkIconSizes(pack.assets.appIcon)).toEqual([]);
    expect(pack.assets.appIcon.source.width).toBe(ICON_SOURCE_SIZE);
    const source = structuredClone(pack.assets.appIcon);
    source.source.width = 512;
    expect(checkIconSizes(source).join(" ")).toMatch(/1024/);
    const missing = structuredClone(pack.assets.appIcon);
    missing.sizes = missing.sizes.filter((slot) => slot.width !== 180);
    expect(checkIconSizes(missing).join(" ")).toMatch(/180/);
    const wide = structuredClone(pack.assets.appIcon);
    wide.sizes[0]!.height = 8;
    expect(checkIconSizes(wide).join(" ")).toMatch(/not square/);
  });

  test("a pack needs every item, passing contrast, and a mockup per spec screen", () => {
    const names = ["Export", "List", "Detail"];
    const pack = proposeDesignPack(names);
    expect(checkDesignPack(pack, names).ok).toBe(true);
    const one = structuredClone(pack);
    one.options = one.options.slice(0, 1);
    expect(checkDesignPack(one, names).ok).toBe(false);
    const bare = structuredClone(pack);
    bare.assets.splash.ref = "";
    expect(checkDesignPack(bare, names).missing.join(" ")).toMatch(/splash/);
    expect(checkDesignPack(pack, ["Export", "List", "Detail", "Extra", "More", "Sixth"]).mockupProblems.join(" ")).toMatch(/Sixth/);
  });
});

describe("phase 3 defaults", () => {
  test("DevCon1 Floors start with every phase 3 feature off and caps at 0", () => {
    expect(phase3DefaultsOff(defaultsForPhase3(true))).toBe(true);
    expect(phase3DefaultsOff(defaultsForPhase3(false))).toBe(true);
    expect(defaultsForPhase3(true).caps).toEqual({
      specRevisions: 0,
      designRevisions: 0,
      screenshotRuns: 0,
      visionJudgeRuns: 0,
    });
    expect(defaultsForPhase3(true).visionModelJudge).toBe(false);
    const devcon = floor("Devcon Defaults");
    expect(devcon.isDevcon1).toBe(true);
    expect(phase3DefaultsOff(getPhase3Settings(devcon.id))).toBe(true);
    const product = createFloor({
      name: "Product Defaults",
      idea: "A product floor keeps the same off defaults",
      createdBy: { type: "human", id: "operator" },
      isDevcon1: false,
    });
    expect(product.isDevcon1).toBe(false);
    expect(getPhase3Settings(product.id).screenshotJudge).toBe(false);
    expect(getPhase3Settings(product.id).caps.screenshotRuns).toBe(0);
    expect(() => saveSpecPart1(devcon.id, readySpec(), human())).toThrow(/specStage is off/);
  });
});

describe("design lock", () => {
  test("only a verified human can approve, and the kit stays frozen", () => {
    const created = floor("Lock Floor");
    enable(created.id, { specStage: true, designPack: true, stylePlayground: true });
    const spec = saveSpecPart1(created.id, readySpec(), human());
    expect(spec.validation.ok).toBe(true);
    const pack = proposeDesignPack(readySpec().screens.map((screen) => screen.name));
    const design = savePack(created.id, pack, human(), readySpec().screens.map((screen) => screen.name));
    expect(design.check.ok).toBe(true);
    const refs = refsFor(() => new Uint8Array([1, 2, 3]));
    const bot = { type: "bot" as const, id: "worker" };
    expect(() =>
      approveDesignLock(
        created.id,
        { specVersion: 1, designVersion: 1, chosenOptionId: "plain", referenceScreenshots: refs },
        bot,
      ),
    ).toThrow(/bot actors cannot approve/);
    expect(() =>
      approveDesignLock(
        created.id,
        { specVersion: 1, designVersion: 1, chosenOptionId: "plain", referenceScreenshots: refs },
        { type: "human", id: "operator" },
      ),
    ).toThrow(/verified human/);
    const kit = approveDesignLock(
      created.id,
      { specVersion: spec.row.version, designVersion: design.row.version, chosenOptionId: "plain", referenceScreenshots: refs },
      human(),
    );
    expect(kit.optionId).toBe("plain");
    expect(kit.tokens.mood).toBe("Quiet and direct");
    expect(() => reviseFrozenKit(created.id, { mood: "Changed" })).toThrow(/frozen/);
    const edited = structuredClone(pack);
    edited.options[0]!.mood = "Changed later";
    savePack(created.id, edited, human(), readySpec().screens.map((screen) => screen.name));
    expect(activeKit(created.id)?.tokens.mood).toBe("Quiet and direct");
    expect(() =>
      approveDesignLock(
        created.id,
        { specVersion: 1, designVersion: 2, chosenOptionId: "plain", referenceScreenshots: refs },
        bot,
      ),
    ).toThrow(/bot/);
    expect(activeKit(created.id)?.designVersion).toBe(1);
    const again = approveDesignLock(
      created.id,
      { specVersion: 1, designVersion: 2, chosenOptionId: "plain", referenceScreenshots: refs },
      human(),
    );
    expect(again.tokens.mood).toBe("Changed later");
    expect(again.designVersion).toBe(2);
    const signoff = readEntries(created.id).filter((entry) => entry.kind === "signoff");
    expect(signoff.length).toBe(2);
    expect(signoff[0]?.data?.role).toBe("diamond1");
  });
});

describe("append-only spec, spike, playground, and screenshot judge", () => {
  test("spec versions only grow, and a claim needs a source", () => {
    const created = floor("Spec Log");
    enable(created.id, { specStage: true });
    saveSpecPart1(created.id, readySpec(), human());
    saveSpecPart1(created.id, readySpec(), human());
    const path = _phase3LogPathForTests("spec1", created.id);
    const text = readFileSync(path, "utf8");
    const lines = text.split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(listSpecVersions(created.id).map((row) => row.version)).toEqual([1, 2]);
    expect(latestSpec(created.id)?.version).toBe(2);
    writeFileSync(path, text.replace("Export", "XXXXXX"));
    expect(() => listSpecVersions(created.id)).toThrow(/integrity/);

    const other = floor("Spike Log");
    enable(other.id, { specStage: true });
    expect(() =>
      saveSpike(other.id, { claims: [{ text: "It fits", source: { type: "note", ref: "" } }], questions: [] }, human()),
    ).toThrow(/source/);
    expect(listSpikes(other.id)).toHaveLength(0);
    const saved = saveSpike(
      other.id,
      {
        claims: [{ text: "The sample file fits in memory", source: { type: "note", ref: "notes/size" } }],
        questions: [
          { text: "Is the path stable?", answered: false },
          { text: "Does the parser finish?", answered: true, answer: "Yes" },
        ],
      },
      human(),
    );
    expect(saved.report.ok).toBe(true);
    expect(saved.report.unanswered.map((item) => item.text)).toEqual(["Is the path stable?"]);
  });

  test("the playground page uses only that option's tokens and the real controls", () => {
    const option = proposeDesignPack(["Export", "List", "Detail"]).options[0]!;
    const html = renderStylePlayground(option);
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('type="range"');
    expect(html).toContain('type="text"');
    expect(html).toContain("<button");
    expect(html).toContain("<article");
    for (const state of ["default", "pressed", "disabled", "loading", "error", "empty"]) {
      expect(html).toContain(`data-shot="${state}"`);
    }
    expect(html).toContain("Nothing here yet");
    expect(html).toContain("Retry");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("disabled");
    const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] || "";
    const rest = style.replace(/\/\* tokens \*\/[\s\S]*?\/\* end tokens \*\//, "");
    expect(rest).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(rest).not.toMatch(/\b(white|black|red|blue|green|gray|grey|rgb|hsl)\b/i);
    for (const color of optionColorLiterals(option)) {
      expect(style.toLowerCase()).toContain(color);
    }
    expect(html).toContain("data-theme=dark");
    expect(html).toContain("data-theme=light");
  });

  test("the judge compares reference shots, enforces UI corrections, and leaves vision off", async () => {
    const created = floor("Judge Floor");
    enable(created.id, {
      specStage: true,
      designPack: true,
      stylePlayground: true,
      screenshotJudge: true,
      caps: { screenshotRuns: 2 },
    });
    saveSpecPart1(created.id, readySpec(), human());
    const names = readySpec().screens.map((screen) => screen.name);
    const pack = proposeDesignPack(names);
    savePack(created.id, pack, human(), names);
    const bytes = (shot: { viewport: string; theme: string; state: string }) =>
      new Uint8Array(Buffer.from(`png-${shot.viewport}-${shot.theme}-${shot.state}`));
    const refs = refsFor(bytes);
    approveDesignLock(
      created.id,
      { specVersion: 1, designVersion: 1, chosenOptionId: "plain", referenceScreenshots: refs },
      human(),
    );
    expect(() => addDanUiCheck(created.id, 'Show "Retry" on the error state', { type: "bot", id: "worker" })).toThrow(/bot/);
    addDanUiCheck(created.id, 'Show "Retry" on the error state', human());
    expect(parseDanCorrection('Show "Retry" on the error state').appliesTo.state).toBe("error");
    let visionCalls = 0;
    const capture = async (shot: CaptureRequest) => ({
      png: bytes(shot),
      text: shot.state === "error" ? "Retry now" : "Nothing here yet",
    });
    const passed = await runScreenshotJudge({
      floorId: created.id,
      actor: human(),
      capture,
      vision: async () => {
        visionCalls += 1;
        return { note: "unused" };
      },
    });
    expect(visionCalls).toBe(0);
    expect(passed.vision.ran).toBe(false);
    expect(passed.pass).toBe(true);
    expect(passed.danChecks.ok).toBe(true);
    const notes = readEntries(created.id).filter((entry) => entry.data?.phase3 === "screenshot_judge");
    expect(notes).toHaveLength(1);

    const missed = await runScreenshotJudge({
      floorId: created.id,
      actor: human(),
      capture: async () => ({ png: new Uint8Array([9, 9, 9]), text: "Empty" }),
    });
    expect(missed.pass).toBe(false);
    expect(missed.shots.some((shot) => shot.reason === "differs from the reference screenshot")).toBe(true);
    expect(missed.danChecks.ok).toBe(false);
    expect(readEntries(created.id).filter((entry) => entry.data?.phase3 === "screenshot_judge")).toHaveLength(2);
    expect(() =>
      runScreenshotJudge({
        floorId: created.id,
        actor: human(),
        capture: async () => ({ png: bytes({ viewport: "small", theme: "light", state: "empty" }), text: "Retry" }),
      }),
    ).toThrow(/screenshotRuns cap is 2/);

    const plain = enforceDanChecks(
      [{ id: "ui_x", text: "Make it nicer", expectText: [], forbidText: [], appliesTo: {} }],
      [{ viewport: "small", theme: "light", state: "empty", text: "Nothing here yet" }],
    );
    expect(plain.results[0]?.reason).toMatch(/not checkable/);
    expect(compareShot("abc", undefined).reason).toBe("no reference screenshot");
  });

  test("vision judging runs only when the flag and the cap allow it", async () => {
    const created = floor("Vision Floor");
    enable(created.id, {
      specStage: true,
      designPack: true,
      screenshotJudge: true,
      visionModelJudge: true,
      caps: { screenshotRuns: 1, visionJudgeRuns: 1 },
    });
    saveSpecPart1(created.id, readySpec(), human());
    const names = readySpec().screens.map((screen) => screen.name);
    savePack(created.id, proposeDesignPack(names), human(), names);
    const bytes = () => new Uint8Array([4, 5, 6]);
    approveDesignLock(
      created.id,
      {
        specVersion: 1,
        designVersion: 1,
        chosenOptionId: "plain",
        referenceScreenshots: refsFor(bytes),
      },
      human(),
    );
    let notes = 0;
    const report = await runScreenshotJudge({
      floorId: created.id,
      actor: human(),
      capture: async (shot) => ({ png: bytes(), text: shot.state === "error" ? "Retry" : "ok" }),
      vision: async () => {
        notes += 1;
        return { note: "looks aligned" };
      },
    });
    expect(notes).toBe(1);
    expect(report.vision.ran).toBe(true);
    expect(report.pass).toBe(true);
  });
});

describe("phase 3 routes", () => {
  function req(method: string, path: string, token: string | undefined, body?: unknown) {
    const write = method !== "GET" && method !== "HEAD";
    const csrf = "csrf-phase3-ok";
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (write && token && token.split(".").length >= 3) {
      headers.cookie = `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`;
      headers.origin = "http://127.0.0.1";
      headers[CSRF_HEADER] = csrf;
    } else if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    return app.request(
      new Request(`http://127.0.0.1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }

  test("settings default off, then a human can save a spec", async () => {
    const created = floor("Route Floor");
    const open = await req("GET", `/api/factory/floors/${created.id}/phase3-settings`, undefined);
    expect(open.status).toBe(401);
    const session = await auth.issueJwt({ kind: "session", subject: "operator" });
    const read = await req("GET", `/api/factory/floors/${created.id}/phase3-settings`, session.token);
    expect(read.status).toBe(200);
    const body = (await read.json()) as { defaultsOff: boolean; settings: { specStage: boolean; caps: { screenshotRuns: number } } };
    expect(body.defaultsOff).toBe(true);
    expect(body.settings.specStage).toBe(false);
    expect(body.settings.caps.screenshotRuns).toBe(0);
    const denied = await req("POST", `/api/factory/floors/${created.id}/spec`, session.token, { spec: readySpec() });
    expect(denied.status).toBe(403);
    const turned = await req("POST", `/api/factory/floors/${created.id}/phase3-settings`, session.token, {
      specStage: true,
    });
    expect(turned.status).toBe(200);
    const saved = await req("POST", `/api/factory/floors/${created.id}/spec`, session.token, { spec: readySpec() });
    expect(saved.status).toBe(200);
    const payload = (await saved.json()) as { validation: { ok: boolean }; version: number };
    expect(payload.validation.ok).toBe(true);
    expect(payload.version).toBe(1);
  });

  test("a UI correction is refused while every phase 3 flag is off", async () => {
    const created = floor("Dan Check Floor");
    expect(() => addDanUiCheck(created.id, 'Show "Retry" on the error state', human())).toThrow(/screenshotJudge is off/);
    const session = await auth.issueJwt({ kind: "session", subject: "operator" });
    for (const path of ["spec", "feasibility", "design", "dan-checks"] as const) {
      const read = await req("GET", `/api/factory/floors/${created.id}/${path}`, session.token);
      expect(read.status).toBe(200);
    }
    const denied = await req("POST", `/api/factory/floors/${created.id}/dan-checks`, session.token, {
      text: 'Show "Retry" on the error state',
    });
    expect(denied.status).toBe(403);
    expect(listDanChecks(created.id)).toEqual([]);
    const turned = await req("POST", `/api/factory/floors/${created.id}/phase3-settings`, session.token, {
      screenshotJudge: true,
    });
    expect(turned.status).toBe(200);
    const saved = await req("POST", `/api/factory/floors/${created.id}/dan-checks`, session.token, {
      text: 'Show "Retry" on the error state',
    });
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as { check: { text: string } };
    expect(body.check.text).toMatch(/Retry/);
  });
});

describe("hash helper", () => {
  test("sha256 is stable", () => {
    const digest = createHash("sha256").update(new Uint8Array([1])).digest("hex");
    expect(sha256Bytes(new Uint8Array([1]))).toBe(digest);
  });
});
