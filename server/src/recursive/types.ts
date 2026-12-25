/**
 * Recursive mode (Phase 1): shared types.
 * Recursive = Agent + verify-and-fix loop. See PLAN_v3.md.
 */

export type ItemKind = "RUNNABLE" | "MANUAL";

/** Fixed id of the mandatory scope-guard checklist item. */
export const SCOPE_ITEM_ID = "scope-guard";
export const SCOPE_ITEM_TEXT = "No files changed outside what was asked";

export type ChecklistItem = {
  id: string;
  text: string;
  kind: ItemKind;
  /** True only for the engine-owned scope-guard item. */
  scopeGuard?: boolean;
  /** Where the item came from (writer, profile, user edit). */
  source?: "writer" | "profile" | "user" | "system";
  /** Short acceptance-criterion id (e.g. AC12). Absent when the writer did not name one. */
  criterionId?: string;
};

export type Checklist = {
  items: ChecklistItem[];
  /** Paths/dirs/globs the worker may change. Empty = unscoped (protected paths and test files are violations). */
  allowedPaths: string[];
  locked: boolean;
  /** Model that wrote it (as reported), for the log. */
  writerModel?: string;
  notes?: string[];
};

export type ItemVerdict = "pass" | "fail" | "unverifiable" | "unverified";

export type ItemResult = {
  id: string;
  /** Copied from the matching checklist item when that item has a criterionId. */
  criterionId?: string;
  verdict: ItemVerdict;
  evidence: string;
  /** Reviewer says it needed a write to verify and the guard refused. */
  blockedNeededWrite?: boolean;
  /** Round in which this verdict was last set. */
  round: number;
};

export type Strictness = "lenient" | "normal" | "strict";

export type EvidenceType =
  | "tests"
  | "build"
  | "lint"
  | "typecheck"
  | "diff"
  | "screenshot";

export type ExitReason =
  | "max_rounds"
  | "stuck"
  | "budget_exceeded"
  | "evidence_unavailable"
  | "manual_items_open"
  | "scope_violation"
  | "guard_blocked_needed_write"
  | "worker_error"
  | "cancelled"
  /** requireChecklistApproval: nobody approved the checklist before the timeout. */
  | "approval_timeout"
  /** Additive to the plan: Home Base restarted mid-run. */
  | "interrupted";

export type RecursiveOutcome =
  | { status: "pass" }
  | { status: "needs_you"; reason: ExitReason };

export type JobBudgetSpec = {
  /** Max rounds counted against the budget (default: min(3, maxRounds)). */
  rounds?: number;
  /** Max total agent time in ms. Default: 3x the first worker run. */
  ms?: number;
};

export type RecursiveOptions = {
  maxRounds: number;
  jobBudget: JobBudgetSpec;
  checklistModel: string;
  reviewerModel: string;
  preferDifferentModel: boolean;
  strictness: Strictness;
  requireChecklistApproval: boolean;
  /** How long to wait for checklist approval before exiting NEEDS_YOU:approval_timeout. Default 24h. */
  checklistApprovalTimeoutMs: number;
  evidence: EvidenceType[];
  stuckRule: boolean;
  stuckThreshold: number;
  /** Extra allowed paths (MCP/UI override of the writer's guess). */
  allowedPaths?: string[];
  profileChecks: string[];
};

export type CommandLogEntry = {
  seq: number;
  at: number;
  command: string;
  allowed: boolean;
  /** Present when blocked. */
  category?: string;
  reason?: string;
  exitCode?: number | null;
  outputExcerpt?: string;
  durationMs?: number;
  truncated?: boolean;
  /** True when the command ran inside the runner sandbox (bubblewrap). */
  sandboxed?: boolean;
};

export type SnapshotCompare = {
  changed: boolean;
  differences: string[];
};

export type RoundRecord = {
  round: number;
  startedAt: number;
  workerMs: number;
  workerOk: boolean;
  workerError?: string;
  /** What the worker was asked this round (round 1 = original prompt). */
  workerPromptKind: "original" | "failed_items" | "recheck";
  reviewerModel?: string;
  reviewerPrompt?: string;
  reviewerMs?: number;
  reviewerError?: string;
  items: ItemResult[];
  commandLog: CommandLogEntry[];
  blockedAttempts: number;
  scope: { ok: boolean; offending: string[]; note?: string; source?: "option" | "checklist" | "prompt" | "none"; unverifiable?: boolean };
  guardChecks?: {
    worktreeChanged: boolean;
    sourceChanged: boolean;
    differences: string[];
  };
  rejected: string[];
  /** Hidden end-to-end checks for this round. Absent when none are configured. No scenario source. */
  holdout?: HoldoutRound;
};

export type HoldoutFailReason = "timeout" | "exit" | "output" | "error";

export type HoldoutRoundResult = {
  id: string;
  pass: boolean;
  reason?: HoldoutFailReason;
};

export type HoldoutRound = {
  ran: number;
  passed: number;
  failed: number;
  results: HoldoutRoundResult[];
};

export type BudgetState = {
  roundsAllowed: number;
  msAllowed: number | null;
  msUsed: number;
  roundsUsed: number;
  /** 0-100, whichever of rounds/time is further along. */
  percent: number;
};

export type RecursiveReport = {
  state: "running" | "finished";
  outcome?: RecursiveOutcome;
  plainReason?: string;
  rounds: RoundRecord[];
  checklist: Checklist | null;
  results: ItemResult[];
  openItems: string[];
  budget: BudgetState;
  maxRounds: number;
  reviewerModelNote?: string;
  workerModel: string;
  reviewerModel: string;
  checklistModel: string;
  notes: string[];
  startedAt: number;
  finishedAt?: number;
  stub?: boolean;
  /** Set while the proposed checklist waits for the user (requireChecklistApproval). */
  awaitingApproval?: { since: number; deadline: number };
  /** The user pressed "Force done" after a NEEDS_YOU exit. Never PASSED. */
  userForced?: { at: number; by: "user" };
  /**
   * Internal (never in the public view): the scope baseline taken before the first worker run, kept so
   * "Re-run check" can compare against the SAME starting point.
   */
  scopeBaseline?: { head: string; dirty: Record<string, string>; upstream?: { head: string; files: string[] } };
  /** Re-run check / edit history shown in the report (plain text, newest last). */
  actions?: Array<{ at: number; kind: "recheck" | "edit_checklist" | "force_done"; note: string }>;
};

/** Everything the engine needs from the outside world (real or stub). */
export type WorkerResult = { ok: boolean; error?: string };

export type ChecklistWriterInput = {
  prompt: string;
  profileChecks: string[];
  model: string;
  signal?: AbortSignal;
};
export type ChecklistWriterOutput = {
  items: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>;
  allowedPaths?: string[];
  notes?: string[];
};
