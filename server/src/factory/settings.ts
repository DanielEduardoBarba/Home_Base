/**
 * FloorSettings, defaultsFor, validation, and applySettingsPatch (§4.3 / F1-AC15).
 * Server applies defaults at create from isDevcon1 — UI shows, never decides.
 */
import { HttpError } from "../auth";
import { appendEntry } from "./ledger";
import { isDevcon1Instance } from "./instance";
import { scrubData, scrubText } from "./scrub";
import type { Actor, Floor, FloorStage } from "./floors";
import {
  getFloor,
  scrubFloor,
  scrubSettings,
  _replaceFloorRecord,
} from "./floors";

/** Environments allowed for DevCon1-scoped toggles (fixed). */
export const DEVCON1_ENVIRONMENT_SCOPE = ["test", "staging"] as const;
export type Devcon1Environment = (typeof DEVCON1_ENVIRONMENT_SCOPE)[number];

/** Default plan weights. Tunable per Floor; any supplied table must sum to 100. */
export const DEFAULT_STAGE_WEIGHTS: Record<FloorStage, number> = {
  feasibility: 5,
  spec1: 10,
  spec2: 10,
  diamond1: 2,
  plan: 5,
  build: 35,
  qa: 13,
  ui_judge: 5,
  release: 5,
  final_proving: 8,
  diamond2: 2,
};

export type FloorSettings = {
  defaultModel: string;
  auditorRetries: number;
  /** Per-Floor Auditor. Off until a human turns it on. */
  auditorEnabled: boolean;
  recursiveMaxRounds: number;
  autoCreateBots: boolean;
  createSecrets: boolean;
  vaultAccountLookup: boolean;
  browserAccountCreation: boolean;
  setupCredentials: boolean;
  newPaidAccounts: boolean;
  autoMergeDevelopmentGrok: boolean;
  autoDeployTest: boolean;
  autoMergeDevelopmentMain: boolean;
  autoStoreSubmit: boolean;
  autoRollback: boolean;
  assetsViaChatGpt: boolean;
  spendWithoutAsking: boolean;
  mailerEscalations: boolean;
  diamond1Required: boolean;
  diamond2Required: boolean;
  /** Phase 5 final proving. Default off. */
  finalProvingEnabled: boolean;
  /** Phase 5 change lanes. Default off. */
  changeLanesEnabled: boolean;
  /** Phase 5 spend cap. Stays 0. */
  phase5SpendCap: number;
  /** Phase 5 run cap. Stays 0. */
  phase5RunCap: number;
  /** Phase 4 release plan. Default off. Dry-run only while this phase is gated. */
  phase4Enabled: boolean;
  /** Floor code-quality gate. Default on. False skips the check. */
  codeQualityEnabled: boolean;
  /**
   * External operator mode. Off: stages run as Home Base Cursor jobs.
   * On: an outside operator works the stage and submits evidence; start/advance
   * do not launch Cursor jobs. Owner GUI, or MCP at floor create.
   */
  externalOperator: boolean;
  /**
   * When on, a QA verifier whose id differs from the producer may attest an
   * item. Off: verification stays human-only (Auditor uses its own path).
   */
  qaAttestedVerify: boolean;
  /** When set, a finished job whose totalTokens exceeds this is flagged. Unset means no cap. */
  maxTokensPerJob?: number;
  /** Fixed `["test","staging"]` for DevCon1-scoped toggles when isDevcon1. */
  environmentScope: Devcon1Environment[];
  /**
   * Per-stage plan weights. Defaults sum to 100. A Floor may replace the table;
   * a supplied table must still sum to 100.
   */
  stageWeights?: Partial<Record<FloorStage, number>>;
  /** Per-stage model ids. Missing or empty means the stage uses defaultModel. Presets never change it. */
  stageModels?: Partial<Record<FloorStage, string>>;
};

/** Known boolean autonomy / gate toggles. */
export const TOGGLE_KEYS = [
  "auditorEnabled",
  "autoCreateBots",
  "createSecrets",
  "vaultAccountLookup",
  "browserAccountCreation",
  "setupCredentials",
  "newPaidAccounts",
  "autoMergeDevelopmentGrok",
  "autoDeployTest",
  "autoMergeDevelopmentMain",
  "autoStoreSubmit",
  "autoRollback",
  "assetsViaChatGpt",
  "spendWithoutAsking",
  "mailerEscalations",
  "diamond1Required",
  "diamond2Required",
  "finalProvingEnabled",
  "changeLanesEnabled",
  "phase4Enabled",
  "codeQualityEnabled",
  "externalOperator",
  "qaAttestedVerify",
] as const;

export type ToggleKey = (typeof TOGGLE_KEYS)[number];

/**
 * On a DevCon1 Floor, changing these (or turning diamond2Required off)
 * requires a human + confirmRestricted:true → else 409.
 */
export const RESTRICTED_TOGGLE_KEYS = [
  "spendWithoutAsking",
  "newPaidAccounts",
  "autoMergeDevelopmentMain",
  "autoStoreSubmit",
] as const;

export type RestrictedToggleKey = (typeof RESTRICTED_TOGGLE_KEYS)[number];

/**
 * Phase 1 limit: these stay off for every Floor. Turning them on is refused.
 * Only autoMergeDevelopmentGrok remains settable, and only with confirm.
 */
export const PHASE1_LOCKED_OFF = [
  "autoMergeDevelopmentMain",
  "autoStoreSubmit",
  "spendWithoutAsking",
  "newPaidAccounts",
] as const;

export type Phase1LockedOffKey = (typeof PHASE1_LOCKED_OFF)[number];

export const PHASE1_LIMIT_NOTE = "Needs Dan's approval per action (phase 1 limit)";

export function isPhase1LockedOff(key: string): key is Phase1LockedOffKey {
  return (PHASE1_LOCKED_OFF as readonly string[]).includes(key);
}

/** Force the phase-1 locks off. Returns whether any value changed. */
export function clampPhase1Limits(settings: FloorSettings): { settings: FloorSettings; changed: boolean } {
  const next = { ...settings };
  let changed = false;
  for (const key of PHASE1_LOCKED_OFF) {
    if (next[key] !== false) {
      next[key] = false;
      changed = true;
    }
  }
  return { settings: next, changed };
}

export function refusePhase1LimitOn(key: string, value: unknown): void {
  if (isPhase1LockedOff(key) && value === true) {
    throw new HttpError(403, `${key} stays off in phase 1. ${PHASE1_LIMIT_NOTE}`);
  }
}

const AUDITOR_RETRIES_MIN = 0;
const AUDITOR_RETRIES_MAX = 10;
const RECURSIVE_ROUNDS_MIN = 1;
const RECURSIVE_ROUNDS_MAX = 20;

const KNOWN_SETTING_KEYS = new Set<string>([
  "defaultModel",
  "auditorRetries",
  "recursiveMaxRounds",
  "environmentScope",
  "stageWeights",
  "phase5SpendCap",
  "phase5RunCap",
  "maxTokensPerJob",
  "stageModels",
  ...TOGGLE_KEYS,
]);

const STAGE_NAMES = new Set<string>(Object.keys(DEFAULT_STAGE_WEIGHTS));
const MODEL_ID_MAX = 200;

function productDefaults(): FloorSettings {
  return {
    defaultModel: "auto",
    auditorRetries: 2,
    auditorEnabled: false,
    recursiveMaxRounds: 3,
    autoCreateBots: true,
    createSecrets: true,
    vaultAccountLookup: true,
    browserAccountCreation: true,
    setupCredentials: true,
    newPaidAccounts: false,
    autoMergeDevelopmentGrok: false,
    autoDeployTest: true,
    autoMergeDevelopmentMain: false,
    autoStoreSubmit: false,
    autoRollback: true,
    assetsViaChatGpt: true,
    spendWithoutAsking: false,
    mailerEscalations: true,
    diamond1Required: true,
    diamond2Required: false,
    finalProvingEnabled: false,
    changeLanesEnabled: false,
    phase5SpendCap: 0,
    phase5RunCap: 0,
    phase4Enabled: false,
    codeQualityEnabled: true,
    externalOperator: false,
    qaAttestedVerify: false,
    environmentScope: [...DEVCON1_ENVIRONMENT_SCOPE],
    stageWeights: { ...DEFAULT_STAGE_WEIGHTS },
  };
}

function devcon1Defaults(): FloorSettings {
  return {
    defaultModel: "auto",
    auditorRetries: 2,
    auditorEnabled: false,
    recursiveMaxRounds: 3,
    autoCreateBots: true,
    createSecrets: true, // test/staging only (environmentScope)
    vaultAccountLookup: true, // free/test accounts only
    browserAccountCreation: true, // free/test; inert until phase 6
    setupCredentials: true, // test/staging only
    newPaidAccounts: false,
    // OFF until phase 2 Auditor gate ships (plan §10 / line ~241 Ops correction).
    autoMergeDevelopmentGrok: false,
    autoDeployTest: true, // test/staging only
    autoMergeDevelopmentMain: false,
    autoStoreSubmit: false,
    autoRollback: true,
    assetsViaChatGpt: true,
    spendWithoutAsking: false,
    mailerEscalations: true,
    diamond1Required: true,
    diamond2Required: true,
    finalProvingEnabled: false,
    changeLanesEnabled: false,
    phase5SpendCap: 0,
    phase5RunCap: 0,
    phase4Enabled: false,
    codeQualityEnabled: true,
    externalOperator: false,
    qaAttestedVerify: false,
    environmentScope: [...DEVCON1_ENVIRONMENT_SCOPE],
    stageWeights: { ...DEFAULT_STAGE_WEIGHTS },
  };
}

/** Server-side defaults for a Floor from its DevCon1 flag (F1-AC15). */
export function defaultsFor(isDevcon1: boolean): FloorSettings {
  return isDevcon1 ? devcon1Defaults() : productDefaults();
}

/**
 * Resolve isDevcon1 at create: omit → on; DevCon1 instance locks on
 * (explicit off → 403); other installs honor explicit off.
 */
export function resolveCreateIsDevcon1(inputFlag: boolean | undefined): boolean {
  if (isDevcon1Instance()) {
    if (inputFlag === false) {
      throw new HttpError(403, "DevCon1 Floor flag is locked on this instance");
    }
    return true;
  }
  return inputFlag !== false;
}

/** The per-job token cap a job went over, or null when it is within it (or unknown). */
export function exceededTokenCap(
  settings: { maxTokensPerJob?: number } | undefined,
  totalTokens: number | null | undefined,
): number | null {
  const cap = settings?.maxTokensPerJob;
  return typeof cap === "number" && typeof totalTokens === "number" && totalTokens > cap ? cap : null;
}

export function validateSettings(settings: FloorSettings): void {
  if (typeof settings.defaultModel !== "string" || !settings.defaultModel.trim()) {
    throw new HttpError(400, "defaultModel must be a non-empty string");
  }
  if (
    typeof settings.auditorRetries !== "number" ||
    !Number.isFinite(settings.auditorRetries) ||
    settings.auditorRetries < AUDITOR_RETRIES_MIN ||
    settings.auditorRetries > AUDITOR_RETRIES_MAX ||
    !Number.isInteger(settings.auditorRetries)
  ) {
    throw new HttpError(
      400,
      `auditorRetries must be an integer ${AUDITOR_RETRIES_MIN}..${AUDITOR_RETRIES_MAX}`,
    );
  }
  if (
    typeof settings.recursiveMaxRounds !== "number" ||
    !Number.isFinite(settings.recursiveMaxRounds) ||
    settings.recursiveMaxRounds < RECURSIVE_ROUNDS_MIN ||
    settings.recursiveMaxRounds > RECURSIVE_ROUNDS_MAX ||
    !Number.isInteger(settings.recursiveMaxRounds)
  ) {
    throw new HttpError(
      400,
      `recursiveMaxRounds must be an integer ${RECURSIVE_ROUNDS_MIN}..${RECURSIVE_ROUNDS_MAX}`,
    );
  }
  for (const key of TOGGLE_KEYS) {
    if (typeof settings[key] !== "boolean") {
      throw new HttpError(400, `${key} must be boolean`);
    }
  }
  if (settings.phase5SpendCap !== 0 || settings.phase5RunCap !== 0) {
    throw new HttpError(400, "phase 5 caps stay 0");
  }
  if (!Array.isArray(settings.environmentScope)) {
    throw new HttpError(400, "environmentScope must be an array");
  }
  for (const env of settings.environmentScope) {
    if (env !== "test" && env !== "staging") {
      throw new HttpError(400, "environmentScope entries must be test|staging");
    }
  }
  if (settings.stageWeights != null) {
    validateStageWeights(settings.stageWeights);
  }
  if (settings.maxTokensPerJob != null) {
    const n = settings.maxTokensPerJob;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1) {
      throw new HttpError(400, "maxTokensPerJob must be a positive integer");
    }
  }
  if (settings.stageModels != null) validateStageModelsShape(settings.stageModels);
}

/** Stage names and value shape only. Model ids are checked against the model list by assertKnownModels. */
export function validateStageModelsShape(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "stageModels must be an object");
  }
  for (const [stage, model] of Object.entries(raw as Record<string, unknown>)) {
    if (!STAGE_NAMES.has(stage)) throw new HttpError(400, `stageModels: unknown stage ${stage}`);
    if (typeof model !== "string" || !model.trim() || model.length > MODEL_ID_MAX) {
      throw new HttpError(400, `stageModels.${stage} must be a model id`);
    }
  }
}

type ModelIdSource = () => Promise<string[]>;

let modelIdsForTests: ModelIdSource | null = null;

/** Test hook: replace the model list. Pass null to clear. */
export function _setModelIdsForTests(fn: ModelIdSource | null): void {
  modelIdsForTests = fn;
}

async function knownModelIds(): Promise<string[]> {
  if (modelIdsForTests) return modelIdsForTests();
  const { listModels } = await import("../cursor");
  const listed = (await listModels()) as { models?: Array<{ id?: unknown }> };
  return (listed.models ?? []).map((m) => String(m?.id || "").trim()).filter(Boolean);
}

/**
 * Every non-auto model id must be in Home Base's model list, else 400.
 * An unavailable list refuses non-auto ids rather than letting them through.
 */
export async function assertKnownModels(ids: string[]): Promise<void> {
  const wanted = ids.map((id) => String(id || "").trim()).filter((id) => id && id.toLowerCase() !== "auto");
  if (!wanted.length) return;
  let known: Set<string>;
  try {
    known = new Set(await knownModelIds());
  } catch {
    throw new HttpError(400, "model list unavailable; only auto can be set right now");
  }
  for (const id of wanted) {
    if (!known.has(id)) throw new HttpError(400, `unknown model: ${id}`);
  }
}

function validateStageWeights(weights: Partial<Record<FloorStage, number>>): void {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) {
    throw new HttpError(400, "stageWeights must be an object");
  }
  let sum = 0;
  for (const [k, v] of Object.entries(weights)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      throw new HttpError(400, `stageWeights.${k} must be a non-negative number`);
    }
    sum += v;
  }
  // Allow empty object (sum 0) only when no keys; otherwise must sum exactly 100.
  if (Object.keys(weights).length > 0 && Math.abs(sum - 100) > 1e-9) {
    throw new HttpError(400, "stageWeights must sum to 100");
  }
}

function asFloorSettings(raw: unknown): FloorSettings {
  const base = defaultsFor(true);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  return { ...base, ...(raw as Partial<FloorSettings>) } as FloorSettings;
}

function isRestrictedChange(
  floorIsDevcon1: boolean,
  key: string,
  oldVal: unknown,
  newVal: unknown,
): boolean {
  if (!floorIsDevcon1) return false;
  if ((RESTRICTED_TOGGLE_KEYS as readonly string[]).includes(key)) {
    return oldVal !== newVal;
  }
  if (key === "diamond2Required" && oldVal === true && newVal === false) {
    return true;
  }
  return false;
}

export type SettingsPatch = Partial<FloorSettings> & {
  isDevcon1?: boolean;
};

export type ApplySettingsPatchOpts = {
  actor: Actor;
  confirmRestricted?: boolean;
  /**
   * Required only when autoMergeDevelopmentGrok changes from off to on.
   * Turning it off needs no confirm. The stored default stays off on a DevCon1 Floor.
   */
  confirmAutoMergeDevelopmentGrok?: boolean;
  /**
   * Display-only spend figure (AC31). Accepted so callers can pass it;
   * never used to refuse a write or change Floor status in phase 1.
   */
  spend?: number;
};

/**
 * Patch Floor settings (and optional isDevcon1). Human actor only (F1-AC11).
 * Restricted DevCon1 toggles need confirmRestricted:true → else 409.
 * Each changed key appends ledger setting_changed (key, old, new, actor).
 */
export function applySettingsPatch(
  idOrSlug: string,
  patch: SettingsPatch,
  opts: ApplySettingsPatchOpts,
): Floor {
  // AC31: spend figure is ignored — must not refuse.
  void opts.spend;

  const actor = opts.actor;
  if (!actor || actor.type !== "human" || !String(actor.id || "").trim()) {
    throw new HttpError(403, "only a human session can change Floor settings");
  }

  const existing = getFloor(idOrSlug);
  if (!existing) throw new HttpError(404, "floor not found");

  const patchObj =
    patch && typeof patch === "object" && !Array.isArray(patch) ? { ...patch } : {};
  const scrubbedPatch = scrubData(patchObj) as SettingsPatch;

  let nextIsDevcon1 = existing.isDevcon1;
  if (Object.prototype.hasOwnProperty.call(scrubbedPatch, "isDevcon1")) {
    const requested = Boolean(scrubbedPatch.isDevcon1);
    if (isDevcon1Instance() && requested === false) {
      throw new HttpError(403, "DevCon1 Floor flag is locked on this instance");
    }
    nextIsDevcon1 = requested;
  }

  // When the DevCon1 flag flips, re-seed known defaults for the new mode.
  // Phase 1: the four locked toggles stay false, and auto-merge to
  // development_grok is not turned on by the flip. Grok still needs its own
  // confirm if a reseed would change it from off to on.
  const flagFlip = nextIsDevcon1 !== existing.isDevcon1;
  if (flagFlip) {
    const seeded = defaultsFor(nextIsDevcon1);
    const prev = asFloorSettings(existing.settings);
    if (
      seeded.autoMergeDevelopmentGrok === true &&
      prev.autoMergeDevelopmentGrok !== true &&
      opts.confirmAutoMergeDevelopmentGrok !== true
    ) {
      throw new HttpError(409, "confirm required to enable auto-merge to development_grok");
    }
    if (existing.isDevcon1 && !nextIsDevcon1) {
      const opensRestricted = (RESTRICTED_TOGGLE_KEYS as readonly string[]).some(
        (key) => seeded[key as RestrictedToggleKey] === true && prev[key as RestrictedToggleKey] !== true,
      );
      if (opensRestricted && opts.confirmRestricted !== true) {
        throw new HttpError(409, "confirmRestricted required for restricted toggle change");
      }
    }
  }
  let nextSettings: FloorSettings = clampPhase1Limits(
    flagFlip ? defaultsFor(nextIsDevcon1) : asFloorSettings(existing.settings),
  ).settings;

  // DevCon1 Floors keep environmentScope fixed.
  if (nextIsDevcon1) {
    nextSettings = {
      ...nextSettings,
      environmentScope: [...DEVCON1_ENVIRONMENT_SCOPE],
    };
  }

  const changes: Array<{ key: string; old: unknown; new: unknown }> = [];
  let needsConfirm = false;

  for (const [key, rawVal] of Object.entries(scrubbedPatch)) {
    if (key === "isDevcon1") {
      if (nextIsDevcon1 !== existing.isDevcon1) {
        changes.push({
          key: "isDevcon1",
          old: existing.isDevcon1,
          new: nextIsDevcon1,
        });
      }
      continue;
    }
    if (key === "environmentScope" && nextIsDevcon1) {
      // Ignore attempts to widen scope on a DevCon1 Floor.
      continue;
    }
    if (key === "stageModels") {
      const oldM = nextSettings.stageModels;
      const newM = rawVal == null ? undefined : (rawVal as FloorSettings["stageModels"]);
      if (newM != null) validateStageModelsShape(newM);
      const empty = !newM || Object.keys(newM).length === 0;
      if (JSON.stringify(oldM ?? {}) === JSON.stringify(newM ?? {})) continue;
      nextSettings = { ...nextSettings };
      if (empty) delete nextSettings.stageModels;
      else nextSettings.stageModels = { ...newM };
      changes.push({ key, old: oldM ?? null, new: empty ? null : newM });
      continue;
    }
    if (key === "stageWeights") {
      const oldW = nextSettings.stageWeights;
      const newW = rawVal as FloorSettings["stageWeights"];
      if (newW != null) validateStageWeights(newW);
      nextSettings = { ...nextSettings, stageWeights: newW };
      changes.push({ key, old: oldW ?? null, new: newW ?? null });
      continue;
    }
    if (!KNOWN_SETTING_KEYS.has(key)) {
      // Allow scrubbed opaque extras (theme, notes) without toggling policy.
      (nextSettings as Record<string, unknown>)[key] = rawVal;
      changes.push({
        key,
        old: (existing.settings as Record<string, unknown>)[key] ?? null,
        new: rawVal,
      });
      continue;
    }
    refusePhase1LimitOn(key, rawVal);
    const oldVal = (nextSettings as Record<string, unknown>)[key];
    if (oldVal === rawVal) continue;
    if (
      key === "autoMergeDevelopmentGrok" &&
      rawVal === true &&
      oldVal !== true &&
      opts.confirmAutoMergeDevelopmentGrok !== true
    ) {
      throw new HttpError(
        409,
        "confirm required to enable auto-merge to development_grok",
      );
    }
    if (isRestrictedChange(nextIsDevcon1, key, oldVal, rawVal)) {
      needsConfirm = true;
    }
    (nextSettings as Record<string, unknown>)[key] = rawVal;
    changes.push({ key, old: oldVal, new: rawVal });
  }

  if (needsConfirm && opts.confirmRestricted !== true) {
    throw new HttpError(409, "confirmRestricted required for restricted toggle change");
  }

  // Force environmentScope on DevCon1 after merges.
  if (nextIsDevcon1) {
    nextSettings.environmentScope = [...DEVCON1_ENVIRONMENT_SCOPE];
  }

  validateSettings(nextSettings);
  const cleaned = scrubSettings(nextSettings) as FloorSettings;
  validateSettings(cleaned);

  const who: Actor = {
    type: "human",
    id: String(actor.id).trim(),
    ...(actor.role ? { role: scrubText(String(actor.role)) } : {}),
    ...(actor.label ? { label: scrubText(String(actor.label)) } : {}),
  };

  const now = Date.now();
  let floor: Floor = scrubFloor({
    ...existing,
    isDevcon1: nextIsDevcon1,
    settings: cleaned,
    updatedAt: now,
  });

  floor = _replaceFloorRecord(floor);

  for (const ch of changes) {
    const entry = appendEntry({
      floorId: floor.id,
      kind: "setting_changed",
      actor: who,
      evidence: [],
      evidenceNote: `setting ${ch.key} changed`,
      stage: floor.stage,
      data: {
        key: ch.key,
        old: ch.old,
        new: ch.new,
        actor: { type: who.type, id: who.id },
      },
      source: "human",
    });
    floor = {
      ...floor,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    };
  }

  if (changes.length > 0) {
    floor = _replaceFloorRecord(scrubFloor(floor));
  }

  return scrubFloor(floor);
}

/**
 * Build create-time settings: server defaults win over any UI-supplied known keys;
 * opaque extras from input are scrubbed and kept (F1-AC16).
 */
export function settingsForCreate(
  isDevcon1: boolean,
  inputSettings?: Record<string, unknown> | null,
): FloorSettings {
  const defaults = defaultsFor(isDevcon1);
  const supplied = inputSettings || {};
  for (const key of PHASE1_LOCKED_OFF) {
    if (supplied[key] === true) refusePhase1LimitOn(key, true);
  }
  const extra = scrubSettings(supplied) as Record<string, unknown>;
  const out: Record<string, unknown> = { ...extra };
  for (const key of KNOWN_SETTING_KEYS) {
    if (key === "stageWeights") continue;
    out[key] = (defaults as Record<string, unknown>)[key];
  }
  out.stageWeights =
    extra.stageWeights != null ? extra.stageWeights : { ...DEFAULT_STAGE_WEIGHTS };
  // Create may set external operator mode. Other known keys stay at defaults.
  if (supplied.externalOperator === true || supplied.executionMode === "external") {
    out.externalOperator = true;
  }
  if (isDevcon1) {
    out.environmentScope = [...DEVCON1_ENVIRONMENT_SCOPE];
  }
  const settings = clampPhase1Limits(out as FloorSettings).settings;
  validateSettings(settings);
  return scrubSettings(settings) as FloorSettings;
}

/** Quality and speed settings a preset (or the preset route) may change. Nothing else. */
export const PRESET_ALLOWED_KEYS = [
  "defaultModel",
  "auditorEnabled",
  "auditorRetries",
  "recursiveMaxRounds",
  "codeQualityEnabled",
  "finalProvingEnabled",
  "maxTokensPerJob",
] as const;

export type PresetAllowedKey = (typeof PRESET_ALLOWED_KEYS)[number];

export type FloorPresetName = "careful" | "balanced" | "fast";

export type FloorPreset = {
  name: FloorPresetName;
  label: string;
  description: string;
  values: Pick<
    FloorSettings,
    "auditorEnabled" | "auditorRetries" | "recursiveMaxRounds" | "codeQualityEnabled" | "finalProvingEnabled"
  >;
};

export const FLOOR_PRESETS: readonly FloorPreset[] = [
  {
    name: "careful",
    label: "Careful",
    description: "Auditor checks every claim, more retries and review rounds, final proving on. Slower, fewer surprises.",
    values: {
      auditorEnabled: true,
      auditorRetries: 3,
      recursiveMaxRounds: 5,
      codeQualityEnabled: true,
      finalProvingEnabled: true,
    },
  },
  {
    name: "balanced",
    label: "Balanced",
    description: "Today's defaults: code-quality check on, auditor and final proving off.",
    values: {
      auditorEnabled: false,
      auditorRetries: 2,
      recursiveMaxRounds: 3,
      codeQualityEnabled: true,
      finalProvingEnabled: false,
    },
  },
  {
    name: "fast",
    label: "Fast",
    description: "One review round and one retry. Code-quality check stays on.",
    values: {
      auditorEnabled: false,
      auditorRetries: 1,
      recursiveMaxRounds: 1,
      codeQualityEnabled: true,
      finalProvingEnabled: false,
    },
  },
];

/** Which preset the saved settings match, or "custom". Reading never writes. */
export function matchFloorPreset(settings: Partial<FloorSettings> | null | undefined): FloorPresetName | "custom" {
  const s = settings || {};
  for (const preset of FLOOR_PRESETS) {
    const v = preset.values as Record<string, unknown>;
    if (Object.keys(v).every((k) => (s as Record<string, unknown>)[k] === v[k])) return preset.name;
  }
  return "custom";
}

export type PresetRequest = {
  preset?: unknown;
  model?: unknown;
  settings?: unknown;
};

export type PresetChange = { key: PresetAllowedKey; old: unknown; new: unknown };

/**
 * Build the patch for the preset route. Only PRESET_ALLOWED_KEYS can appear;
 * any other key (top-level or in settings) is a 400. Guard switches and
 * stageModels are therefore never touched.
 */
export function presetPatch(body: Record<string, unknown>): Partial<Pick<FloorSettings, PresetAllowedKey>> {
  for (const key of Object.keys(body)) {
    if (key !== "preset" && key !== "model" && key !== "settings") {
      throw new HttpError(400, `preset route does not accept ${key}`);
    }
  }
  const patch: Record<string, unknown> = {};
  if (body.preset != null) {
    const name = String(body.preset).trim().toLowerCase();
    const preset = FLOOR_PRESETS.find((p) => p.name === name);
    if (!preset) throw new HttpError(400, "preset must be careful, balanced, or fast");
    Object.assign(patch, preset.values);
  }
  if (body.model != null) {
    const model = String(body.model).trim();
    if (!model || model.length > MODEL_ID_MAX) throw new HttpError(400, "model must be a model id or auto");
    patch.defaultModel = model.toLowerCase() === "auto" ? "auto" : model;
  }
  if (body.settings != null) {
    if (typeof body.settings !== "object" || Array.isArray(body.settings)) {
      throw new HttpError(400, "settings must be an object");
    }
    for (const [key, val] of Object.entries(body.settings as Record<string, unknown>)) {
      if (!(PRESET_ALLOWED_KEYS as readonly string[]).includes(key)) {
        throw new HttpError(400, `preset route does not accept ${key}`);
      }
      patch[key] = val;
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new HttpError(400, "preset, model, or settings required");
  }
  return patch as Partial<Pick<FloorSettings, PresetAllowedKey>>;
}

/** Apply a preset patch through the normal human-only settings path and report what changed. */
export async function applyFloorPreset(
  idOrSlug: string,
  body: Record<string, unknown>,
  opts: { actor: Actor },
): Promise<{ floor: Floor; changes: PresetChange[]; preset: FloorPresetName | "custom" }> {
  const actor = opts.actor;
  if (!actor || actor.type !== "human" || !String(actor.id || "").trim() || actor.id === "mcp") {
    throw new HttpError(403, "only a human session can change Floor settings");
  }
  const patch = presetPatch(body);
  if (patch.defaultModel) await assertKnownModels([patch.defaultModel]);
  const before = getFloor(idOrSlug);
  if (!before) throw new HttpError(404, "floor not found");
  const oldSettings = before.settings as Record<string, unknown>;
  const floor = applySettingsPatch(idOrSlug, patch, { actor });
  const newSettings = floor.settings as Record<string, unknown>;
  const changes: PresetChange[] = [];
  for (const key of PRESET_ALLOWED_KEYS) {
    if (oldSettings[key] !== newSettings[key]) {
      changes.push({ key, old: oldSettings[key] ?? null, new: newSettings[key] ?? null });
    }
  }
  return { floor, changes, preset: matchFloorPreset(floor.settings) };
}
