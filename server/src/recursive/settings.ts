/**
 * Recursive mode: settings + option resolution (AC13, AC16 server side).
 * Phase 1 has no settings page; the server reads an optional JSON file that
 * Phase 2's Settings > Recursive page will write. MCP params override it.
 *
 * `reviewerReadOnlyCommands` (layer B on/off) is deliberately settings-only:
 * there is no MCP param for it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../config";
import { clampMaxRounds, DEFAULT_MAX_ROUNDS, MAX_ROUNDS, MIN_ROUNDS } from "./engine";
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
  evidence: Partial<Record<EvidenceType, boolean>>;
  reviewerReadOnlyCommands: boolean;
  profile: { default: string[]; projects: Record<string, string[]> };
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
  evidence: Object.fromEntries(ALL_EVIDENCE.map((e) => [e, true])),
  reviewerReadOnlyCommands: true,
  profile: { default: DEFAULT_PROFILE_CHECKS, projects: {} },
};

export const SETTINGS_PATH = join(RUNTIME_DIR, "recursive_settings.json");

export function loadRecursiveSettings(path = SETTINGS_PATH): RecursiveSettings {
  if (!existsSync(path)) return structuredClone(DEFAULT_SETTINGS);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RecursiveSettings>;
    return {
      ...structuredClone(DEFAULT_SETTINGS),
      ...raw,
      maxRounds: clampMaxRounds(raw.maxRounds ?? DEFAULT_SETTINGS.maxRounds),
      evidence: { ...DEFAULT_SETTINGS.evidence, ...(raw.evidence || {}) },
      profile: {
        default: raw.profile?.default ?? DEFAULT_PROFILE_CHECKS,
        projects: raw.profile?.projects ?? {},
      },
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
    evidence,
    stuckRule: s.stuckRule,
    stuckThreshold: Math.max(2, Math.floor(s.stuckThreshold || 2)),
    reviewerReadOnlyCommands: s.reviewerReadOnlyCommands !== false,
    allowedPaths,
    profileChecks: profile,
  };
}
