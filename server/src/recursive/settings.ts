/**
 * Recursive mode: settings + option resolution (AC13, AC16 server side).
 * Phase 1 has no settings page; the server reads an optional JSON file that
 * Phase 2's Settings > Recursive page will write. MCP params override it.
 *
 * There is NO setting or param to turn the reviewer guard off: it is always on.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RUNTIME_DIR } from "../config";
import { clampMaxRounds, DEFAULT_MAX_ROUNDS, MAX_ROUNDS, MIN_ROUNDS } from "./limits";
import type { EvidenceType, JobBudgetSpec, RecursiveOptions, Strictness } from "./types";

export const ALL_EVIDENCE: EvidenceType[] = ["tests", "build", "lint", "typecheck", "diff", "screenshot"];

export const DEFAULT_PROFILE_CHECKS: string[] = [
  "The project's build and tests still pass after the change",
  "The change matches what the prompt asked for, with nothing Dan would have to ask a second time",
];

export type RecursiveSettings = {
  checklistModel: string;
  reviewerModel: string;
  preferDifferentModel: boolean;
  maxRounds: number;
  jobBudget: JobBudgetSpec;
  stuckRule: boolean;
  stuckThreshold: number;
  strictness: Strictness;
  requireChecklistApproval: boolean;
  /** Hours to wait for checklist approval before NEEDS_YOU:approval_timeout. */
  checklistApprovalTimeoutHours: number;
  evidence: Partial<Record<EvidenceType, boolean>>;
  profile: { default: string[]; projects: Record<string, string[]> };
  /**
   * App-wide Recursive overlay default for every job entry point
   * (Work, AI Agents, Factory, Bots, MCP, presets). Fresh install is off.
   * An explicit true or false in the saved file is kept.
   */
  defaultForNewChats: boolean;
  /** Optional, OFF by default: mine past follow-ups for suggested "What Dan checks" items. Stored only; no miner is built yet. */
  suggestChecksFromFollowUps: boolean;
};

export const DEFAULT_SETTINGS: RecursiveSettings = {
  checklistModel: "auto",
  reviewerModel: "auto",
  preferDifferentModel: true,
  maxRounds: DEFAULT_MAX_ROUNDS,
  jobBudget: {},
  stuckRule: true,
  stuckThreshold: 2,
  strictness: "normal",
  requireChecklistApproval: false,
  checklistApprovalTimeoutHours: 24,
  evidence: Object.fromEntries(ALL_EVIDENCE.map((e) => [e, true])),
  profile: { default: DEFAULT_PROFILE_CHECKS, projects: {} },
  defaultForNewChats: false,
  suggestChecksFromFollowUps: false,
};

export const SETTINGS_PATH = join(RUNTIME_DIR, "recursive_settings.json");

/** Test-only: replace the on-disk settings reader. Custom paths still hit disk. */
let settingsLoaderForTests: (() => RecursiveSettings) | null = null;
export function _setRecursiveSettingsLoaderForTests(fn: (() => RecursiveSettings) | null): void {
  settingsLoaderForTests = fn;
}

/**
 * Whether this job should run the Recursive overlay.
 * `mode: "recursive"` and an explicit recursive true/false win.
 * A missing flag uses `defaultForNewChats` when that is a boolean,
 * otherwise the fresh-install default (off).
 */
export function resolveRecursiveEnabled(input: {
  mode?: unknown;
  recursive?: unknown;
  defaultForNewChats?: unknown;
} = {}): boolean {
  const mode = String(input.mode ?? "").trim().toLowerCase();
  if (mode === "recursive") return true;
  if (input.recursive === false || input.recursive === "false") return false;
  if (input.recursive === true || input.recursive === "true") return true;
  if (typeof input.defaultForNewChats === "boolean") return input.defaultForNewChats;
  return DEFAULT_SETTINGS.defaultForNewChats;
}

export function loadRecursiveSettings(path = SETTINGS_PATH): RecursiveSettings {
  if (settingsLoaderForTests && path === SETTINGS_PATH) return structuredClone(settingsLoaderForTests());
  if (!existsSync(path)) return structuredClone(DEFAULT_SETTINGS);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RecursiveSettings>;
    return {
      ...structuredClone(DEFAULT_SETTINGS),
      ...raw,
      maxRounds: clampMaxRounds(raw.maxRounds ?? DEFAULT_SETTINGS.maxRounds),
      evidence: { ...DEFAULT_SETTINGS.evidence, ...(raw.evidence || {}) },
      checklistApprovalTimeoutHours: Number(raw.checklistApprovalTimeoutHours) > 0 ? Number(raw.checklistApprovalTimeoutHours) : 24,
      profile: {
        default: raw.profile?.default ?? DEFAULT_PROFILE_CHECKS,
        projects: raw.profile?.projects ?? {},
      },
      // Missing, null, or a non-boolean must not wipe the app-wide default.
      defaultForNewChats:
        typeof raw.defaultForNewChats === "boolean"
          ? raw.defaultForNewChats
          : DEFAULT_SETTINGS.defaultForNewChats,
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

/** MCP-facing params. Only these fields are ever read from a job request. */
export type RecursiveMcpParams = {
  maxRounds?: unknown;
  jobBudget?: unknown;
  checklistModel?: unknown;
  reviewerModel?: unknown;
  preferDifferentModel?: unknown;
  strictness?: unknown;
  requireChecklistApproval?: unknown;
  checklistApprovalTimeoutMinutes?: unknown;
  evidence?: unknown;
  allowedPaths?: unknown;
};

function parseBudget(v: unknown): JobBudgetSpec | undefined {
  if (v == null || v === "") return undefined;
  if (typeof v === "number") {
    if (!(v > 0)) throw new Error("jobBudget must be > 0 (minutes)");
    return { ms: Math.round(v * 60_000) };
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    const out: JobBudgetSpec = {};
    if (o.rounds != null) {
      const r = Number(o.rounds);
      if (!Number.isInteger(r) || r < 1 || r > MAX_ROUNDS) throw new Error(`jobBudget.rounds must be an integer ${MIN_ROUNDS}-${MAX_ROUNDS}`);
      out.rounds = r;
    }
    if (o.minutes != null) {
      const m = Number(o.minutes);
      if (!(m > 0)) throw new Error("jobBudget.minutes must be > 0");
      out.ms = Math.round(m * 60_000);
    }
    if (o.ms != null) {
      const m = Number(o.ms);
      if (!(m > 0)) throw new Error("jobBudget.ms must be > 0");
      out.ms = Math.round(m);
    }
    return out;
  }
  throw new Error("jobBudget must be a number (minutes) or {rounds, minutes}");
}

export function resolveRecursiveOptions(opts: {
  settings: RecursiveSettings;
  mcp: RecursiveMcpParams;
  projectId: string;
}): RecursiveOptions {
  const s = opts.settings;
  const p = opts.mcp;
  let maxRounds = clampMaxRounds(s.maxRounds);
  if (p.maxRounds != null) {
    const n = Number(p.maxRounds);
    if (!Number.isInteger(n) || n < MIN_ROUNDS || n > MAX_ROUNDS) {
      throw new Error(`maxRounds must be an integer ${MIN_ROUNDS}-${MAX_ROUNDS} (got ${String(p.maxRounds)})`);
    }
    maxRounds = n;
  }
  const strictnessRaw = String(p.strictness ?? s.strictness).toLowerCase();
  if (!["lenient", "normal", "strict"].includes(strictnessRaw)) {
    throw new Error(`strictness must be lenient | normal | strict (got ${strictnessRaw})`);
  }
  let evidence = ALL_EVIDENCE.filter((e) => s.evidence[e] !== false);
  if (p.evidence != null) {
    if (!Array.isArray(p.evidence)) throw new Error("evidence must be an array");
    const bad = (p.evidence as unknown[]).map(String).filter((e) => !ALL_EVIDENCE.includes(e as EvidenceType));
    if (bad.length) throw new Error(`unknown evidence type(s): ${bad.join(", ")}`);
    evidence = (p.evidence as unknown[]).map(String) as EvidenceType[];
  }
  let checklistApprovalTimeoutMs = Math.round(Math.max(1 / 60, Number(s.checklistApprovalTimeoutHours) || 24) * 3_600_000);
  if (p.checklistApprovalTimeoutMinutes != null) {
    const m = Number(p.checklistApprovalTimeoutMinutes);
    if (!(m > 0) || m > 7 * 24 * 60) throw new Error("checklistApprovalTimeoutMinutes must be > 0 and at most 10080 (7 days)");
    checklistApprovalTimeoutMs = Math.round(m * 60_000);
  }
  const budget = parseBudget(p.jobBudget) ?? s.jobBudget ?? {};
  const profile = s.profile.projects[opts.projectId] ?? s.profile.default;
  const allowedPaths = Array.isArray(p.allowedPaths)
    ? (p.allowedPaths as unknown[]).map(String).filter(Boolean)
    : undefined;
  return {
    maxRounds,
    jobBudget: budget,
    checklistModel: String(p.checklistModel ?? s.checklistModel ?? "auto").trim() || "auto",
    reviewerModel: String(p.reviewerModel ?? s.reviewerModel ?? "auto").trim() || "auto",
    preferDifferentModel:
      p.preferDifferentModel != null ? p.preferDifferentModel === true || p.preferDifferentModel === "true" : s.preferDifferentModel,
    strictness: strictnessRaw as Strictness,
    requireChecklistApproval:
      p.requireChecklistApproval != null
        ? p.requireChecklistApproval === true || p.requireChecklistApproval === "true"
        : s.requireChecklistApproval,
    checklistApprovalTimeoutMs,
    evidence,
    stuckRule: s.stuckRule,
    stuckThreshold: Math.max(2, Math.floor(s.stuckThreshold || 2)),
    allowedPaths,
    profileChecks: profile,
  };
}

const STRICTNESS: Strictness[] = ["lenient", "normal", "strict"];

function cleanLines(v: unknown, what: string, max = 20): string[] {
  if (!Array.isArray(v)) throw new Error(`${what} must be an array of strings`);
  const out = (v as unknown[]).map((x) => String(x ?? "").trim()).filter(Boolean);
  if (out.length > max) throw new Error(`${what}: at most ${max} entries`);
  for (const l of out) if (l.length > 400) throw new Error(`${what}: an entry is longer than 400 characters`);
  return out;
}

/**
 * Validate a (partial) settings object from the Settings > Recursive page and
 * merge it over `base`. Throws with a plain message on bad input. Unknown
 * keys are ignored; nothing here can touch the reviewer guard (it has no switch).
 */
export function mergeRecursiveSettings(base: RecursiveSettings, patch: unknown): RecursiveSettings {
  if (!patch || typeof patch !== "object") throw new Error("settings must be an object");
  const p = patch as Record<string, unknown>;
  const out: RecursiveSettings = structuredClone(base);
  const str = (k: "checklistModel" | "reviewerModel") => {
    if (p[k] != null) out[k] = String(p[k]).trim().slice(0, 200) || "auto";
  };
  str("checklistModel");
  str("reviewerModel");
  const bool = (k: "preferDifferentModel" | "stuckRule" | "requireChecklistApproval" | "defaultForNewChats" | "suggestChecksFromFollowUps") => {
    if (p[k] != null) {
      if (typeof p[k] !== "boolean") throw new Error(`${k} must be true or false`);
      out[k] = p[k] as boolean;
    }
  };
  bool("preferDifferentModel");
  bool("stuckRule");
  bool("requireChecklistApproval");
  bool("defaultForNewChats");
  bool("suggestChecksFromFollowUps");
  if (p.maxRounds != null) {
    const n = Number(p.maxRounds);
    if (!Number.isInteger(n) || n < MIN_ROUNDS || n > MAX_ROUNDS) throw new Error(`maxRounds must be an integer ${MIN_ROUNDS}-${MAX_ROUNDS}`);
    out.maxRounds = n;
  }
  if (p.strictness != null) {
    const v = String(p.strictness).toLowerCase() as Strictness;
    if (!STRICTNESS.includes(v)) throw new Error("strictness must be lenient | normal | strict");
    out.strictness = v;
  }
  if (p.checklistApprovalTimeoutHours != null) {
    const h = Number(p.checklistApprovalTimeoutHours);
    if (!(h > 0) || h > 168) throw new Error("checklistApprovalTimeoutHours must be > 0 and at most 168");
    out.checklistApprovalTimeoutHours = h;
  }
  if ("jobBudget" in p) {
    // null / {} = default (3x the first worker run, 2 minute floor)
    out.jobBudget = p.jobBudget == null ? {} : (parseBudget(p.jobBudget) ?? {});
  }
  if (p.evidence != null) {
    if (typeof p.evidence !== "object" || Array.isArray(p.evidence)) throw new Error("evidence must be an object of booleans");
    const ev = p.evidence as Record<string, unknown>;
    for (const k of Object.keys(ev)) {
      if (!ALL_EVIDENCE.includes(k as EvidenceType)) throw new Error(`unknown evidence type: ${k}`);
      if (typeof ev[k] !== "boolean") throw new Error(`evidence.${k} must be true or false`);
      out.evidence[k as EvidenceType] = ev[k] as boolean;
    }
  }
  if (p.profile != null) {
    const pr = p.profile as Record<string, unknown>;
    if (typeof pr !== "object" || Array.isArray(pr)) throw new Error("profile must be an object");
    if (pr.default != null) out.profile.default = cleanLines(pr.default, "profile.default");
    if (pr.projects != null) {
      if (typeof pr.projects !== "object" || Array.isArray(pr.projects)) throw new Error("profile.projects must be an object");
      const projects: Record<string, string[]> = {};
      for (const [id, v] of Object.entries(pr.projects as Record<string, unknown>)) {
        if (v == null) continue; // null = fall back to the default profile
        projects[String(id).slice(0, 120)] = cleanLines(v, `profile.projects.${id}`);
      }
      out.profile.projects = projects;
    }
  }
  return out;
}

/**
 * Append ONE check to a project's profile (AC16 accepted offer). Starts from the default profile when the project
 * has none yet. Dedupes, bounds length and count. Throws a plain message when it cannot.
 */
export function appendProfileCheck(projectId: string, text: string, path = SETTINGS_PATH): { added: boolean; checks: string[] } {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!t) throw new Error("the check is empty");
  if (t.length > 400) throw new Error("a check can be at most 400 characters");
  const s = loadRecursiveSettings(path);
  const current = [...(s.profile.projects[projectId] ?? s.profile.default)];
  if (current.some((c) => c.trim().toLowerCase() === t.toLowerCase())) return { added: false, checks: current };
  if (current.length >= 20) throw new Error("this project's profile already has 20 checks; remove one in Settings > Recursive first");
  current.push(t);
  s.profile.projects = { ...s.profile.projects, [projectId]: current };
  saveRecursiveSettings(s, path);
  return { added: true, checks: current };
}

export function saveRecursiveSettings(next: RecursiveSettings, path = SETTINGS_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}
