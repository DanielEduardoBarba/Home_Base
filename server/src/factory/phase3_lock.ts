/**
 * Diamond 1 locks both spec parts. Only a verified human can approve.
 * The chosen option's tokens, asset pack, and reference shots stay frozen
 * until a later human approval.
 */
import { createHash } from "node:crypto";
import { HttpError } from "../auth";
import { isVerifiedHumanActor } from "./actor";
import { getFloor } from "./floors";
import { checkDesignPack, designPackAt, type AssetPack, type ColorTokens, type StyleOption } from "./phase3_design";
import {
  appendVersion,
  latestVersion,
  phase3LogPath,
  readVersions,
  recordPhase3Ledger,
  type VersionRow,
} from "./phase3_log";
import { judgeMatrix, shotId, type JudgeState, type JudgeTheme, type JudgeViewport } from "./phase3_playground";
import { assertPhase3Flag } from "./phase3_settings";
import { scrubText } from "./scrub";
import { specAt, validateSpecPart1 } from "./phase3_specs";

export type ReferenceShot = {
  viewport: JudgeViewport;
  theme: JudgeTheme;
  state: JudgeState;
  sha256: string;
  ref: string;
};

export type FrozenKit = {
  lockId: string;
  specVersion: number;
  designVersion: number;
  optionId: string;
  tokens: {
    name: string;
    light: ColorTokens;
    dark: ColorTokens;
    fonts: StyleOption["fonts"];
    radius: string;
    spacing: string;
    mood: string;
  };
  assets: AssetPack;
  referenceScreenshots: ReferenceShot[];
};

const BUCKET = "design_lock";
const SHA_RE = /^[a-f0-9]{64}$/;

export function designLockPath(floorId: string): string {
  return phase3LogPath(BUCKET, floorId);
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

export function parseReferenceShots(input: unknown): { shots: ReferenceShot[]; problems: string[] } {
  const problems: string[] = [];
  const rows = Array.isArray(input) ? input : [];
  const shots: ReferenceShot[] = [];
  for (const row of rows) {
    const item = asRecord(row);
    if (!item) {
      problems.push("reference screenshot is missing");
      continue;
    }
    const viewport = String(item.viewport || "");
    const theme = String(item.theme || "");
    const state = String(item.state || "");
    const sha256 = String(item.sha256 || "").trim().toLowerCase();
    const ref = scrubText(String(item.ref || "")).trim();
    if (viewport !== "small" && viewport !== "large") problems.push("viewport");
    if (theme !== "light" && theme !== "dark") problems.push("theme");
    if (state !== "empty" && state !== "error" && state !== "long-text") problems.push("state");
    if (!SHA_RE.test(sha256)) problems.push("sha256");
    if (!ref) problems.push("ref");
    shots.push({
      viewport: viewport === "large" ? "large" : "small",
      theme: theme === "dark" ? "dark" : "light",
      state: state === "error" || state === "long-text" ? state : "empty",
      sha256,
      ref,
    });
  }
  const need = new Set(judgeMatrix().map(shotId));
  const seen = new Set<string>();
  for (const shot of shots) {
    const id = shotId(shot);
    if (seen.has(id)) problems.push(`duplicate reference ${id}`);
    seen.add(id);
  }
  for (const id of need) {
    if (!seen.has(id)) problems.push(`missing reference ${id}`);
  }
  return { shots, problems };
}

export function listDesignLocks(floorId: string): VersionRow<FrozenKit>[] {
  return readVersions<FrozenKit>(BUCKET, floorId);
}

export function activeKit(floorId: string): FrozenKit | null {
  return latestVersion<FrozenKit>(BUCKET, floorId)?.record ?? null;
}

export function styleOptionFromKit(kit: FrozenKit): StyleOption {
  return {
    id: kit.optionId,
    name: kit.tokens.name,
    mood: kit.tokens.mood,
    fonts: kit.tokens.fonts,
    radius: kit.tokens.radius,
    spacing: kit.tokens.spacing,
    light: kit.tokens.light,
    dark: kit.tokens.dark,
  };
}

export function reviseFrozenKit(floorId: string, patch: unknown): never {
  void patch;
  if (!activeKit(floorId)) throw new HttpError(404, "no design lock");
  throw new HttpError(409, "template kit is frozen until a new human approval");
}

export function approveDesignLock(
  floorId: string,
  input: {
    specVersion: number;
    designVersion: number;
    chosenOptionId: string;
    referenceScreenshots: unknown;
  },
  actor: unknown,
): FrozenKit {
  if (actor && typeof actor === "object" && (actor as { type?: string }).type === "bot") {
    throw new HttpError(403, "bot actors cannot approve a design lock");
  }
  if (!isVerifiedHumanActor(actor)) throw new HttpError(403, "verified human session required");
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertPhase3Flag(floor.id, "specStage");
  assertPhase3Flag(floor.id, "designPack");

  const spec = specAt(floor.id, Number(input.specVersion));
  if (!spec) throw new HttpError(404, "spec version not found");
  const specCheck = validateSpecPart1(spec);
  if (!specCheck.ok) throw new HttpError(409, "spec is not ready for design lock");

  const pack = designPackAt(floor.id, Number(input.designVersion));
  if (!pack) throw new HttpError(404, "design version not found");
  const designCheck = checkDesignPack(pack, spec.screens.map((screen) => screen.name));
  if (!designCheck.ok) throw new HttpError(409, "design pack is not ready for design lock");

  const optionId = String(input.chosenOptionId || "").trim();
  const option = pack.options.find((item) => item.id === optionId);
  if (!option) throw new HttpError(400, "chosen style option is not in the design pack");

  const refs = parseReferenceShots(input.referenceScreenshots);
  if (refs.problems.length) throw new HttpError(400, refs.problems[0] || "reference screenshots are incomplete");

  const current = activeKit(floor.id);
  if (
    current &&
    current.specVersion === Number(input.specVersion) &&
    current.designVersion === Number(input.designVersion) &&
    current.optionId === option.id
  ) {
    throw new HttpError(409, "this spec and design pair is already approved");
  }

  const lockId = `lk_${createHash("sha256").update(`${floor.id}:${Date.now()}:${option.id}`).digest("hex").slice(0, 12)}`;
  const kit: FrozenKit = {
    lockId,
    specVersion: Number(input.specVersion),
    designVersion: Number(input.designVersion),
    optionId: option.id,
    tokens: {
      name: option.name,
      light: option.light,
      dark: option.dark,
      fonts: option.fonts,
      radius: option.radius,
      spacing: option.spacing,
      mood: option.mood,
    },
    assets: pack.assets,
    referenceScreenshots: refs.shots,
  };
  appendVersion(BUCKET, floor.id, kit);
  recordPhase3Ledger({
    floorId: floor.id,
    kind: "signoff",
    actor: { type: "human", id: actor.id },
    stage: "diamond1",
    evidence: [
      {
        type: "report",
        kind: "ops_report",
        ref: `design-lock/${lockId}`,
      },
    ],
    evidenceNote: "Diamond 1 design lock",
    data: {
      role: "diamond1",
      phase3: "design_lock",
      specVersion: kit.specVersion,
      designVersion: kit.designVersion,
      optionId: kit.optionId,
      lockId,
    },
    source: "human",
  });
  return kit;
}
