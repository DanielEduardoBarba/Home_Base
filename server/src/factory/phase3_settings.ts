/**
 * Phase 3 feature flags and caps.
 * On a DevCon1 Floor every flag defaults off and every cap defaults to 0.
 * Product Floors use the same off defaults. A human can turn a flag on later.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { isVerifiedHumanActor } from "./actor";
import { getFloor } from "./floors";
import { recordPhase3Ledger } from "./phase3_log";

export type Phase3Caps = {
  specRevisions: number;
  designRevisions: number;
  screenshotRuns: number;
  visionJudgeRuns: number;
};

export type Phase3Settings = {
  specStage: boolean;
  designPack: boolean;
  stylePlayground: boolean;
  screenshotJudge: boolean;
  visionModelJudge: boolean;
  caps: Phase3Caps;
};

export const PHASE3_FLAG_KEYS = [
  "specStage",
  "designPack",
  "stylePlayground",
  "screenshotJudge",
  "visionModelJudge",
] as const;

export type Phase3FlagKey = (typeof PHASE3_FLAG_KEYS)[number];

const CAP_KEYS = ["specRevisions", "designRevisions", "screenshotRuns", "visionJudgeRuns"] as const;
const CAP_MAX = 10_000;

function zeroCaps(): Phase3Caps {
  return {
    specRevisions: 0,
    designRevisions: 0,
    screenshotRuns: 0,
    visionJudgeRuns: 0,
  };
}

/** Server defaults. DevCon1 and product Floors both start off, caps at 0. */
export function defaultsForPhase3(isDevcon1: boolean): Phase3Settings {
  void isDevcon1;
  return {
    specStage: false,
    designPack: false,
    stylePlayground: false,
    screenshotJudge: false,
    visionModelJudge: false,
    caps: zeroCaps(),
  };
}

export function phase3DefaultsOff(settings: Phase3Settings): boolean {
  return (
    settings.specStage === false &&
    settings.designPack === false &&
    settings.stylePlayground === false &&
    settings.screenshotJudge === false &&
    settings.visionModelJudge === false &&
    settings.caps.specRevisions === 0 &&
    settings.caps.designRevisions === 0 &&
    settings.caps.screenshotRuns === 0 &&
    settings.caps.visionJudgeRuns === 0
  );
}

type SettingsFile = { version: 1; floors: Record<string, Phase3Settings> };

function settingsPath(): string {
  return join(RUNTIME_DIR, "factory", "phase3", "settings.json");
}

function readFile(): SettingsFile {
  const path = settingsPath();
  if (!existsSync(path)) return { version: 1, floors: {} };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SettingsFile>;
    if (!raw || raw.version !== 1 || !raw.floors || typeof raw.floors !== "object") {
      return { version: 1, floors: {} };
    }
    return { version: 1, floors: raw.floors };
  } catch {
    return { version: 1, floors: {} };
  }
}

function writeFile(file: SettingsFile): void {
  ensureRuntimeDirs();
  const dir = join(RUNTIME_DIR, "factory", "phase3");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = settingsPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function clampSettings(raw: unknown, isDevcon1: boolean): Phase3Settings {
  const base = defaultsForPhase3(isDevcon1);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Partial<Phase3Settings> & { caps?: Partial<Phase3Caps> };
  const next: Phase3Settings = { ...base, caps: { ...base.caps } };
  for (const key of PHASE3_FLAG_KEYS) {
    if (typeof rec[key] === "boolean") next[key] = rec[key];
  }
  const caps = rec.caps;
  if (caps && typeof caps === "object") {
    for (const key of CAP_KEYS) {
      const value = caps[key];
      if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= CAP_MAX) {
        next.caps[key] = value;
      }
    }
  }
  return next;
}

export function getPhase3Settings(floorId: string): Phase3Settings {
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const stored = readFile().floors[floor.id];
  if (!stored) return defaultsForPhase3(floor.isDevcon1);
  return clampSettings(stored, floor.isDevcon1);
}

export type Phase3SettingsPatch = Partial<Omit<Phase3Settings, "caps">> & {
  caps?: Partial<Phase3Caps>;
};

export function patchPhase3Settings(
  floorId: string,
  patch: Phase3SettingsPatch,
  actor: unknown,
): Phase3Settings {
  if (!isVerifiedHumanActor(actor)) {
    throw new HttpError(403, "only a human session can change phase 3 settings");
  }
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const prev = getPhase3Settings(floor.id);
  const merged = clampSettings(
    {
      ...prev,
      ...patch,
      caps: { ...prev.caps, ...(patch.caps || {}) },
    },
    floor.isDevcon1,
  );
  const file = readFile();
  file.floors[floor.id] = merged;
  writeFile(file);
  if (JSON.stringify(prev) !== JSON.stringify(merged)) {
    recordPhase3Ledger({
      floorId: floor.id,
      kind: "setting_changed",
      actor: { type: "human", id: actor.id },
      evidence: [],
      evidenceNote: "phase 3 settings changed",
      stage: floor.stage,
      data: {
        key: "phase3",
        old: prev,
        new: merged,
        actor: { type: "human", id: actor.id },
      },
      source: "human",
    });
  }
  return merged;
}

export function assertPhase3Flag(floorId: string, key: Phase3FlagKey): Phase3Settings {
  const settings = getPhase3Settings(floorId);
  if (settings[key] !== true) {
    throw new HttpError(403, `${key} is off for this Floor`);
  }
  return settings;
}

export function assertUnderCap(
  floorId: string,
  key: keyof Phase3Caps,
  used: number,
): Phase3Settings {
  const settings = getPhase3Settings(floorId);
  const cap = settings.caps[key];
  if (cap <= 0 || used >= cap) {
    throw new HttpError(403, `${key} cap is ${cap}`);
  }
  return settings;
}
