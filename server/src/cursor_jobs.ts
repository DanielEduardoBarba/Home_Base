/**
 * MCP job handoff: Grok bots enqueue whole coding jobs; Cursor on the laptop
 * does the long work (operator Cursor usage pool). Prefer waitMs or webhook —
 * avoid tight status polling (each poll is a paid Grok turn).
 *
 * Kickoff contract: an MCP-submitted job must actually start the Home Base
 * chat run (user prompt posted, tab marked running) before the tool returns
 * "running". The run itself is detached from the /mcp HTTP request so closing
 * the transport cannot cancel it. Status helpers must not treat "chat not
 * running yet" as "job done".
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadProjects, readBuildInfo } from "./config";
import { runOperatorCmd } from "./operator_git_env";
import { protectedPushBranches } from "./operator_push";
import {
  isCodeQualityReason,
  type CodeQualityReport,
} from "./factory/code_quality";
import {
  ownershipQaAfterGitOp,
  repairProjectOwnership,
} from "./project_owner";
import {
  INTERRUPTED_SUMMARY,
  PENDING_MAX_AGE_MS,
  WEBHOOK_MAX_ATTEMPTS,
  clearAllPendingCallbacks,
  clearCursorJobsState,
  decryptPendingAuth,
  loadCursorJobsState,
  loadDefaultCallbackUrl,
  loadPendingCallbacks,
  persistCursorJobsState,
  persistPendingCallback,
  redactCallbackUrl,
  removePendingCallback,
  updatePendingCallback,
  webhookBackoffMs,
  type PendingCallbackRecord,
  type WebhookAttempt,
} from "./cursor_callbacks";
import { loadCallbackAuthFromVault } from "./secrets_vault";
import {
  mergeCursorJobUsage,
  parseStoredJobUsage,
  type CursorJobUsage,
} from "./cursor_job_usage";
import { redactSecrets } from "./redact";
import { scrubSecretShapes } from "./bot_chat_read";
import {
  assertKnownCursorModel,
  cancelRun,
  createChat,
  cursorConfigured,
  defaultModel,
  getCursorRunActivityAt,
  getLastCursorRunError,
  getWorkspace,
  jobStallMs,
  saveWorkspace,
  listModels,
  listedModelIds,
  startCursorRun,
  trimAgentError,
} from "./cursor";
import { pushNotification } from "./notifications";
import { appendTrace } from "./trace";
import {
  ensureRuntimeDirs,
  RUNTIME_DIR,
} from "./config";
import {
  existsSync as fsExists,
  mkdirSync as fsMkdir,
  readdirSync as fsReaddir,
  readFileSync as fsRead,
  renameSync as fsRename,
  writeFileSync as fsWrite,
} from "node:fs";
import { join as pathJoin } from "node:path";
import { editChecklist, editLockedChecklist, stampItemResult } from "./recursive/checklist";
import {
  addOffer,
  detectCorrection,
  getOffer,
  openOffersForChat,
  setOfferStatus,
  type CorrectionOffer,
} from "./recursive/corrections";
import { runRecursive, plainReason } from "./recursive/engine";
import { syncUpstream } from "./recursive/scope";
import type { EngineRoles } from "./recursive/engine";
import { toPublic, type RecursivePublic } from "./recursive/public";
import { makeRealChecklistWriter, realReviewerAgent } from "./recursive/roles_real";
import { enterSdkWorkerScope, killSdkWorkers } from "./cursor_sdk_host";
import {
  appendProfileCheck,
  loadRecursiveSettings,
  resolveRecursiveEnabled,
  resolveRecursiveOptions,
  type RecursiveMcpParams,
} from "./recursive/settings";
import { createStubRoles, LAUNCH_STUB, loadStubScript } from "./recursive/stub";
import type {
  Checklist,
  ItemResult,
  RecursiveOptions,
  RecursiveReport,
} from "./recursive/types";

export type CursorJobStatus =
  | "queued"
  | "running"
  | "done"
  | "error"
  | "timeout"
  | "interrupted"
  | "cancelled"
  /** Recursive jobs only: the loop ended without a PASS (see `recursive.reason`). */
  | "needs_you";

export type CursorJobCommit = {
  hash: string;
  short: string;
  subject: string;
  dirty: boolean;
  branch?: string;
};

export type CursorJobDismissAction = "dismiss" | "undismiss";

export type CursorJobDismissEvent = {
  at: number;
  by: string;
  action: CursorJobDismissAction;
};

export type ChecklistItemVerificationVerdict = "done" | "n/a" | "open";


/** Soft human overlay on a checklist item. Append-only; never overwrites the stored reviewer verdict. */
export type ChecklistItemVerification = {
  itemId: string;
  verdict: ChecklistItemVerificationVerdict;
  verifiedAt: number;
  verifiedBy: string;
  evidence: string;
};

export type CursorJob = {
  id: string;
  projectId: string;
  chatId: string;
  status: CursorJobStatus;
  prompt: string;
  model: string;
  /** Cursor SDK model params (effort/fast/context) when the catalog exposes them. */
  modelParams?: Array<{ id: string; value: string }>;
  mode: string;
  cwd: string;
  branch: string;
  summary?: string;
  commit?: CursorJobCommit | null;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  source?: string;
  callbackUrl?: string;
  webhookDelivered?: boolean;
  webhookError?: string;
  /** Epoch ms of the successful delivery (if any). */
  webhookSentAt?: number;
  /** Number of POST attempts so far. */
  webhookAttempts?: number;
  webhookLastStatusCode?: number;
  webhookLastAttemptAt?: number;
  webhookAttemptLog?: WebhookAttempt[];
  /** True when a webhook auth value was set for this job (never the value itself). */
  callbackAuthExpected?: boolean;
  /** HB-OWN-01: .git ownership probe after the job settles. */
  ownershipQa?: {
    ok: boolean;
    foreignCount?: number;
    samples?: string[];
    error?: string;
  };
  /** Recursive mode only (additive): compact report; see recursive/public.ts. */
  recursive?: RecursivePublic;
  /**
   * 1.26.2 — seatmate/requester bot to wake when the job finishes (first-party).
   * Independent of external callbackUrl success.
   */
  wakeBotId?: string;
  /** Epoch ms when deliverInternalJobWake ran (dedupe). */
  internalWakeAt?: number;
  /**
   * Soft dismiss from Work > Apps (operator only). Does not change status or
   * delete the job; hidden in the jobs list by default.
   */
  dismissedAt?: number;
  dismissedBy?: string;
  /** Append-only dismiss / undismiss log. Current state is dismissedAt/dismissedBy. */
  dismissHistory?: CursorJobDismissEvent[];
  /**
   * Append-only human verifications of checklist items (done / n/a / open).
   * Does not change item.verdict or delete records.
   */
  itemVerifications?: ChecklistItemVerification[];
  /**
   * Tokens the Cursor CLI reported for this job (`run.wait()` result `usage`
   * plus `model`). Each field is null when that run omitted it. Successive
   * runs of the same job add the counts the CLI did report.
   */
  usage?: CursorJobUsage;
  /** `git rev-parse HEAD` when the job started. Same owner rules as `gitTip`. */
  startingSha?: string;
  /** HEAD, local branch tips, stashes, and upstream/remote tips at start. Compared at finish. */
  gitStart?: { head: string; branches: string; stashes: string; upstream: string };
  /**
   * Explicit opt-in. Default off. Commit, push, branch, and stash stay off
   * unless the request sets this.
   */
  allowGitWrites?: boolean;
  /** Branch the request named. Absent when the caller left branch unset. */
  namedBranch?: string;
  /**
   * Lineage root. Original jobs use their own id. A resume keeps this id
   * (same job record) so the chain stays ba7a… → same id.
   */
  rootId?: string;
  /** Previous job id in the lineage. Same as id when resume reuses the record. */
  parentId?: string;
  /** How many times this job was resumed after interrupt. */
  resumeCount?: number;
  /** SHA the job last observed on its branch (start SHA, or a later commit). */
  lastCommitSha?: string;
  /** SHA this job (or a same-SHA push) last published for its branch. */
  lastPushedSha?: string;
  /** Set when a Floor cap is configured and totalTokens is a number over it. */
  overTokenCap?: boolean;
  codeQuality?: CodeQualityReport;
  /** Derived for the Work > Apps list — never persisted. Never written as status. */
  resolved?: boolean;
  listLabel?: string;
  openItemCount?: number;
  superseded?: boolean;
  supersededBy?: string;
  /** Epoch ms of the last observed job progress (stream, follow-up, or start). */
  lastActivityAt?: number;
  /** Seconds since lastActivityAt. Derived on read. */
  idleSeconds?: number;
  /** Milliseconds since lastActivityAt. Derived on read. */
  idleMs?: number;
  /** True when a running job has been idle past the warning threshold. */
  idleWarning?: boolean;
  /** `ok` | `idle_warning`. Derived on read. */
  progressState?: "ok" | "idle_warning";
  /** Set after the idle-warning notification has been sent once. */
  idleWarnedAt?: number;
  /** Queued steer/follow-up instructions for this job lineage. */
  followups?: CursorJobFollowup[];
};

export type CursorJobFollowup = {
  at: number;
  instruction: string;
  actor?: string;
};

/** Real cursor job ids are 12 lowercase hex chars (`randomBytes(6)`). */
export const CURSOR_JOB_ID_RE = /^[a-f0-9]{12}$/;

export function isCursorJobId(jobId: string): boolean {
  return CURSOR_JOB_ID_RE.test(String(jobId || ""));
}

let jobClock: () => number = () => Date.now();

function jobNow(): number {
  return jobClock();
}

/** Test-only: inject a clock for idle-warning sweeps. Pass null to restore. */
export function _setCursorJobNowForTests(fn: (() => number) | null): void {
  jobClock = fn || (() => Date.now());
}

let idleWarnClampLogged = "";

export function jobIdleWarnMs(): number {
  const raw = Number(process.env.HOMEBASE_JOB_IDLE_WARN_MS);
  let warn = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 15 * 60_000;
  const stall = jobStallMs("idle-warn");
  if (stall > 0 && warn >= stall) {
    const clamped = Math.max(0, stall - 1);
    const key = `${warn}:${stall}:${clamped}`;
    if (idleWarnClampLogged !== key) {
      idleWarnClampLogged = key;
      appendTrace(
        "warn",
        `HOMEBASE_JOB_IDLE_WARN_MS=${warn} is not below HOMEBASE_JOB_STALL_MS=${stall}; clamping idle warning to ${clamped}ms`,
        "cursor-job",
      );
    }
    warn = clamped;
  }
  return warn;
}

function jobIdleSweepIntervalMs(): number {
  const raw = Number(process.env.HOMEBASE_JOB_IDLE_SWEEP_MS);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const warn = jobIdleWarnMs();
  if (warn <= 0) return 15_000;
  return Math.min(15_000, Math.max(200, Math.floor(warn / 4)));
}

export type CursorJobRunOpts = {
  chatId: string;
  prompt: string;
  model: string;
  modelParams?: Array<{ id: string; value: string }>;
  mode: string;
  cwd?: string;
  queueIfBusy?: boolean;
  source?: "web" | "mcp" | "system" | "dan";
  sourceLabel?: string;
  jobId?: string;
  /** Recursive worker runs keep the chat's picked mode instead of resetting it to "agent". */
  keepTabMode?: boolean;
  /** Skip posting another user bubble when the kickoff already did. */
  skipUserMessage?: boolean;
  /** Recursive follow-up after reviewer fail — highlight as cross-check. */
  recursivePhase?: "cross_check";
  /** When the sandbox probe succeeded: run this worker inside bwrap. */
  runtimeSandbox?: boolean;
  onStarted?: () => void;
  /**
   * When the chat is busy: false queues the prompt for the next turn without
   * aborting the live run. Follow-ups use this so steering does not cancel work.
   */
  interject?: boolean;
};

type JobDeps = {
  runner: (projectId: string, opts: CursorJobRunOpts) => Promise<void>;
  configured: () => boolean;
  getProject: (id: string) => { path: string } | undefined;
  createChat: typeof createChat;
  workspace: typeof getWorkspace;
  validateModel: (model: string) => Promise<void>;
  lastRunError: (projectId: string, chatId: string) => string | undefined;
  /** Model ids Home Base can offer (for the different-model reviewer pick). */
  modelIds: () => Promise<string[]>;
};

function defaultDeps(): JobDeps {
  return {
    runner: startCursorRun,
    configured: cursorConfigured,
    getProject: (id) => loadProjects().get(id),
    createChat,
    workspace: getWorkspace,
    validateModel: assertKnownCursorModel,
    lastRunError: getLastCursorRunError,
    modelIds: defaultModelIds,
  };
}

async function defaultModelIds(): Promise<string[]> {
  return listedModelIds(await listModels());
}

let deps: JobDeps = defaultDeps();

/** Test-only: stub the Cursor run / project lookup. Pass null to restore. */
export function _setCursorJobDepsForTests(partial: Partial<JobDeps> | null): void {
  deps = partial ? { ...defaultDeps(), ...partial } : defaultDeps();
}

/** Test-only: drop in-memory jobs between cases. */
const holdActiveForTests = new Set<string>();

/** Test-only: keep a running job from being auto-finished (no worker/chat). */
export function _holdActiveCursorJobForTests(jobId: string | null): void {
  if (jobId) holdActiveForTests.add(jobId);
  else holdActiveForTests.clear();
}

/** Test-only: set lastActivityAt so idle-warning cases do not wait 15 minutes. */
export function _setCursorJobLastActivityForTests(jobId: string, at: number): void {
  hydrateJobsFromDisk();
  const job = jobs.get(String(jobId || "").trim());
  if (!job) return;
  job.lastActivityAt = at;
  job.idleWarnedAt = undefined;
  jobs.set(job.id, job);
}

export function _resetCursorJobsForTests(): void {
  stopCursorJobIdleSweeper();
  _setCursorJobNowForTests(null);
  idleWarnClampLogged = "";
  for (const t of retryTimers.values()) clearTimeout(t);
  retryTimers.clear();
  const runs = [...recursiveByJob.values()];
  recursiveByJob.clear();
  for (const rs of runs) {
    rs.cancelled = true;
    try {
      rs.ac.abort();
    } catch {
      /* ignore */
    }
    try {
      rs.pendingApproval?.reject(new Error("reset"));
    } catch {
      /* ignore */
    }
  }
  jobs.clear();
  callbackAuthByJobId.clear();
  holdActiveForTests.clear();
  listFlagCtxOverride = null;
  clearAllPendingCallbacks();
  clearCursorJobsState();
  jobsHydrated = false;
}

/** Drop in-memory state only (leave pending + job files) — simulates a process restart. */
export function _forgetInMemoryJobsForTests(): void {
  for (const t of retryTimers.values()) clearTimeout(t);
  retryTimers.clear();
  jobs.clear();
  recursiveByJob.clear();
  callbackAuthByJobId.clear();
  jobsHydrated = false;
}

const jobs = new Map<string, CursorJob>();

/** Live Recursive-mode state per job (engine report, abort, checklist approval). */
type RecursiveRunState = {
  report: RecursiveReport;
  ac: AbortController;
  cancelled: boolean;
  done: Promise<void>;
  /** Kept so a human-triggered "Re-run check" can reuse the same roles/options (no new worker). */
  roles?: EngineRoles;
  options?: RecursiveOptions;
  isStub?: boolean;
  /** A post-exit action (re-run) is in flight: other actions are refused. */
  busy?: boolean;
  pendingApproval?: {
    checklist: Checklist;
    resolve: (c: Checklist) => void;
    reject: (e: Error) => void;
  };
};
const recursiveByJob = new Map<string, RecursiveRunState>();

export type RecursiveRolesCtx = {
  jobId: string;
  projectId: string;
  chatId: string;
  cwd: string;
  prompt: string;
  branch: string;
  model: string;
  options: RecursiveOptions;
};
/** Test-only: replace the roles (worker/checklist/reviewer agent). Never reachable from MCP/UI. */
let recursiveRolesOverride: ((c: RecursiveRolesCtx) => EngineRoles) | null = null;
export function _setRecursiveRolesForTests(
  f: ((c: RecursiveRolesCtx) => EngineRoles) | null,
): void {
  recursiveRolesOverride = f;
}
/** Test-only: where recursive work copies / reports go. */
let recursiveWorkRoot: string | undefined;
export function _setRecursiveWorkRootForTests(p: string | undefined): void {
  recursiveWorkRoot = p;
}
let recursiveMinBudgetMs: number | undefined;
export function _setRecursiveMinBudgetForTests(n: number | undefined): void {
  recursiveMinBudgetMs = n;
}
let recursiveSettingsOverride: (() => ReturnType<typeof loadRecursiveSettings>) | null = null;
export function _setRecursiveSettingsForTests(
  f: (() => ReturnType<typeof loadRecursiveSettings>) | null,
): void {
  recursiveSettingsOverride = f;
}
/** Webhook Authorization header values — memory only; never on CursorJob / disk JSON. */
const callbackAuthByJobId = new Map<string, string>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
let jobsHydrated = false;
const MAX_JOBS = 40;
const DEFAULT_SUMMARY_LINES = 40;
const DEFAULT_SUMMARY_CHARS = 8000;
const KICKOFF_WAIT_MS = 15_000;
const IDLE_POLL_MS = 200;
/** Status waitMs ceiling — same 45 minute cap as homebase_cursor_job. */
export const JOB_STATUS_WAIT_MAX_MS = 45 * 60_000;

function envCap(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

export function jobSummaryLineCap(): number {
  return envCap("HOMEBASE_JOB_SUMMARY_MAX_LINES", DEFAULT_SUMMARY_LINES, 1, 200);
}

export function jobSummaryCharCap(): number {
  return envCap("HOMEBASE_JOB_SUMMARY_MAX_CHARS", DEFAULT_SUMMARY_CHARS, 200, 32_000);
}

const TERMINAL_STATUSES: ReadonlySet<CursorJobStatus> = new Set([
  "done",
  "error",
  "timeout",
  "interrupted",
  "cancelled",
  "needs_you",
]);

function isTerminalStatus(status: unknown): status is CursorJobStatus {
  return (
    typeof status === "string" &&
    TERMINAL_STATUSES.has(status as CursorJobStatus)
  );
}

function persistJobsNow(): void {
  try {
    const ordered = [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt);
    persistCursorJobsState(
      ordered.slice(0, MAX_JOBS).map((j) => {
        const rest: Record<string, unknown> = { ...j };
        for (const key of ["stale", "superseded", "supersededBy", "resolved", "listLabel", "openItemCount"]) {
          delete rest[key];
        }
        return rest;
      }),
    );
  } catch (e) {
    appendTrace(
      "warn",
      `cursor jobs persist failed: ${e instanceof Error ? e.message : String(e)}`,
      "cursor-job",
    );
  }
}

function parseGitStart(raw: unknown): CursorJob["gitStart"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  return {
    head: String(o.head || ""),
    branches: String(o.branches || ""),
    stashes: String(o.stashes || ""),
    upstream: String(o.upstream || ""),
  };
}

function parseStoredCodeQuality(raw: unknown): CursorJob["codeQuality"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const reason = String(o.reason || "");
  if (!isCodeQualityReason(reason)) return undefined;
  const findings = (v: unknown) => {
    if (!Array.isArray(v)) return [];
    return v
      .map((row) => {
        if (!row || typeof row !== "object") return null;
        const f = row as Record<string, unknown>;
        const id = String(f.id || "").trim().slice(0, 64);
        if (!id) return null;
        return {
          id,
          path: String(f.path || "").slice(0, 200),
          line: Number(f.line) || 0,
          rule: String(f.rule || "").slice(0, 80),
          text: String(f.text || "").slice(0, 160),
        };
      })
      .filter((f): f is NonNullable<typeof f> => !!f)
      .slice(0, 20);
  };
  return {
    ok: o.ok === true,
    reason,
    secrets: findings(o.secrets),
    slop: findings(o.slop),
    at: Number(o.at) || 0,
  };
}

function hydrateJobsFromDisk(): void {
  if (jobsHydrated) return;
  jobsHydrated = true;
  try {
    for (const raw of loadCursorJobsState()) {
      const id = String(raw.id || "").trim();
      if (!id || jobs.has(id)) continue;
      const status = String(raw.status || "error") as CursorJobStatus;
      const rawParams = Array.isArray(raw.modelParams) ? raw.modelParams : [];
      const modelParams = rawParams
        .map((p) => {
          if (!p || typeof p !== "object") return null;
          const o = p as { id?: unknown; value?: unknown };
          const pid = String(o.id || "").trim();
          const value = String(o.value ?? "").trim();
          return pid && value ? { id: pid, value } : null;
        })
        .filter((p): p is { id: string; value: string } => !!p);
      const job: CursorJob = {
        id,
        projectId: String(raw.projectId || ""),
        chatId: String(raw.chatId || ""),
        status,
        prompt: String(raw.prompt || ""),
        model: String(raw.model || ""),
        ...(modelParams.length ? { modelParams } : {}),
        mode: String(raw.mode || ""),
        cwd: String(raw.cwd || ""),
        branch: String(raw.branch || ""),
        summary: typeof raw.summary === "string" ? raw.summary : undefined,
        commit: (raw.commit as CursorJobCommit | null | undefined) ?? undefined,
        error: typeof raw.error === "string" ? raw.error : undefined,
        startedAt: Number(raw.startedAt) || 0,
        finishedAt:
          raw.finishedAt != null ? Number(raw.finishedAt) : undefined,
        source: typeof raw.source === "string" ? raw.source : undefined,
        callbackUrl:
          typeof raw.callbackUrl === "string" ? raw.callbackUrl : undefined,
        webhookDelivered:
          raw.webhookDelivered != null
            ? Boolean(raw.webhookDelivered)
            : undefined,
        webhookError:
          typeof raw.webhookError === "string" ? raw.webhookError : undefined,
        webhookSentAt:
          raw.webhookSentAt != null ? Number(raw.webhookSentAt) : undefined,
        webhookAttempts:
          raw.webhookAttempts != null
            ? Number(raw.webhookAttempts)
            : undefined,
        webhookLastStatusCode:
          raw.webhookLastStatusCode != null
            ? Number(raw.webhookLastStatusCode)
            : undefined,
        webhookLastAttemptAt:
          raw.webhookLastAttemptAt != null
            ? Number(raw.webhookLastAttemptAt)
            : undefined,
        webhookAttemptLog: Array.isArray(raw.webhookAttemptLog)
          ? (raw.webhookAttemptLog as WebhookAttempt[])
          : undefined,
        callbackAuthExpected: Boolean(raw.callbackAuthExpected),
        ownershipQa: raw.ownershipQa as CursorJob["ownershipQa"],
        recursive:
          raw.recursive && typeof raw.recursive === "object"
            ? (raw.recursive as RecursivePublic)
            : undefined,
        wakeBotId:
          typeof raw.wakeBotId === "string" ? raw.wakeBotId.slice(0, 64) : undefined,
        internalWakeAt:
          raw.internalWakeAt != null ? Number(raw.internalWakeAt) : undefined,
        dismissedAt:
          raw.dismissedAt != null && Number(raw.dismissedAt) > 0
            ? Number(raw.dismissedAt)
            : undefined,
        dismissedBy:
          typeof raw.dismissedBy === "string" && raw.dismissedBy.trim()
            ? raw.dismissedBy.trim().slice(0, 128)
            : undefined,
        dismissHistory: parseDismissHistory(raw.dismissHistory),
        itemVerifications: parseItemVerifications(raw.itemVerifications),
        usage: parseStoredJobUsage(raw.usage),
        startingSha:
          typeof raw.startingSha === "string" && /^[0-9a-f]{7,40}$/i.test(raw.startingSha)
            ? raw.startingSha
            : undefined,
        gitStart: parseGitStart(raw.gitStart),
        allowGitWrites: raw.allowGitWrites === true ? true : undefined,
        namedBranch:
          typeof raw.namedBranch === "string" && raw.namedBranch.trim()
            ? raw.namedBranch.trim().slice(0, 200)
            : undefined,
        rootId:
          typeof raw.rootId === "string" && raw.rootId.trim()
            ? raw.rootId.trim().slice(0, 64)
            : undefined,
        parentId:
          typeof raw.parentId === "string" && raw.parentId.trim()
            ? raw.parentId.trim().slice(0, 64)
            : undefined,
        resumeCount:
          raw.resumeCount != null && Number.isFinite(Number(raw.resumeCount))
            ? Math.max(0, Math.floor(Number(raw.resumeCount)))
            : undefined,
        lastCommitSha:
          typeof raw.lastCommitSha === "string" && /^[0-9a-f]{7,40}$/i.test(raw.lastCommitSha)
            ? raw.lastCommitSha
            : undefined,
        lastPushedSha:
          typeof raw.lastPushedSha === "string" && /^[0-9a-f]{7,40}$/i.test(raw.lastPushedSha)
            ? raw.lastPushedSha
            : undefined,
        overTokenCap: raw.overTokenCap === true ? true : undefined,
        codeQuality: parseStoredCodeQuality(raw.codeQuality),
        lastActivityAt:
          raw.lastActivityAt != null && Number(raw.lastActivityAt) > 0
            ? Number(raw.lastActivityAt)
            : undefined,
        idleWarnedAt:
          raw.idleWarnedAt != null && Number(raw.idleWarnedAt) > 0
            ? Number(raw.idleWarnedAt)
            : undefined,
        followups: parseFollowups(raw.followups),
      };
      // Prefer the dedicated recursive report file when the job JSON lacks it
      // (older persists / restart) so needs_you recursive jobs keep their detail.
      if (!job.recursive) {
        const recovered = loadRecoveredRecursive(id);
        if (recovered) job.recursive = recovered;
      }
      jobs.set(id, job);
    }
  } catch (e) {
    appendTrace(
      "warn",
      `cursor jobs hydrate failed: ${e instanceof Error ? e.message : String(e)}`,
      "cursor-job",
    );
  }
}

/**
 * Resolve webhook Authorization header value.
 * Per-job `callbackAuth` wins; else the Settings vault default.
 * `HOMEBASE_CALLBACK_AUTH` env is never read for delivery.
 * Value is sent exactly (e.g. "Bearer abc") — do not add a Bearer prefix here.
 */
export function resolveCallbackAuth(param?: string | null): string | undefined {
  const fromParam = String(param ?? "").trim();
  if (fromParam) return fromParam;
  const fromVault = loadCallbackAuthFromVault();
  return fromVault || undefined;
}

/** Strip known callback auth material from error/log strings. */
export function redactCallbackSecrets(
  raw: unknown,
  ...secrets: Array<string | undefined | null>
): string {
  let s = String(raw ?? "");
  if (!s) return s;
  for (const secret of secrets) {
    const v = String(secret || "").trim();
    if (v.length < 4) continue;
    if (s.includes(v)) s = s.split(v).join("[redacted]");
  }
  s = redactSecrets(s);
  // Generic Authorization / Bearer shapes (trimAgentError-compatible).
  s = s.replace(
    /(authorization)\s*[=:]\s*\S+/gi,
    "$1=***",
  );
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, "Bearer ***");
  return s;
}

function parseFollowups(raw: unknown): CursorJobFollowup[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CursorJobFollowup[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const instruction = String(o.instruction || "").trim();
    if (!instruction) continue;
    out.push({
      at: Number(o.at) || 0,
      instruction: instruction.slice(0, 8_000),
      ...(typeof o.actor === "string" && o.actor.trim()
        ? { actor: o.actor.trim().slice(0, 128) }
        : {}),
    });
  }
  return out.length ? out.slice(-40) : undefined;
}

function noteJobActivity(job: CursorJob, at = jobNow()): void {
  job.lastActivityAt = at;
  if (job.idleWarnedAt && at >= job.idleWarnedAt) {
    job.idleWarnedAt = undefined;
  }
}

function withJobProgress(job: CursorJob, now = jobNow()): CursorJob {
  const live = getCursorRunActivityAt(job.projectId, job.chatId);
  const last = Math.max(job.lastActivityAt || job.startedAt || 0, live || 0);
  if (live && live > (job.lastActivityAt || 0)) job.lastActivityAt = live;
  const idleMs = Math.max(0, now - last);
  const idleSeconds = Math.max(0, Math.floor(idleMs / 1000));
  const active = job.status === "queued" || job.status === "running";
  const warnMs = jobIdleWarnMs();
  const idleWarning = Boolean(active && warnMs > 0 && idleMs >= warnMs);
  if (idleWarning && !job.idleWarnedAt) {
    job.idleWarnedAt = now;
    try {
      pushNotification(
        "Cursor job idle",
        `Job ${job.id} on ${job.projectId} has been idle for ${idleSeconds}s. Steer with a follow-up or cancel.`,
        {
          level: "warn",
          category: "cursor-job",
          meta: { jobId: job.id, projectId: job.projectId, idleSeconds },
        },
      );
    } catch {
      /* notification must not break status */
    }
    persistJobsNow();
  }
  return {
    ...job,
    lastActivityAt: last,
    idleSeconds,
    idleMs,
    idleWarning,
    progressState: idleWarning ? "idle_warning" : "ok",
  };
}

/**
 * Check queued/running jobs and emit the idle-warning notification once per
 * idle episode. Safe to call from the server sweeper without any client poll.
 */
export function sweepCursorJobIdleWarnings(now = jobNow()): { checked: number; warned: number } {
  hydrateJobsFromDisk();
  let checked = 0;
  let warned = 0;
  for (const job of jobs.values()) {
    if (job.status !== "queued" && job.status !== "running") continue;
    checked += 1;
    const before = job.idleWarnedAt;
    withJobProgress(job, now);
    if (!before && job.idleWarnedAt) warned += 1;
  }
  return { checked, warned };
}

let idleSweepTimer: ReturnType<typeof setInterval> | null = null;

/** Start the unref'd idle-warning sweeper. Idempotent. */
export function startCursorJobIdleSweeper(opts: { intervalMs?: number } = {}): void {
  if (idleSweepTimer) return;
  jobIdleWarnMs();
  const intervalMs = Math.max(50, Math.floor(Number(opts.intervalMs) || jobIdleSweepIntervalMs()));
  idleSweepTimer = setInterval(() => {
    try {
      sweepCursorJobIdleWarnings();
    } catch (e) {
      appendTrace(
        "warn",
        `cursor job idle sweep failed: ${e instanceof Error ? e.message : String(e)}`,
        "cursor-job",
      );
    }
  }, intervalMs);
  if (idleSweepTimer && typeof idleSweepTimer === "object" && "unref" in idleSweepTimer) {
    idleSweepTimer.unref();
  }
}

/** Stop the idle-warning sweeper (server shutdown / tests). */
export function stopCursorJobIdleSweeper(): void {
  if (!idleSweepTimer) return;
  clearInterval(idleSweepTimer);
  idleSweepTimer = null;
}

export function cursorJobIdleSweeperRunning(): boolean {
  return idleSweepTimer != null;
}

/** Record fresh job activity so idleMs / idleSeconds reset. */
export function touchCursorJobActivity(jobId: string, at = jobNow()): void {
  hydrateJobsFromDisk();
  const job = jobs.get(String(jobId || "").trim());
  if (!job) return;
  noteJobActivity(job, at);
  jobs.set(job.id, job);
  persistJobsNow();
}

function publicJob(job: CursorJob): CursorJob {
  // callbackAuth lives only in callbackAuthByJobId / pending authEnc — never copy it onto the job.
  const rs = recursiveByJob.get(job.id);
  const progressed = withJobProgress(job);
  return {
    ...progressed,
    callbackAuthExpected: Boolean(job.callbackAuthExpected),
    ...(rs ? { recursive: toPublic(rs.report, { actions: recursiveActionsFor(job, rs), offers: offersFor(job) }) } : {}),
  };
}

function forgetCallbackAuth(jobId: string): void {
  callbackAuthByJobId.delete(jobId);
}

function clearRetryTimer(jobId: string): void {
  const t = retryTimers.get(jobId);
  if (t) clearTimeout(t);
  retryTimers.delete(jobId);
}

function trimJobs(): void {
  if (jobs.size <= MAX_JOBS) return;
  const ordered = [...jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
  while (jobs.size > MAX_JOBS && ordered.length) {
    const old = ordered.shift();
    if (!old) break;
    if (!isTerminalStatus(old.status)) break;
    // Prefer dropping successful/no-webhook terminals first; failed health last.
    const keepFailedHealth =
      old.callbackUrl &&
      old.webhookDelivered === false &&
      (old.webhookAttempts || 0) >= WEBHOOK_MAX_ATTEMPTS &&
      ordered.some(
        (j) =>
          isTerminalStatus(j.status) &&
          !(
            j.callbackUrl &&
            j.webhookDelivered === false &&
            (j.webhookAttempts || 0) >= WEBHOOK_MAX_ATTEMPTS
          ),
      );
    if (keepFailedHealth) continue;
    forgetCallbackAuth(old.id);
    clearRetryTimer(old.id);
    recursiveByJob.delete(old.id);
    jobs.delete(old.id);
  }
  persistJobsNow();
}

/** HEAD at job start. Same owner rules as gitTip. Missing git stays unset. */
export function readStartingSha(cwd: string): string | undefined {
  if (!cwd || !existsSync(cwd)) return undefined;
  try {
    const hash = runOperatorCmd("git", ["rev-parse", "HEAD"], { cwd, timeoutMs: 8_000 });
    if (hash.code !== 0) return undefined;
    const h = String(hash.stdout || "").trim();
    if (!/^[0-9a-f]{7,40}$/i.test(h)) return undefined;
    return h;
  } catch {
    return undefined;
  }
}

class GitSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitSnapshotError";
  }
}

function gitList(cwd: string, args: string[]): string {
  try {
    const r = runOperatorCmd("git", args, { cwd, timeoutMs: 8_000 });
    if (r.code !== 0) {
      const detail = String(r.stderr || r.stdout || "").trim().slice(0, 200);
      throw new GitSnapshotError(
        `git ${args[0] || "command"} failed${detail ? `: ${detail}` : ""}`,
      );
    }
    return String(r.stdout || "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .sort()
      .join("\n");
  } catch (e) {
    if (e instanceof GitSnapshotError) throw e;
    throw new GitSnapshotError(e instanceof Error ? e.message : String(e));
  }
}

function currentBranchName(cwd: string): string {
  try {
    const r = runOperatorCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeoutMs: 8_000,
    });
    if (r.code !== 0) return "";
    const name = String(r.stdout || "").trim();
    if (!name || name === "HEAD") return "";
    return name;
  } catch {
    return "";
  }
}

function parseBranchTips(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of String(raw || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.lastIndexOf(" ");
    if (sp <= 0) {
      out.set(trimmed, "");
      continue;
    }
    out.set(trimmed.slice(0, sp), trimmed.slice(sp + 1));
  }
  return out;
}

function cwdHasGitDir(cwd: string): boolean {
  return Boolean(cwd) && existsSync(join(cwd, ".git"));
}

function gitStartSnapshot(cwd: string): NonNullable<CursorJob["gitStart"]> {
  const head = readStartingSha(cwd);
  if (!head) {
    throw new GitSnapshotError("git rev-parse HEAD failed at job snapshot");
  }
  return {
    head,
    branches: gitList(cwd, [
      "for-each-ref",
      "--format=%(refname:short) %(objectname)",
      "refs/heads",
    ]),
    stashes: gitList(cwd, ["stash", "list"]),
    upstream: gitList(cwd, [
      "for-each-ref",
      "--format=%(refname:short) %(objectname)",
      "refs/remotes",
    ]),
  };
}

function formatGitFailure(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return `Git snapshot failed (${msg})`;
}

function gitDrift(job: CursorJob): string {
  if (!job.gitStart) return "";
  let now: NonNullable<CursorJob["gitStart"]>;
  try {
    now = gitStartSnapshot(job.cwd);
  } catch (e) {
    return formatGitFailure(e);
  }
  const start = job.gitStart;
  if (job.allowGitWrites) {
    const allowed = String(job.namedBranch || "").trim();
    if (!allowed) {
      return "Git writes require an explicit non-protected branch.";
    }
    const before = parseBranchTips(start.branches);
    const after = parseBranchTips(now.branches);
    const moved: string[] = [];
    for (const [name, sha] of before) {
      if (name === allowed) continue;
      if (after.get(name) !== sha) moved.push(name);
    }
    if (!moved.length) return "";
    return `Git writes may only move ${allowed} (also changed: ${moved.join(", ")}).`;
  }
  const parts: string[] = [];
  if (now.head !== start.head) parts.push("HEAD changed");
  if (now.branches !== start.branches) parts.push("branch list changed");
  if (now.stashes !== start.stashes) parts.push("stash list changed");
  if (now.upstream !== (start.upstream || "")) parts.push("upstream ref changed");
  if (!parts.length) return "";
  return `Git writes are not allowed for this job (${parts.join(", ")}).`;
}

export function gitTip(cwd: string): CursorJobCommit | null {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    // Never run git as root in a user checkout (HB-OWN-01).
    const hash = runOperatorCmd("git", ["rev-parse", "HEAD"], {
      cwd,
      timeoutMs: 8_000,
    });
    if (hash.code !== 0) return null;
    const h = String(hash.stdout || "").trim();
    if (!/^[0-9a-f]{7,40}$/i.test(h)) return null;
    const subj = runOperatorCmd("git", ["log", "-1", "--pretty=%s"], {
      cwd,
      timeoutMs: 8_000,
    });
    const dirty = runOperatorCmd("git", ["status", "--porcelain"], {
      cwd,
      timeoutMs: 8_000,
    });
    const branch = runOperatorCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      timeoutMs: 8_000,
    });
    return {
      hash: h,
      short: h.slice(0, 7),
      subject: String(subj.stdout || "").trim().slice(0, 200),
      dirty: Boolean(String(dirty.stdout || "").trim()),
      branch: String(branch.stdout || "").trim() || undefined,
    };
  } catch {
    return null;
  }
}

function readBranchSha(cwd: string, branch: string): string | undefined {
  const name = String(branch || "").trim();
  if (!cwd || !name) return undefined;
  try {
    const r = runOperatorCmd("git", ["rev-parse", "--verify", `refs/heads/${name}`], {
      cwd,
      timeoutMs: 8_000,
    });
    const h = String(r.stdout || "").trim();
    if (r.code === 0 && /^[0-9a-f]{7,40}$/i.test(h)) return h;
  } catch {
    /* ignore */
  }
  return undefined;
}

function readRemoteBranchSha(cwd: string, branch: string): string | undefined {
  const name = String(branch || "").trim();
  if (!cwd || !name) return undefined;
  try {
    const r = runOperatorCmd("git", ["rev-parse", "--verify", `refs/remotes/origin/${name}`], {
      cwd,
      timeoutMs: 8_000,
    });
    const h = String(r.stdout || "").trim();
    if (r.code === 0 && /^[0-9a-f]{7,40}$/i.test(h)) return h;
  } catch {
    /* ignore */
  }
  return undefined;
}

/** Keep lastCommitSha / lastPushedSha current while a job is active. */
export function refreshJobGitShas(job: CursorJob): void {
  if (!job?.cwd) return;
  const branch = String(job.namedBranch || job.branch || "").trim();
  const tip = branch ? readBranchSha(job.cwd, branch) : gitTip(job.cwd)?.hash;
  if (tip) {
    if (job.allowGitWrites === true) job.lastCommitSha = tip;
    else if (!job.lastCommitSha) job.lastCommitSha = job.startingSha || tip;
  }
  const pushed = branch ? readRemoteBranchSha(job.cwd, branch) : undefined;
  if (pushed) job.lastPushedSha = pushed;
}

/** Record a successful same-SHA (or job) push so a later no-op push still matches. */
export function noteCursorJobPush(projectId: string, branch: string, sha: string): void {
  const pid = String(projectId || "").trim();
  const name = String(branch || "").trim();
  const hash = String(sha || "").trim();
  if (!pid || !name || !/^[0-9a-f]{7,40}$/i.test(hash)) return;
  for (const job of jobs.values()) {
    if (job.projectId !== pid) continue;
    if (job.status !== "queued" && job.status !== "running") continue;
    const jobBranch = String(job.namedBranch || job.branch || "").trim();
    if (jobBranch && jobBranch !== name) continue;
    job.lastPushedSha = hash;
    if (job.allowGitWrites === true) job.lastCommitSha = hash;
    jobs.set(job.id, job);
    persistJobsNow();
  }
}

/**
 * True when a push of `branch` would only publish a SHA the running job
 * already has locally (start SHA, last commit, last push, or live tip when
 * the job may write git). Other writes stay refused.
 */
export function cursorJobAllowsSameShaPush(
  projectId: string,
  cwd: string,
  branch: string,
): boolean {
  const active = projectHasActiveCursorJob(projectId);
  if (!active) return false;
  const name = String(branch || "").trim();
  if (!name) return false;
  const jobBranch = String(active.namedBranch || active.branch || "").trim();
  if (jobBranch && jobBranch !== name) return false;
  const local = readBranchSha(cwd, name);
  if (!local) return false;
  const allowed = new Set(
    [active.lastCommitSha, active.lastPushedSha, active.startingSha, active.commit?.hash]
      .map((s) => String(s || "").trim().toLowerCase())
      .filter(Boolean),
  );
  if (active.allowGitWrites === true) {
    const live = readBranchSha(cwd, name);
    if (live) allowed.add(live.toLowerCase());
  }
  return allowed.has(local.toLowerCase());
}

/** Hard cap so Grok never pays to re-read a novel. Default 8000 chars (was 1200). */
export function capSummary(raw: string): string {
  const maxLines = jobSummaryLineCap();
  const maxChars = jobSummaryCharCap();
  const lines = String(raw || "")
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l, i, arr) => l.length > 0 || (i > 0 && arr[i - 1]!.length > 0));
  const sliced = lines.slice(0, maxLines).join("\n").trim();
  if (sliced.length <= maxChars) return sliced;
  return `${sliced.slice(0, maxChars - 1).trimEnd()}…`;
}

function lastAssistantSummary(projectId: string, chatId: string): string {
  const ws = deps.workspace(projectId);
  const tab = ws.tabs.find((t) => t.id === chatId);
  if (!tab) return "";
  for (let i = (tab.messages || []).length - 1; i >= 0; i--) {
    const m = tab.messages[i]!;
    if (
      m.role === "assistant" ||
      m.role === "ask" ||
      m.role === "plan" ||
      m.role === "debug"
    ) {
      const t = String(m.text || "").trim();
      if (t) return capSummary(t);
    }
  }
  return "";
}

function chatRunning(projectId: string, chatId: string): boolean {
  const ws = deps.workspace(projectId);
  const tab = ws.tabs.find((t) => t.id === chatId);
  return Boolean(tab?.running);
}

/** Schedule work off the current MCP/HTTP request (and its abort signal). */
function detach(work: () => void): void {
  setImmediate(work);
}

/**
 * Rules appended to a job prompt. Git writes are off unless the request opts in.
 * The push target is never a hardcoded branch name.
 */
function explicitJobBranch(name: string): string {
  const branch = name.trim();
  if (!branch || protectedPushBranches().has(branch.toLowerCase())) return "";
  return branch;
}

export function handoffPrompt(
  userPrompt: string,
  opts: { allowGitWrites?: boolean; branch?: string; lean?: boolean } = {},
): string {
  const named = explicitJobBranch(String(opts.branch || ""));
  const git = opts.allowGitWrites && named
    ? `Git writes are allowed for this job. You may commit, push, create or switch branches, and stash. Push only \`${named}\`. Do not force-push.`
    : opts.allowGitWrites
      ? `Git writes are refused without an explicit non-protected branch. Do not commit. Do not push. Do not create or switch branches. Do not stash.`
      : `Do not commit. Do not push. Do not create or switch branches. Do not stash.`;
  const summary = opts.allowGitWrites
    ? `Final reply, at most ${jobSummaryLineCap()} lines: what changed, tests, commit, blocker.`
    : `Final reply, at most ${jobSummaryLineCap()} lines: what changed, tests, blocker.`;
  if (opts.lean) return `${userPrompt.trim()}\n\n${git}\n${summary}`;
  return `${userPrompt.trim()}\n\n---\nHome Base job rules:\n1) ${git}\n2) ${summary}`;
}

function normalizeCallbackUrl(raw: unknown): string | undefined {
  const u = String(raw || "").trim();
  if (!u) return undefined;
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("callbackUrl must be http(s)");
    }
    return parsed.toString();
  } catch (e) {
    throw new Error(
      e instanceof Error ? e.message : "invalid callbackUrl",
    );
  }
}

function resolveJobCallbackUrl(param?: string | null): string | undefined {
  const fromParam = String(param ?? "").trim();
  if (fromParam) return normalizeCallbackUrl(fromParam);
  const fromDefault = loadDefaultCallbackUrl();
  if (!fromDefault) return undefined;
  return normalizeCallbackUrl(fromDefault);
}

function syncPendingFromJob(job: CursorJob, auth?: string): void {
  if (!job.callbackUrl) return;
  try {
    persistPendingCallback({
      jobId: job.id,
      projectId: job.projectId,
      callbackUrl: job.callbackUrl,
      startedAt: job.startedAt,
      auth,
      jobStatus: job.status,
      finishedAt: job.finishedAt,
      summary: job.summary,
      error: job.error,
      branch: job.branch,
      chatId: job.chatId,
      model: job.model,
      usage: job.usage,
    });
  } catch (e) {
    appendTrace(
      "error",
      `cursor job ${job.id} failed to persist pending callback: ${
        e instanceof Error ? e.message : String(e)
      }`,
      "cursor-job",
    );
  }
}

function scheduleWebhookRetry(jobId: string, attemptJustFinished: number): void {
  clearRetryTimer(jobId);
  if (attemptJustFinished >= WEBHOOK_MAX_ATTEMPTS) return;
  const delay = webhookBackoffMs(attemptJustFinished - 1);
  const timer = setTimeout(() => {
    retryTimers.delete(jobId);
    const job = jobs.get(jobId);
    if (!job?.callbackUrl) return;
    if (job.webhookDelivered) return;
    void deliverWebhook(job);
  }, delay);
  retryTimers.set(jobId, timer);
}

/**
 * POST the job webhook once. Retries with backoff up to WEBHOOK_MAX_ATTEMPTS.
 * Pending + auth are kept until success or final failure — never logged.
 */
async function deliverWebhook(job: CursorJob): Promise<void> {
  const url = job.callbackUrl;
  if (!url) return;
  if (job.webhookDelivered) {
    forgetCallbackAuth(job.id);
    removePendingCallback(job.id);
    return;
  }
  const auth = callbackAuthByJobId.get(job.id);
  const attempt = (job.webhookAttempts || 0) + 1;
  const at = Date.now();
  let ok = false;
  let statusCode: number | undefined;
  let errMsg: string | undefined;

  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "homebase-cursor-job/1",
      "x-homebase-job-id": job.id,
    };
    if (auth) {
      headers.authorization = auth;
    }
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "homebase.cursor_job",
        job: {
          id: job.id,
          projectId: job.projectId,
          chatId: job.chatId,
          status: job.status,
          summary: job.summary,
          commit: job.commit,
          error: job.error,
          branch: job.branch,
          model: job.model,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          ...(recursiveByJob.has(job.id)
            ? { recursive: toPublic(recursiveByJob.get(job.id)!.report) }
            : job.recursive
              ? { recursive: job.recursive }
              : {}),
          ...(job.usage ? { usage: job.usage } : {}),
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    statusCode = res.status;
    if (!res.ok) {
      errMsg = redactCallbackSecrets(`HTTP ${res.status}`, auth);
    } else {
      ok = true;
    }
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    errMsg = redactCallbackSecrets(raw, auth);
  }

  const entry: WebhookAttempt = {
    at,
    attempt,
    ok,
    statusCode,
    error: errMsg,
  };
  const log = [...(job.webhookAttemptLog || []), entry].slice(-WEBHOOK_MAX_ATTEMPTS);
  job.webhookAttempts = attempt;
  job.webhookLastAttemptAt = at;
  job.webhookLastStatusCode = statusCode;
  job.webhookAttemptLog = log;
  if (ok) {
    job.webhookDelivered = true;
    job.webhookError = undefined;
    job.webhookSentAt = at;
  } else {
    job.webhookDelivered = false;
    job.webhookError = errMsg;
  }
  jobs.set(job.id, job);
  persistJobsNow();

  const redactedUrl = redactCallbackUrl(url) || url;
  const logMsg = redactCallbackSecrets(
    `cursor job ${job.id} webhook attempt=${attempt}/${WEBHOOK_MAX_ATTEMPTS} ` +
      `url=${redactedUrl} ` +
      (ok
        ? `ok status=${statusCode ?? 200}`
        : `fail status=${statusCode ?? "n/a"} error=${errMsg || "unknown"}`),
    auth,
  );
  appendTrace(ok ? "info" : "warn", logMsg, "cursor-job");

  updatePendingCallback(job.id, {
    jobStatus: job.status,
    finishedAt: job.finishedAt,
    summary: job.summary,
    error: job.error,
    attempts: attempt,
    lastAttemptAt: at,
    lastStatusCode: statusCode,
    lastError: errMsg,
    webhookDelivered: job.webhookDelivered,
    webhookSentAt: job.webhookSentAt,
    attemptLog: log,
  });

  if (ok || attempt >= WEBHOOK_MAX_ATTEMPTS) {
    clearRetryTimer(job.id);
    forgetCallbackAuth(job.id);
    removePendingCallback(job.id);
    if (!ok) {
      appendTrace(
        "warn",
        `cursor job ${job.id} webhook gave up after ${attempt} attempts`,
        "cursor-job",
      );
    }
    return;
  }

  // Keep auth + pending for retries.
  scheduleWebhookRetry(job.id, attempt);
}

async function awaitChatIdle(
  job: CursorJob,
  waitMs: number,
): Promise<"done" | "timeout" | "error"> {
  const projectId = job.projectId;
  const chatId = job.chatId;
  // Kickoff already succeeded and the chat is idle: the run finished
  // (possibly in the same tick). That is "done", not a missed start.
  if (job.status === "running" && !chatRunning(projectId, chatId)) {
    return "done";
  }
  const startDeadline = Date.now() + KICKOFF_WAIT_MS;
  while (!chatRunning(projectId, chatId) && Date.now() < startDeadline) {
    await Bun.sleep(50);
  }
  if (!chatRunning(projectId, chatId)) return "error";

  const deadline = Date.now() + Math.max(5_000, waitMs);
  while (Date.now() < deadline) {
    if (!chatRunning(projectId, chatId)) return "done";
    await Bun.sleep(IDLE_POLL_MS);
  }
  return chatRunning(projectId, chatId) ? "timeout" : "done";
}

async function finishJob(
  job: CursorJob,
  status: CursorJobStatus,
  error?: string,
  summaryOverride?: string,
): Promise<CursorJob> {
  if (job.finishedAt && isTerminalStatus(job.status)) {
    return publicJob(job);
  }
  job.status = status;
  job.finishedAt = Date.now();
  if (error) {
    const trimmed = trimAgentError(error) || error;
    job.error = redactCallbackSecrets(
      trimmed,
      callbackAuthByJobId.get(job.id),
      process.env.HOMEBASE_CALLBACK_AUTH,
    );
  }
  job.summary =
    summaryOverride ||
    lastAssistantSummary(job.projectId, job.chatId) ||
    job.summary;
  try {
    repairProjectOwnership(job.cwd);
    const qa = ownershipQaAfterGitOp(job.cwd);
    if (!qa.ok) {
      appendTrace(
        "warn",
        `cursor_job ${job.id} ownership QA: ${qa.error}`,
        "ownership",
      );
    }
    job.ownershipQa = {
      ok: qa.ok,
      foreignCount: qa.health.foreignCount,
      samples: qa.health.samples,
      error: qa.error,
    };
  } catch {
    /* best-effort */
  }
  job.commit = gitTip(job.cwd);
  if (job.commit?.hash) {
    job.lastCommitSha = job.commit.hash;
  }
  refreshJobGitShas(job);
  const rsLive = recursiveByJob.get(job.id);
  if (rsLive) job.recursive = toPublic(rsLive.report);
  jobs.set(job.id, job);
  persistJobsNow();
  // First-party wake must not depend on external automations webhook auth
  // (Settings default callback often 401s). Fire before optional callbackUrl.
  try {
    const { deliverInternalJobWake } = await import("./cursor_job_wake");
    await deliverInternalJobWake(job);
    jobs.set(job.id, job);
    persistJobsNow();
  } catch (e) {
    appendTrace(
      "warn",
      `cursor job ${job.id} internal wake threw: ${e instanceof Error ? e.message : String(e)}`,
      "cursor-job",
    );
  }
  if (job.callbackUrl) {
    syncPendingFromJob(job, callbackAuthByJobId.get(job.id));
  }
  // A Factory Floor step: move the Floor on. Detached so it never delays the job.
  detach(async () => {
    try {
      const { onFactoryJobFinished } = await import("./factory/driver");
      await onFactoryJobFinished(job.id, job.projectId);
    } catch (e) {
      appendTrace("warn", `factory follow-up for job ${job.id}: ${e instanceof Error ? e.message : String(e)}`, "cursor-job");
    }
  });
  await deliverWebhook(job);
  return publicJob(job);
}

export function isTimeoutRunError(message: string): boolean {
  const msg = trimAgentError(message);
  return msg.includes("produced no tokens") || msg.startsWith("Timed out");
}

/** After the chat goes idle: fail on run error or empty assistant output. */
export function evaluateIdleJobOutcome(opts: {
  summary: string;
  lastError?: string;
}): { status: "done" | "error" | "timeout"; error?: string } {
  const err = trimAgentError(opts.lastError || "");
  if (err && isTimeoutRunError(err)) {
    return { status: "timeout", error: err };
  }
  if (err) return { status: "error", error: err };
  if (!String(opts.summary || "").trim()) {
    return {
      status: "error",
      error:
        "Cursor job finished with no assistant output (model may be invalid, or the agent exited without a reply)",
    };
  }
  return { status: "done" };
}

function floorIdForProject(projectId: string): string {
  const { projectFloorId } = require("./factory/bots") as typeof import("./factory/bots");
  return projectFloorId(projectId);
}

function noteCodeQuality(job: CursorJob, text: string, id = `cq-${job.id}`): void {
  const ws = deps.workspace(job.projectId);
  const tab = ws.tabs.find((t) => t.id === job.chatId);
  if (!tab) return;
  if (tab.messages.some((m) => m.id === id)) return;
  tab.messages.push({
    id,
    role: "system",
    note: "info",
    text,
    at: Date.now(),
  });
  tab.updatedAt = Date.now();
  if (deps.workspace === getWorkspace) saveWorkspace(job.projectId);
}

function flagTokenCap(job: CursorJob, floorId: string): void {
  if (!floorId) return;
  const { getFloor } = require("./factory/floors") as typeof import("./factory/floors");
  const { exceededTokenCap } = require("./factory/settings") as typeof import("./factory/settings");
  if (exceededTokenCap(getFloor(floorId)?.settings, job.usage?.totalTokens) !== null) {
    job.overTokenCap = true;
  }
}

export async function finishIdleJob(job: CursorJob): Promise<CursorJob> {
  const summary = lastAssistantSummary(job.projectId, job.chatId);
  const lastError = deps.lastRunError(job.projectId, job.chatId);
  const outcome = evaluateIdleJobOutcome({ summary, lastError });
  const floorId = floorIdForProject(job.projectId);
  flagTokenCap(job, floorId);
  const drift = gitDrift(job);
  if (drift) noteCodeQuality(job, drift, `git-${job.id}`);
  const withDrift = (message?: string) => [message, drift].filter(Boolean).join(" ");
  if (outcome.status === "timeout") return finishJob(job, "timeout", withDrift(outcome.error));
  if (outcome.status === "error") return finishJob(job, "error", withDrift(outcome.error));
  if (floorId) {
    const { getFloor } = require("./factory/floors") as typeof import("./factory/floors");
    const enabled =
      (getFloor(floorId)?.settings as { codeQualityEnabled?: boolean } | undefined)
        ?.codeQualityEnabled !== false;
    if (enabled) {
      const { checkFactoryCodeQuality, formatCodeQualityNote } = await import(
        "./factory/code_quality"
      );
      const report = await checkFactoryCodeQuality({
        cwd: job.cwd,
        startingSha: job.startingSha || "",
      });
      job.codeQuality = report;
      noteCodeQuality(job, formatCodeQualityNote(report));
      if (!report.ok || drift) return finishJob(job, "needs_you", drift || undefined);
    }
  }
  if (drift) return finishJob(job, "needs_you", drift);
  return finishJob(job, "done");
}

/**
 * Watch until the agent chat goes idle (no deadline). Used after the waitMs
 * window ends while the process is still alive, and for fire-and-forget jobs.
 * Marks timeout only via finishJob("timeout") when the process was killed.
 */
async function watchUntilIdle(job: CursorJob): Promise<CursorJob> {
  while (true) {
    const current = jobs.get(job.id);
    if (!current) return publicJob(job);
    if (isTerminalStatus(current.status)) return publicJob(current);
    if (!chatRunning(current.projectId, current.chatId)) {
      return finishIdleJob(current);
    }
    await Bun.sleep(IDLE_POLL_MS);
  }
}

async function watchUntilSettled(job: CursorJob, maxMs: number): Promise<CursorJob> {
  const outcome = await awaitChatIdle(job, maxMs);
  if (outcome === "timeout") {
    // Wait window ended but the agent process is still alive — keep status
    // "running", preserve startedAt/elapsed, continue watching, and fire the
    // callback only on the real exit (summary/commit). Do not mark "timeout"
    // unless the process is actually killed.
    detach(() => {
      void watchUntilIdle(job);
    });
    return publicJob(job);
  }
  if (outcome === "error") {
    return finishJob(
      job,
      "error",
      "MCP job did not start a Cursor chat run — the prompt never triggered a reply",
    );
  }
  return finishIdleJob(job);
}

/**
 * Mark a running job done only after kickoff succeeded and the chat has
 * since gone idle. Never treat "not running yet" (still queued) as finished.
 * Empty assistant output / last run error → error (HB-R3-01).
 */
function maybeFinishIfIdle(job: CursorJob): void {
  if (job.status !== "running") return;
  if (holdActiveForTests.has(job.id)) return;
  // Recursive jobs are driven by the engine; the chat idles between rounds.
  if (recursiveByJob.has(job.id)) return;
  if (chatRunning(job.projectId, job.chatId)) return;
  void finishIdleJob(job);
}

/** True if a handoff job is still queued/running for this project. */
export function projectHasActiveCursorJob(projectId: string): CursorJob | null {
  const pid = String(projectId || "").trim();
  for (const j of jobs.values()) {
    if (j.projectId !== pid) continue;
    if (j.status === "queued" || j.status === "running") {
      maybeFinishIfIdle(j);
      if (j.status === "queued" || j.status === "running") {
        refreshJobGitShas(j);
        return publicJob(j);
      }
    }
  }
  return null;
}

async function waitForKickoff(
  job: CursorJob,
  start: { started: boolean; error: unknown; settled: boolean },
): Promise<CursorJob | null> {
  const deadline = Date.now() + KICKOFF_WAIT_MS;
  while (Date.now() < deadline) {
    if (chatRunning(job.projectId, job.chatId) || start.started) {
      return null;
    }
    if (start.error) {
      const msg = start.error instanceof Error ? start.error.message : String(start.error);
      return finishJob(job, isTimeoutRunError(msg) ? "timeout" : "error", msg);
    }
    if (start.settled) {
      return finishJob(
        job,
        "error",
        "MCP job did not start a Cursor chat run — the prompt never triggered a reply",
      );
    }
    await Bun.sleep(20);
  }
  return finishJob(
    job,
    "timeout",
    "Timed out waiting for the Cursor chat run to start",
  );
}

/** Start a Cursor agent job for a registered project. Optionally wait / webhook. */
export async function startCursorJob(opts: {
  projectId: string;
  prompt: string;
  model?: string;
  modelParams?: Array<{ id: string; value: string }>;
  mode?: string;
  cwd?: string;
  title?: string;
  waitMs?: number;
  branch?: string;
  callbackUrl?: string;
  /**
   * Exact Authorization header value for the job webhook (e.g. "Bearer abc").
   * Overrides the Settings vault default. Kept in memory and in the
   * encrypted pending-callback file — never on job JSON or in plaintext logs.
   */
  callbackAuth?: string;
  source?: string;
  /** MCP token label / bot name for chat bubble meta. */
  sourceLabel?: string;
  /**
   * Recursive mode params (mode:"recursive" only). Plain data copied
   * field-by-field in resolveRecursiveOptions; there is no stub/test field.
   */
  recursive?: RecursiveMcpParams;
  /**
   * Base chat mode the worker should use (agent|ask|plan|debug). Recursive is an
   * overlay — not a replacement for these modes. Defaults to agent.
   */
  workerMode?: string;
  /**
   * Web chat only: run Recursive mode on this EXISTING chat tab (the worker is
   * a plain run of `prompt` in that chat under workerMode). Only meaningful with
   * mode "recursive"; other modes ignore it.
   */
  chatId?: string;
  /**
   * 1.26.2 — optional bot id to wake when the job finishes (Home Base first-party
   * wake). When omitted, finish still wakes findBotByProjectId(projectId) if any.
   */
  wakeBotId?: string;
  /**
   * Default false. When true, the prompt may commit, push, create or switch
   * branches, and stash. The push target is the branch already checked out,
   * or `branch` when the request named one. Never a hardcoded branch.
   */
  allowGitWrites?: boolean;
}): Promise<CursorJob> {
  const projectId = String(opts.projectId || "").trim();
  const prompt = String(opts.prompt || "").trim();
  const { isFloorManagerTarget, isFloorManagerWorkspacePath } = await import("./bots");
  if (isFloorManagerTarget(projectId) || (opts.cwd && isFloorManagerWorkspacePath(String(opts.cwd)))) {
    throw new Error("open it from its Floor");
  }
  if (!projectId) throw new Error("projectId required");
  if (!prompt) throw new Error("prompt required");
  if (!deps.configured()) {
    throw new Error(
      "Cursor API key not set on Home Base — human must add it in Settings",
    );
  }
  const project = deps.getProject(projectId);
  if (!project) throw new Error(`project not found: ${projectId}`);

  const active = projectHasActiveCursorJob(projectId);
  if (active) {
    throw new Error(
      `Project already has an active Home Base job (${active.id}, status=${active.status}). ` +
        `One job at a time — wait for it to finish (or status it) before starting another, ` +
        `and do not push to the same branch from the Grok host while it runs.`,
    );
  }

  const cwd = String(opts.cwd || project.path || "").trim() || project.path;
  const model = String(opts.model || defaultModel()).trim() || defaultModel();
  const floorBot = Boolean(floorIdForProject(projectId));
  const modeGiven = opts.mode == null ? "" : String(opts.mode).trim();
  let mode = modeGiven || "agent";
  if (floorBot) {
    mode = "agent";
  } else if (!modeGiven) {
    const preset = (recursiveSettingsOverride || loadRecursiveSettings)();
    if (resolveRecursiveEnabled({ defaultForNewChats: preset.defaultForNewChats })) mode = "recursive";
  }
  const rawBranch = String(opts.branch || "").trim();
  const branchExplicit = explicitJobBranch(rawBranch);
  if (opts.allowGitWrites === true && !branchExplicit) {
    throw new Error(
      "allowGitWrites requires an explicit branch other than development, development_grok, main, or master",
    );
  }
  const branch =
    opts.allowGitWrites === true
      ? branchExplicit
      : rawBranch || currentBranchName(cwd) || "";
  const startingSha = readStartingSha(cwd);
  const callbackUrl = resolveJobCallbackUrl(opts.callbackUrl);
  const callbackAuth = resolveCallbackAuth(opts.callbackAuth);
  const title =
    String(opts.title || "").trim() ||
    `MCP · ${prompt.slice(0, 28)}${prompt.length > 28 ? "…" : ""}`;

  await deps.validateModel(model);

  hydrateJobsFromDisk();

  const workerModeRaw = String(opts.workerMode || "").toLowerCase();
  const workerMode =
    workerModeRaw === "ask" || workerModeRaw === "plan" || workerModeRaw === "debug" || workerModeRaw === "agent"
      ? workerModeRaw
      : "agent";

  let recursiveOptions: RecursiveOptions | null = null;
  if (mode === "recursive") {
    const settings = (recursiveSettingsOverride || loadRecursiveSettings)();
    recursiveOptions = resolveRecursiveOptions({
      settings,
      mcp: opts.recursive || {},
      projectId,
    });
    for (const m of [recursiveOptions.checklistModel, recursiveOptions.reviewerModel]) {
      if (m && m !== "auto") await deps.validateModel(m);
    }
  } else if (opts.recursive && Object.keys(opts.recursive).length) {
    // Recursive-only params with another mode: ignore (non-recursive jobs behave as before).
  }

  const reuseChatId = mode === "recursive" ? String(opts.chatId || "").trim() : "";
  if (reuseChatId) {
    const existing = deps.workspace(projectId).tabs.find((t) => t.id === reuseChatId);
    if (!existing) throw new Error(`chat not found: ${reuseChatId}`);
    if (chatRunning(projectId, reuseChatId)) {
      throw new Error("This chat is already running — wait or press Stop, then retry.");
    }
  }
  const tab = reuseChatId ? { id: reuseChatId } : deps.createChat(projectId, { title, cwd, origin: "work" });

  // Plan mode + Recursive: seed the checklist with steps from the open plan in this chat.
  if (recursiveOptions && reuseChatId && workerMode === "plan") {
    try {
      const { extractPlanChecklistItems } = await import("./recursive/checklist");
      const wsTab = deps.workspace(projectId).tabs.find((t) => t.id === reuseChatId);
      const planMsg = [...(wsTab?.messages || [])]
        .reverse()
        .find((m) => m.role === "plan" && m.planState !== "cancelled" && String(m.text || "").trim());
      if (planMsg?.text) {
        const seeds = extractPlanChecklistItems(String(planMsg.text));
        if (seeds.length) {
          recursiveOptions = {
            ...recursiveOptions,
            profileChecks: [...seeds, ...(recursiveOptions.profileChecks || [])].slice(0, 20),
          };
        }
      }
    } catch {
      /* plan seeding is best-effort */
    }
  }

  const modelParams = Array.isArray(opts.modelParams)
    ? opts.modelParams
        .map((p) => ({
          id: String(p?.id || "").trim(),
          value: String(p?.value ?? "").trim(),
        }))
        .filter((p) => p.id && p.value)
        .slice(0, 16)
    : undefined;
  const wakeBotId = String(opts.wakeBotId || "").trim().slice(0, 64) || undefined;
  let gitStart: NonNullable<CursorJob["gitStart"]> | undefined;
  let gitStartError: string | undefined;
  // Only require a snapshot when the cwd already has a .git (corrupt/broken
  // repos fail closed). Plain non-git folders stay unchecked at start.
  if (cwdHasGitDir(cwd)) {
    try {
      gitStart = gitStartSnapshot(cwd);
    } catch (e) {
      gitStartError = formatGitFailure(e);
    }
  }
  const job: CursorJob = {
    id: randomBytes(6).toString("hex"),
    projectId,
    chatId: tab.id,
    status: "queued",
    prompt,
    model,
    ...(modelParams?.length ? { modelParams } : {}),
    mode,
    cwd,
    branch,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    source: opts.source || "mcp",
    callbackUrl,
    ...(wakeBotId ? { wakeBotId } : {}),
    ...(startingSha ? { startingSha, lastCommitSha: startingSha } : {}),
    ...(gitStart ? { gitStart } : {}),
    ...(opts.allowGitWrites === true ? { allowGitWrites: true } : {}),
    ...(branchExplicit ? { namedBranch: branchExplicit } : {}),
  };
  job.rootId = job.id;
  job.parentId = job.id;
  jobs.set(job.id, job);
  if (callbackUrl) {
    job.callbackAuthExpected = Boolean(callbackAuth);
    if (callbackAuth) callbackAuthByJobId.set(job.id, callbackAuth);
    syncPendingFromJob(job, callbackAuth);
  }
  persistJobsNow();
  trimJobs();

  appendTrace(
    "info",
    `cursor job ${job.id} start project=${projectId} branch=${branch} chat=${tab.id}`,
    "cursor-job",
  );

  if (gitStartError) {
    noteCodeQuality(job, gitStartError, `git-${job.id}`);
    return await finishJob(job, "needs_you", gitStartError);
  }

  const start = { started: false, error: null as unknown, settled: false };
  const source =
    opts.source === "web" ||
    opts.source === "system" ||
    opts.source === "dan"
      ? opts.source
      : "mcp";
  const sourceLabel = String(opts.sourceLabel || "")
    .trim()
    .slice(0, 64);

  if (recursiveOptions) {
    return launchRecursiveJob({
      job,
      options: recursiveOptions,
      source,
      sourceLabel,
      waitMs: Math.min(45 * 60_000, Math.max(0, Number(opts.waitMs) || 0)),
      plainWorker: Boolean(reuseChatId),
      workerMode,
    });
  }

  detach(() => {
    void deps
      .runner(projectId, {
        chatId: tab.id,
        prompt: handoffPrompt(prompt, {
          allowGitWrites: opts.allowGitWrites === true,
          branch: branchExplicit || undefined,
          lean: floorBot,
        }),
        model,
        ...(job.modelParams?.length ? { modelParams: job.modelParams } : {}),
        mode,
        cwd,
        queueIfBusy: true,
        source,
        sourceLabel: sourceLabel || undefined,
        jobId: job.id,
        onStarted: () => {
          start.started = true;
        },
      })
      .then(
        () => {
          start.settled = true;
        },
        (e) => {
          start.error = e;
          start.settled = true;
          if (job.status === "queued" || job.status === "running") {
            const msg = e instanceof Error ? e.message : String(e);
            void finishJob(job, isTimeoutRunError(msg) ? "timeout" : "error", msg);
          }
        },
      );
  });

  const failed = await waitForKickoff(job, start);
  if (failed) return failed;

  job.status = "running";
  noteJobActivity(job);
  jobs.set(job.id, job);
  persistJobsNow();
  if (job.callbackUrl) {
    syncPendingFromJob(job, callbackAuthByJobId.get(job.id));
  }

  const waitMs = Math.min(
    45 * 60_000,
    Math.max(0, Number(opts.waitMs) || 0),
  );

  if (waitMs <= 0) {
    // Fire-and-forget: watch until the agent exits. The run itself stops a
    // silent job (job inactivity timer); the watcher has no separate deadline.
    // Detached so /mcp close cannot cancel it. Callback fires on real exit.
    detach(() => {
      void watchUntilIdle(job);
    });
    return publicJob(job);
  }

  return watchUntilSettled(job, waitMs);
}

export type CursorJobFollowupResult =
  | { ok: true; job: CursorJob; queued: true }
  | { ok: false; error: string; code: string };

/**
 * Queue an extra instruction for a queued/running job. Same job id and lineage.
 * Delivered on the next agent turn (`queueIfBusy` + `interject: false`).
 * Refuses finished/cancelled jobs and a projectId that does not own the job.
 */
export async function followupCursorJob(opts: {
  jobId: string;
  instruction: string;
  projectId?: string;
  actor?: string;
}): Promise<CursorJobFollowupResult> {
  hydrateJobsFromDisk();
  const jobId = String(opts.jobId || "").trim();
  const instruction = String(opts.instruction || "").trim();
  const projectId = String(opts.projectId || "").trim();
  if (!isCursorJobId(jobId)) {
    return { ok: false, error: "invalid jobId", code: "invalid_job_id" };
  }
  if (!instruction) {
    return { ok: false, error: "instruction required", code: "instruction_required" };
  }
  const job = jobs.get(jobId);
  if (!job) return { ok: false, error: "job not found", code: "job_not_found" };
  if (projectId && job.projectId !== projectId) {
    return { ok: false, error: "caller is not authorized for that project", code: "project_unauthorized" };
  }
  if (!loadProjects().get(job.projectId)) {
    return { ok: false, error: "project not found", code: "project_not_found" };
  }
  if (job.status !== "queued" && job.status !== "running") {
    return {
      ok: false,
      error: `job ${jobId} is ${job.status} — follow-up refused`,
      code: "job_not_running",
    };
  }

  const entry: CursorJobFollowup = {
    at: Date.now(),
    instruction: instruction.slice(0, 8_000),
    ...(opts.actor ? { actor: String(opts.actor).slice(0, 128) } : {}),
  };
  job.followups = [...(job.followups || []), entry].slice(-40);
  noteJobActivity(job);
  jobs.set(job.id, job);
  persistJobsNow();
  appendTrace(
    "info",
    `cursor job ${job.id} follow-up queued (${entry.instruction.slice(0, 80)})`,
    "cursor-job",
  );

  detach(() => {
    void deps
      .runner(job.projectId, {
        chatId: job.chatId,
        prompt: `Follow-up instruction for this running job (same job id ${job.id}):\n${entry.instruction}`,
        model: job.model,
        ...(job.modelParams?.length ? { modelParams: job.modelParams } : {}),
        mode: job.mode === "recursive" ? "agent" : job.mode || "agent",
        cwd: job.cwd,
        queueIfBusy: true,
        interject: false,
        source: "mcp",
        sourceLabel: entry.actor,
        jobId: job.id,
      })
      .catch((e) => {
        appendTrace(
          "warn",
          `cursor job ${job.id} follow-up delivery failed: ${e instanceof Error ? e.message : String(e)}`,
          "cursor-job",
        );
      });
  });

  return { ok: true, job: publicJob(job), queued: true };
}

/**
 * Cancel a queued/running cursor job: abort the agent chat run, mark
 * status cancelled, fire webhook if set, and release the per-project lock.
 */
export async function cancelCursorJob(opts: {
  projectId: string;
  jobId: string;
}): Promise<CursorJob> {
  const projectId = String(opts.projectId || "").trim();
  const jobId = String(opts.jobId || "").trim();
  if (!projectId) throw new Error("projectId required");
  if (!jobId) throw new Error("jobId required");
  const job = jobs.get(jobId);
  if (!job) throw new Error(`job not found: ${jobId}`);
  if (job.projectId !== projectId) {
    throw new Error(`job ${jobId} does not belong to project ${projectId}`);
  }
  if (isTerminalStatus(job.status)) {
    return publicJob(job);
  }
  if (recursiveByJob.has(job.id)) {
    // Stop the worker chat first so the engine sees the cancel promptly.
    if (job.chatId) {
      try {
        await cancelRun(projectId, job.chatId, true);
      } catch {
        /* best-effort */
      }
    }
    await cancelRecursiveEngine(job);
    if (TERMINAL_STATUSES.has(job.status)) return publicJob(job);
    const rs = recursiveByJob.get(job.id);
    return finishJob(
      job,
      "cancelled",
      "Cancelled by operator",
      rs ? recursiveSummary(rs.report) : undefined,
    );
  }
  if (job.chatId) {
    try {
      await cancelRun(projectId, job.chatId, true);
    } catch (e) {
      appendTrace(
        "warn",
        `cursor job ${job.id} cancelRun: ${
          e instanceof Error ? e.message : String(e)
        }`,
        "cursor-job",
      );
    }
  }
  return finishJob(job, "cancelled", "Cancelled by operator");
}

/**
 * Resume an interrupted job after a Home Base restart.
 *
 * Choice: explicit MCP/API resume, not automatic restart-on-boot. Auto-resume
 * is risky: the Cursor process is gone, a re-run can duplicate commits or
 * pushes, and recursive state may be partial. Startup still marks running
 * jobs `interrupted`; the caller decides whether to resume.
 *
 * Resume reuses the same job id (rootId stays the original id, parentId is
 * the same id) so lineage and status handles do not fork. A second copy is
 * refused while this job or another job on the project is queued/running.
 */
export async function resumeCursorJob(opts: {
  jobId: string;
  waitMs?: number;
}): Promise<CursorJob> {
  const jobId = String(opts.jobId || "").trim();
  if (!jobId) throw new Error("jobId required");
  hydrateJobsFromDisk();
  const job = jobs.get(jobId);
  if (!job) throw new Error(`job not found: ${jobId}`);
  if (job.status === "queued" || job.status === "running") {
    throw new Error(`job ${jobId} is already ${job.status} — refusing a second copy`);
  }
  if (job.status !== "interrupted") {
    throw new Error(`job ${jobId} is ${job.status}; only interrupted jobs can be resumed`);
  }
  const active = projectHasActiveCursorJob(job.projectId);
  if (active) {
    throw new Error(
      `Project already has an active Home Base job (${active.id}, status=${active.status}). ` +
        `One job at a time — wait for it to finish before resuming.`,
    );
  }
  if (!deps.configured()) {
    throw new Error(
      "Cursor API key not set on Home Base — human must add it in Settings",
    );
  }
  const project = deps.getProject(job.projectId);
  if (!project) throw new Error(`project not found: ${job.projectId}`);

  job.rootId = job.rootId || job.id;
  job.parentId = job.parentId || job.id;
  job.resumeCount = (job.resumeCount || 0) + 1;
  job.status = "queued";
  job.finishedAt = undefined;
  job.error = undefined;
  job.summary = undefined;
  job.webhookDelivered = undefined;
  job.webhookError = undefined;
  job.startedAt = Date.now();

  const cwd = String(job.cwd || project.path || "").trim() || project.path;
  const title = `Resume · ${job.prompt.slice(0, 28)}${job.prompt.length > 28 ? "…" : ""}`;
  const tab = deps.createChat(job.projectId, { title, cwd, origin: "work" });
  job.chatId = tab.id;
  jobs.set(job.id, job);
  persistJobsNow();

  const source =
    job.source === "web" || job.source === "system" || job.source === "dan"
      ? job.source
      : "mcp";
  const mode = job.mode || "agent";
  const branchExplicit = explicitJobBranch(job.namedBranch || "");

  if (mode === "recursive") {
    const settings = (recursiveSettingsOverride || loadRecursiveSettings)();
    const recursiveOptions = resolveRecursiveOptions({
      settings,
      mcp: {},
      projectId: job.projectId,
    });
    return launchRecursiveJob({
      job,
      options: recursiveOptions,
      source,
      sourceLabel: "",
      waitMs: Math.min(45 * 60_000, Math.max(0, Number(opts.waitMs) || 0)),
      workerMode: "agent",
    });
  }

  const start = { started: false, error: null as unknown, settled: false };
  detach(() => {
    void deps
      .runner(job.projectId, {
        chatId: tab.id,
        prompt: handoffPrompt(job.prompt, {
          allowGitWrites: job.allowGitWrites === true,
          branch: branchExplicit || undefined,
        }),
        model: job.model,
        ...(job.modelParams?.length ? { modelParams: job.modelParams } : {}),
        mode,
        cwd,
        queueIfBusy: true,
        source,
        jobId: job.id,
        onStarted: () => {
          start.started = true;
        },
      })
      .then(
        () => {
          start.settled = true;
        },
        (e) => {
          start.error = e;
          start.settled = true;
          if (job.status === "queued" || job.status === "running") {
            const msg = e instanceof Error ? e.message : String(e);
            void finishJob(job, isTimeoutRunError(msg) ? "timeout" : "error", msg);
          }
        },
      );
  });

  const failed = await waitForKickoff(job, start);
  if (failed) return failed;

  job.status = "running";
  noteJobActivity(job);
  jobs.set(job.id, job);
  persistJobsNow();
  if (job.callbackUrl) {
    syncPendingFromJob(job, callbackAuthByJobId.get(job.id));
  }

  const waitMs = Math.min(45 * 60_000, Math.max(0, Number(opts.waitMs) || 0));
  if (waitMs <= 0) {
    detach(() => {
      void watchUntilIdle(job);
    });
    return publicJob(job);
  }
  return watchUntilSettled(job, waitMs);
}

/** Cancel active job for a chat (used when the UI stops a job chat). */
export async function cancelCursorJobByChat(
  projectId: string,
  chatId: string,
): Promise<CursorJob | null> {
  const pid = String(projectId || "").trim();
  const cid = String(chatId || "").trim();
  if (!pid || !cid) return null;
  for (const j of jobs.values()) {
    if (j.projectId !== pid || j.chatId !== cid) continue;
    if (j.status !== "queued" && j.status !== "running") continue;
    return cancelCursorJob({ projectId: pid, jobId: j.id });
  }
  return null;
}

/**
 * Store one run's CLI usage on the job. Called by the Cursor runner after
 * `run.wait()` with the parsed `usage` / `model` fields. Unknown job → null.
 */
export function recordCursorJobUsage(jobId: string, usage: CursorJobUsage): CursorJobUsage | null {
  hydrateJobsFromDisk();
  const job = jobs.get(String(jobId || "").trim());
  if (!job) return null;
  const merged = mergeCursorJobUsage(job.usage, usage);
  if (
    merged.inputTokens == null &&
    merged.outputTokens == null &&
    merged.totalTokens == null &&
    merged.model == null &&
    merged.source === "unknown"
  ) {
    return null;
  }
  job.usage = merged;
  jobs.set(job.id, job);
  persistJobsNow();
  return job.usage;
}

/** Jobs for one project, newest first. Used by the Floor spend view. */
export function listProjectCursorJobs(projectId: string): CursorJob[] {
  hydrateJobsFromDisk();
  const pid = String(projectId || "").trim();
  return [...jobs.values()]
    .filter((j) => j.projectId === pid)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((j) => publicJob(j));
}

/**
 * Accept slop finding ids. A secret id is refused. The last open slop id
 * sets the job to done. This does not start a Cursor job.
 */
export function acceptCodeQualityFindings(
  projectId: string,
  jobId: string,
  ids: string[],
): { ok: true; job: CursorJob } | { ok: false; error: string; httpStatus: number } {
  hydrateJobsFromDisk();
  const job = jobs.get(String(jobId || "").trim());
  if (!job || job.projectId !== projectId) {
    return { ok: false, error: "job not found", httpStatus: 404 };
  }
  const report = job.codeQuality;
  if (!report) return { ok: false, error: "no code quality report", httpStatus: 400 };
  const wanted = [...new Set(ids.map((id) => String(id || "").trim()).filter(Boolean))];
  if (!wanted.length) return { ok: false, error: "ids required", httpStatus: 400 };
  const secretIds = new Set(report.secrets.map((f) => f.id));
  if (wanted.some((id) => secretIds.has(id))) {
    return { ok: false, error: "secret findings cannot be accepted", httpStatus: 400 };
  }
  const slopIds = new Set(report.slop.map((f) => f.id));
  if (wanted.some((id) => !slopIds.has(id))) {
    return { ok: false, error: "unknown code quality finding", httpStatus: 400 };
  }
  report.slop = report.slop.filter((f) => !wanted.includes(f.id));
  if (report.secrets.length === 0 && report.slop.length === 0 && report.reason === "slop") {
    report.ok = true;
    report.reason = "pass";
    job.status = "done";
    job.finishedAt = job.finishedAt || Date.now();
  }
  job.codeQuality = report;
  jobs.set(job.id, job);
  persistJobsNow();
  return { ok: true, job: publicJob(job) };
}

export function getCursorJob(
  id: string,
  opts: { detail?: boolean } = {},
): CursorJob | null {
  hydrateJobsFromDisk();
  const job = jobs.get(String(id || "").trim());
  if (!job) return null;
  maybeFinishIfIdle(job);
  refreshJobGitShas(job);
  const pub = publicJob(job);
  const rs = recursiveByJob.get(job.id);
  if (opts.detail && rs) pub.recursive = toPublic(rs.report, { detail: true, actions: recursiveActionsFor(job, rs), offers: offersFor(job) });
  return applyCursorJobListFlags(pub, [...jobs.values()]);
}

/**
 * Block up to waitMs until the job is terminal or its status changes.
 * waitMs is capped at JOB_STATUS_WAIT_MAX_MS. waitMs <= 0 returns immediately.
 */
export async function waitCursorJob(
  id: string,
  opts: { detail?: boolean; waitMs?: number } = {},
): Promise<CursorJob | null> {
  const waitMs = Math.min(
    JOB_STATUS_WAIT_MAX_MS,
    Math.max(0, Math.floor(Number(opts.waitMs) || 0)),
  );
  const first = getCursorJob(id, { detail: opts.detail });
  if (!first || waitMs <= 0) return first;
  if (isTerminalStatus(first.status)) return first;
  const startStatus = first.status;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await Bun.sleep(IDLE_POLL_MS);
    const cur = getCursorJob(id, { detail: opts.detail });
    if (!cur) return null;
    if (isTerminalStatus(cur.status) || cur.status !== startStatus) return cur;
  }
  return getCursorJob(id, { detail: opts.detail });
}

export function listCursorJobs(limit = 20): CursorJob[] {
  hydrateJobsFromDisk();
  const slice = [...jobs.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, Math.min(50, Math.max(1, limit)));
  for (const j of slice) maybeFinishIfIdle(j);
  const pubs = slice.map((j) => publicJob(j));
  return pubs.map((j) => applyCursorJobListFlags(j, pubs));
}

export function isActiveCursorJobStatus(status: string | undefined): boolean {
  return status === "queued" || status === "running";
}

export type CursorJobListFlagCtx = {
  deployedCommit?: string | null;
  isAncestor?: (jobCommit: string, deployedCommit: string, cwd: string) => boolean;
};

let listFlagCtxOverride: CursorJobListFlagCtx | null = null;

/** Test-only: stub the deployed-build ancestor check. */
export function _setCursorJobListFlagCtxForTests(ctx: CursorJobListFlagCtx | null): void {
  listFlagCtxOverride = ctx;
}

const SHA_RE = /^[0-9a-f]{7,40}$/i;

function jobCommitHash(job: Pick<CursorJob, "commit">): string {
  const c = job.commit;
  const hash = String(c?.hash || c?.short || "").trim();
  return SHA_RE.test(hash) ? hash : "";
}

export const CURSOR_JOB_MAX_ITEM_VERIFICATIONS = 50;

export function scrubChecklistEvidence(text: string): string {
  return scrubSecretShapes(String(text || "")).trim().slice(0, 4000);
}

export function parseDismissHistory(raw: unknown): CursorJobDismissEvent[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: CursorJobDismissEvent[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const action = String(o.action || "").trim();
    const by = String(o.by || "").trim().slice(0, 128);
    const at = Number(o.at);
    if (action !== "dismiss" && action !== "undismiss") continue;
    if (!by || !Number.isFinite(at) || at <= 0) continue;
    out.push({ at, by, action });
  }
  return out.length ? out : undefined;
}

export function parseItemVerifications(raw: unknown): ChecklistItemVerification[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChecklistItemVerification[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const o = row as Record<string, unknown>;
    const itemId = String(o.itemId || "").trim().slice(0, 128);
    const verdict = String(o.verdict || "").trim();
    const evidence = scrubChecklistEvidence(String(o.evidence || ""));
    const verifiedBy = String(o.verifiedBy || "").trim().slice(0, 128);
    const verifiedAt = Number(o.verifiedAt);
    if (!itemId || (verdict !== "done" && verdict !== "n/a" && verdict !== "open")) continue;
    if (!evidence || !verifiedBy || !Number.isFinite(verifiedAt) || verifiedAt <= 0) continue;
    out.push({ itemId, verdict, verifiedAt, verifiedBy, evidence });
  }
  return out.length ? out : undefined;
}

export function latestItemVerification(
  list: ChecklistItemVerification[] | undefined,
  itemId: string,
): ChecklistItemVerification | undefined {
  if (!list?.length) return undefined;
  const id = String(itemId || "").trim();
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.itemId === id) return list[i];
  }
  return undefined;
}

/** Pass, or a later human verification of done / n/a, counts as resolved. */
export function checklistItemIsResolved(
  item: { id?: string; verdict?: string },
  verifications?: ChecklistItemVerification[],
): boolean {
  if (String(item.verdict || "").toLowerCase() === "pass") return true;
  const v = latestItemVerification(verifications, String(item.id || ""));
  return v?.verdict === "done" || v?.verdict === "n/a";
}

/** Unchecked checklist items: not a reviewer pass and not verified done/n/a. */
export function cursorJobOpenItemCount(
  job: Pick<CursorJob, "recursive" | "itemVerifications">,
): number {
  const rec = job.recursive;
  if (!rec) return 0;
  if (Array.isArray(rec.items) && rec.items.length) {
    return rec.items.filter((it) => !checklistItemIsResolved(it, job.itemVerifications)).length;
  }
  return Array.isArray(rec.openItems) ? rec.openItems.length : 0;
}

const FAILED_CURSOR_JOB_STATUSES = new Set(["error", "timeout", "interrupted"]);

export function isFailedCursorJobStatus(status: string | undefined): boolean {
  return FAILED_CURSOR_JOB_STATUSES.has(String(status || ""));
}

/**
 * Display label for Work > Apps. Never mutates job.status.
 * Cancelled → "abandoned". Resolved + all items checked → "done" only for a
 * successful verified run (`done` or `needs_you`). A failed status is never
 * labeled "done", even when its commit has landed: "error (commit landed)".
 * Resolved + unchecked items → "superseded (N open items)".
 */
export function formatCursorJobListLabel(opts: {
  status: string;
  dismissed?: boolean;
  resolved?: boolean;
  openItemCount?: number;
}): string {
  if (opts.status === "queued" || opts.status === "running") return opts.status;
  if (opts.status === "cancelled") return "abandoned";
  if (opts.dismissed) return "dismissed";
  if (opts.resolved) {
    const n = Math.max(0, opts.openItemCount ?? 0);
    if (n > 0) return `superseded (${n} open item${n === 1 ? "" : "s"})`;
    if (opts.status === "done" || opts.status === "needs_you") return "done";
    if (isFailedCursorJobStatus(opts.status)) return `${opts.status} (commit landed)`;
    return opts.status;
  }
  if (opts.status === "needs_you") return "needs you";
  return opts.status;
}

export function gitCommitIsAncestor(
  jobCommit: string,
  deployedCommit: string,
  cwd: string,
): boolean {
  if (!cwd || !existsSync(cwd)) return false;
  if (!SHA_RE.test(jobCommit) || !SHA_RE.test(deployedCommit)) return false;
  try {
    const r = runOperatorCmd("git", ["merge-base", "--is-ancestor", jobCommit, deployedCommit], {
      cwd,
      timeoutMs: 8_000,
    });
    return r.code === 0;
  } catch {
    return false;
  }
}

function deployedBuildCommit(): string | null {
  if (listFlagCtxOverride && "deployedCommit" in listFlagCtxOverride) {
    return listFlagCtxOverride.deployedCommit ?? null;
  }
  try {
    return readBuildInfo().commit;
  } catch {
    return null;
  }
}

function commitLandedOnDeployed(
  job: Pick<CursorJob, "commit" | "cwd">,
  ctx?: CursorJobListFlagCtx,
): boolean {
  const hash = jobCommitHash(job);
  const deployed =
    ctx && "deployedCommit" in ctx ? ctx.deployedCommit ?? null : deployedBuildCommit();
  if (!hash || !deployed) return false;
  const cwd = job.cwd || "";
  const check = ctx?.isAncestor || listFlagCtxOverride?.isAncestor;
  if (check) return check(hash, deployed, cwd);
  return gitCommitIsAncestor(hash, deployed, cwd);
}

export type CursorJobListFlags = {
  dismissed: boolean;
  superseded: boolean;
  supersededBy?: string;
  /** No live run, and the work has been continued past or landed on the deployed build. */
  resolved: boolean;
  openItemCount: number;
  /** UI pill. Never a substitute for job.status. */
  listLabel: string;
};

/**
 * Work > Apps list classification.
 * A running or queued job is never resolved.
 * A job is resolved when it has no live run and either: its commit is an
 * ancestor of the deployed build, a later job in the same project+chat
 * continued past it, it was cancelled, or the operator dismissed it.
 * "done" is only the label when every checklist item is checked; unchecked
 * items stay visible as "superseded (N open items)" under Past jobs.
 * Cancelled jobs are labeled "abandoned". Status is never rewritten.
 */
export function cursorJobListFlags(
  job: Pick<
    CursorJob,
    | "id"
    | "projectId"
    | "chatId"
    | "status"
    | "startedAt"
    | "finishedAt"
    | "dismissedAt"
    | "commit"
    | "cwd"
    | "recursive"
  >,
  all: Array<Pick<CursorJob, "id" | "projectId" | "chatId" | "startedAt">>,
  ctx?: CursorJobListFlagCtx,
): CursorJobListFlags {
  const dismissed = Number(job.dismissedAt) > 0;
  const openItemCount = cursorJobOpenItemCount(job);
  if (isActiveCursorJobStatus(job.status)) {
    return {
      dismissed: false,
      superseded: false,
      resolved: false,
      openItemCount,
      listLabel: formatCursorJobListLabel({ status: job.status, openItemCount }),
    };
  }
  const successor = all
    .filter(
      (j) =>
        j.projectId === job.projectId &&
        j.chatId === job.chatId &&
        j.id !== job.id &&
        j.startedAt > job.startedAt,
    )
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  const cancelled = job.status === "cancelled";
  const landed = commitLandedOnDeployed(job, ctx);
  const resolved = dismissed || cancelled || Boolean(successor) || landed;
  const superseded = resolved && !cancelled && !dismissed && openItemCount > 0;
  return {
    dismissed,
    superseded,
    supersededBy: successor?.id,
    resolved,
    openItemCount,
    listLabel: formatCursorJobListLabel({
      status: job.status,
      dismissed,
      resolved,
      openItemCount,
    }),
  };
}

function scrubbedVerification(v: ChecklistItemVerification): ChecklistItemVerification {
  return { ...v, evidence: scrubChecklistEvidence(v.evidence) };
}

function applyCursorJobListFlags(job: CursorJob, all: CursorJob[]): CursorJob {
  const flags = cursorJobListFlags(job, all);
  const verifications = job.itemVerifications?.map(scrubbedVerification);
  const rec = job.recursive;
  const decorated =
    rec && Array.isArray(rec.items)
      ? {
          ...rec,
          items: rec.items.map((it) => {
            const verification = latestItemVerification(verifications, it.id);
            return verification ? { ...it, verification: scrubbedVerification(verification) } : it;
          }),
        }
      : rec;
  return {
    ...job,
    ...(decorated ? { recursive: decorated } : {}),
    ...(verifications ? { itemVerifications: verifications } : {}),
    resolved: flags.resolved,
    listLabel: flags.listLabel,
    openItemCount: flags.openItemCount,
    superseded: flags.superseded,
    supersededBy: flags.supersededBy,
  };
}

/**
 * Soft-dismiss a finished job so it hides in Work > Apps. Does not delete or
 * change status. Running / queued jobs are refused.
 */
function appendDismissEvent(job: CursorJob, action: CursorJobDismissAction, by: string): void {
  const event: CursorJobDismissEvent = {
    at: Date.now(),
    by: (by || "admin").slice(0, 128),
    action,
  };
  job.dismissHistory = [...(job.dismissHistory || []), event];
}

export function dismissCursorJob(
  projectId: string,
  jobId: string,
  dismissedBy = "admin",
): { ok: true; job: CursorJob } | { ok: false; error: string; httpStatus: number } {
  hydrateJobsFromDisk();
  const id = String(jobId || "").trim();
  const pid = String(projectId || "").trim();
  const job = jobs.get(id);
  if (!job || job.projectId !== pid) {
    return { ok: false, error: "Job not found", httpStatus: 404 };
  }
  if (isActiveCursorJobStatus(job.status)) {
    return {
      ok: false,
      error: "A running or queued job cannot be dismissed",
      httpStatus: 409,
    };
  }
  if (!job.dismissedAt) {
    const by = String(dismissedBy || "admin").trim().slice(0, 128) || "admin";
    job.dismissedAt = Date.now();
    job.dismissedBy = by;
    appendDismissEvent(job, "dismiss", by);
    jobs.set(job.id, job);
    persistJobsNow();
  }
  return { ok: true, job: applyCursorJobListFlags(publicJob(job), [...jobs.values()]) };
}

/** Clear current dismiss; history stays. Running / queued jobs are refused. */
export function undismissCursorJob(
  projectId: string,
  jobId: string,
  undismissedBy = "admin",
): { ok: true; job: CursorJob } | { ok: false; error: string; httpStatus: number } {
  hydrateJobsFromDisk();
  const id = String(jobId || "").trim();
  const pid = String(projectId || "").trim();
  const job = jobs.get(id);
  if (!job || job.projectId !== pid) {
    return { ok: false, error: "Job not found", httpStatus: 404 };
  }
  if (isActiveCursorJobStatus(job.status)) {
    return {
      ok: false,
      error: "A running or queued job cannot be undismissed",
      httpStatus: 409,
    };
  }
  if (job.dismissedAt) {
    const by = String(undismissedBy || "admin").trim().slice(0, 128) || "admin";
    appendDismissEvent(job, "undismiss", by);
    job.dismissedAt = undefined;
    job.dismissedBy = undefined;
    jobs.set(job.id, job);
    persistJobsNow();
  }
  return { ok: true, job: applyCursorJobListFlags(publicJob(job), [...jobs.values()]) };
}

/**
 * Append a human verification overlay on one checklist item.
 * Never deletes records or changes the stored reviewer verdict.
 * Running / queued jobs are refused. Evidence is required.
 */
export function verifyChecklistItem(
  projectId: string,
  jobId: string,
  opts: {
    itemId: string;
    verdict: string;
    evidence: string;
    verifiedBy: string;
  },
): { ok: true; job: CursorJob } | { ok: false; error: string; httpStatus: number } {
  hydrateJobsFromDisk();
  const id = String(jobId || "").trim();
  const pid = String(projectId || "").trim();
  const job = jobs.get(id);
  if (!job || job.projectId !== pid) {
    return { ok: false, error: "Job not found", httpStatus: 404 };
  }
  if (isActiveCursorJobStatus(job.status)) {
    return {
      ok: false,
      error: "A running or queued job cannot be verified",
      httpStatus: 409,
    };
  }
  const itemId = String(opts.itemId || "").trim();
  const verdict = String(opts.verdict || "").trim();
  const evidence = String(opts.evidence || "").trim();
  const verifiedBy = String(opts.verifiedBy || "").trim() || "admin";
  if (!itemId) return { ok: false, error: "itemId is required", httpStatus: 400 };
  if (verdict !== "done" && verdict !== "n/a" && verdict !== "open") {
    return { ok: false, error: "verdict must be done, n/a, or open", httpStatus: 400 };
  }
  if (!evidence) {
    return { ok: false, error: "evidence is required", httpStatus: 400 };
  }
  const items = job.recursive?.items;
  if (!Array.isArray(items) || !items.some((it) => it.id === itemId)) {
    return { ok: false, error: "Checklist item not found", httpStatus: 404 };
  }
  if ((job.itemVerifications || []).length >= CURSOR_JOB_MAX_ITEM_VERIFICATIONS) {
    return {
      ok: false,
      error: "This job already has 50 verification entries",
      httpStatus: 400,
    };
  }
  const entry: ChecklistItemVerification = {
    itemId,
    verdict,
    verifiedAt: Date.now(),
    verifiedBy: verifiedBy.slice(0, 128),
    evidence: scrubChecklistEvidence(evidence),
  };
  if (!entry.evidence) {
    return { ok: false, error: "evidence is required", httpStatus: 400 };
  }
  job.itemVerifications = [...(job.itemVerifications || []), entry];
  jobs.set(job.id, job);
  persistJobsNow();
  return { ok: true, job: applyCursorJobListFlags(publicJob(job), [...jobs.values()]) };
}

/** Test-only: insert a job without starting a worker. */
export function _upsertCursorJobForTests(job: CursorJob): void {
  hydrateJobsFromDisk();
  jobs.set(job.id, { ...job });
  persistJobsNow();
}

function synthesizeRecoveredJob(
  rec: PendingCallbackRecord,
  status: CursorJobStatus,
  extra?: Partial<CursorJob>,
): CursorJob {
  const existing = jobs.get(rec.jobId);
  return {
    id: rec.jobId,
    projectId: rec.projectId || existing?.projectId || "",
    chatId: rec.chatId || existing?.chatId || "",
    status,
    prompt: existing?.prompt || "",
    model: rec.model || existing?.model || "",
    mode: existing?.mode || "",
    usage: rec.usage ?? existing?.usage,
    cwd: existing?.cwd || "",
    branch: rec.branch || existing?.branch || "",
    summary:
      status === "interrupted"
        ? INTERRUPTED_SUMMARY
        : rec.summary || existing?.summary || INTERRUPTED_SUMMARY,
    error: rec.error || existing?.error,
    commit: existing?.commit,
    startedAt: rec.startedAt || existing?.startedAt || Date.now(),
    finishedAt: rec.finishedAt || existing?.finishedAt || Date.now(),
    source: existing?.source || "system",
    callbackUrl: rec.callbackUrl,
    callbackAuthExpected: rec.hasAuth || Boolean(existing?.callbackAuthExpected),
    webhookDelivered: existing?.webhookDelivered,
    webhookError: existing?.webhookError,
    webhookSentAt: existing?.webhookSentAt,
    webhookAttempts: rec.attempts || existing?.webhookAttempts,
    webhookLastStatusCode:
      rec.lastStatusCode ?? existing?.webhookLastStatusCode,
    webhookLastAttemptAt: rec.lastAttemptAt ?? existing?.webhookLastAttemptAt,
    webhookAttemptLog: rec.attemptLog || existing?.webhookAttemptLog,
    ...extra,
  };
}

export type WebhookHealthRow = {
  jobId: string;
  projectId: string;
  jobStatus: string;
  callbackUrlRedacted?: string;
  callbackAuthExpected: boolean;
  webhookDelivered?: boolean;
  webhookSentAt?: number;
  webhookAttempts?: number;
  webhookLastStatusCode?: number;
  webhookLastAttemptAt?: number;
  webhookError?: string;
  /** True when delivery failed after all retries (or lost/decrypt). */
  failed: boolean;
  pending: boolean;
  startedAt: number;
  finishedAt?: number;
};

/** Public health view — URLs redacted; never includes auth. */
export function listWebhookHealth(limit = 40): WebhookHealthRow[] {
  hydrateJobsFromDisk();
  const pendingIds = new Set(loadPendingCallbacks().map((r) => r.jobId));
  return [...jobs.values()]
    .filter((j) => j.callbackUrl)
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, Math.min(80, Math.max(1, limit)))
    .map((j) => {
      const attempts = j.webhookAttempts || 0;
      const failed =
        j.webhookDelivered === false &&
        (attempts >= WEBHOOK_MAX_ATTEMPTS ||
          Boolean(j.webhookError && !pendingIds.has(j.id)));
      return {
        jobId: j.id,
        projectId: j.projectId,
        jobStatus: j.status,
        callbackUrlRedacted: redactCallbackUrl(j.callbackUrl),
        callbackAuthExpected: Boolean(j.callbackAuthExpected),
        webhookDelivered: j.webhookDelivered,
        webhookSentAt: j.webhookSentAt,
        webhookAttempts: j.webhookAttempts,
        webhookLastStatusCode: j.webhookLastStatusCode,
        webhookLastAttemptAt: j.webhookLastAttemptAt,
        webhookError: j.webhookError
          ? redactCallbackSecrets(j.webhookError)
          : undefined,
        failed,
        pending: pendingIds.has(j.id),
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
      };
    });
}

export function webhookHealthHasFailures(): boolean {
  return listWebhookHealth(80).some((r) => r.failed);
}

/**
 * Send a one-shot test ping to the given URL (or Settings default).
 * Uses vault callback auth when configured. Never returns the auth value.
 */
export async function sendWebhookTestPing(opts?: {
  callbackUrl?: string;
}): Promise<{
  ok: boolean;
  urlRedacted?: string;
  statusCode?: number;
  error?: string;
  at: number;
}> {
  const url =
    resolveJobCallbackUrl(opts?.callbackUrl) ||
    normalizeCallbackUrl(loadDefaultCallbackUrl());
  if (!url) {
    return {
      ok: false,
      error: "No callbackUrl and no Settings default callback URL",
      at: Date.now(),
    };
  }
  const auth = resolveCallbackAuth(undefined);
  const at = Date.now();
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "homebase-webhook-test/1",
    };
    if (auth) headers.authorization = auth;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "homebase.webhook_test_ping",
        at,
        message: "Home Base webhook test ping",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const ok = res.ok;
    const err = ok
      ? undefined
      : redactCallbackSecrets(`HTTP ${res.status}`, auth);
    appendTrace(
      ok ? "info" : "warn",
      `webhook test ping url=${redactCallbackUrl(url)} status=${res.status} ok=${ok}`,
      "cursor-job",
    );
    return {
      ok,
      urlRedacted: redactCallbackUrl(url),
      statusCode: res.status,
      error: err,
      at,
    };
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e);
    const error = redactCallbackSecrets(raw, auth);
    appendTrace(
      "warn",
      `webhook test ping url=${redactCallbackUrl(url)} fail error=${error}`,
      "cursor-job",
    );
    return {
      ok: false,
      urlRedacted: redactCallbackUrl(url),
      error,
      at,
    };
  }
}

/**
 * On Home Base startup: hydrate persisted jobs, then deliver leftover pending
 * callbacks. Still-running jobs → status `interrupted`. Already-finished jobs
 * with undelivered webhooks → resume delivery with the original terminal status
 * (never re-labeled interrupted). Retries use the same backoff as live delivery.
 * Records older than 24h are expired. Decrypt failures → lost-callback entry.
 */
export async function recoverInterruptedCallbacks(): Promise<{
  recovered: number;
  resumed: number;
  expired: number;
  lost: number;
  interrupted: number;
}> {
  hydrateJobsFromDisk();
  recoverInterruptedRecursiveReports();
  const pending = loadPendingCallbacks();
  let recovered = 0;
  let resumed = 0;
  let expired = 0;
  let lost = 0;
  const now = Date.now();
  for (const rec of pending) {
    if (now - rec.startedAt > PENDING_MAX_AGE_MS) {
      appendTrace(
        "warn",
        `pending cursor job callback ${rec.jobId} expired after 24h; not delivered`,
        "cursor-job",
      );
      removePendingCallback(rec.jobId);
      expired++;
      continue;
    }
    const { auth, decryptFailed } = decryptPendingAuth(rec);
    if (decryptFailed) {
      appendTrace(
        "error",
        `pending cursor job callback ${rec.jobId}: failed to decrypt auth; webhook not sent`,
        "cursor-job",
      );
      const lostJob = synthesizeRecoveredJob(rec, "error", {
        webhookDelivered: false,
        webhookError:
          "Callback token could not be decrypted after Home Base restarted; webhook was not sent.",
        callbackAuthExpected: true,
      });
      jobs.set(lostJob.id, lostJob);
      persistJobsNow();
      removePendingCallback(rec.jobId);
      lost++;
      continue;
    }

    const known = jobs.get(rec.jobId);
    const priorStatus = String(rec.jobStatus || known?.status || "");
    const alreadyTerminal = isTerminalStatus(priorStatus);

    let job: CursorJob;
    if (alreadyTerminal) {
      // Resume undelivered finished job — do NOT re-label as interrupted.
      job = synthesizeRecoveredJob(rec, priorStatus as CursorJobStatus, {
        summary: rec.summary || known?.summary,
        finishedAt: rec.finishedAt || known?.finishedAt || Date.now(),
        webhookDelivered: false,
      });
      resumed++;
    } else {
      job = synthesizeRecoveredJob(rec, "interrupted");
      recovered++;
    }
    const recoveredRecursive = loadRecoveredRecursive(job.id);
    if (recoveredRecursive) job.recursive = recoveredRecursive;
    if (auth) callbackAuthByJobId.set(job.id, auth);
    // Carry prior attempt count so retries continue toward WEBHOOK_MAX_ATTEMPTS.
    if (rec.attempts > 0) {
      job.webhookAttempts = rec.attempts;
      job.webhookAttemptLog = rec.attemptLog;
      job.webhookLastStatusCode = rec.lastStatusCode;
      job.webhookLastAttemptAt = rec.lastAttemptAt;
      job.webhookError = rec.lastError;
    }
    jobs.set(job.id, job);
    persistJobsNow();
    syncPendingFromJob(job, auth);
    await deliverWebhook(job);
  }
  let interrupted = 0;
  for (const job of jobs.values()) {
    if (job.status !== "queued" && job.status !== "running") continue;
    job.status = "interrupted";
    job.finishedAt = Date.now();
    job.error = job.error || "Home Base restarted while this job was running";
    job.summary = job.summary || INTERRUPTED_SUMMARY;
    jobs.set(job.id, job);
    interrupted += 1;
  }
  if (interrupted) persistJobsNow();
  return { recovered, resumed, expired, lost, interrupted };
}

export { INTERRUPTED_SUMMARY, WEBHOOK_MAX_ATTEMPTS, redactCallbackUrl };

// ---------------------------------------------------------------------------
// Recursive mode (Phase 1): job wiring around recursive/engine.ts
// ---------------------------------------------------------------------------

let RECURSIVE_REPORT_DIR = pathJoin(RUNTIME_DIR, "recursive", "reports");
/** Test-only: redirect persisted recursive reports. */
export function _setRecursiveReportDirForTests(dir: string | null): void {
  RECURSIVE_REPORT_DIR = dir || pathJoin(RUNTIME_DIR, "recursive", "reports");
}

function persistRecursiveReport(jobId: string, report: RecursiveReport): void {
  // A reset drops the run from the map while its worker may still be in a
  // delay. A late onUpdate must not write into whatever report dir the next
  // test (or the next job) has since selected.
  if (!recursiveByJob.has(jobId)) return;
  try {
    ensureRuntimeDirs();
    fsMkdir(RECURSIVE_REPORT_DIR, { recursive: true });
    const path = pathJoin(RECURSIVE_REPORT_DIR, `${jobId}.json`);
    const tmp = `${path}.tmp`;
    fsWrite(
      tmp,
      JSON.stringify({ jobId, savedAt: Date.now(), public: toPublic(report, { detail: true }) }),
      { mode: 0o600 },
    );
    fsRename(tmp, path);
  } catch {
    /* best-effort */
  }
}

/**
 * Startup sweep: any persisted report still "running" belongs to a process
 * that died. Mark it NEEDS_YOU: interrupted (AC12 restart case).
 */
export function recoverInterruptedRecursiveReports(): number {
  let n = 0;
  try {
    if (!fsExists(RECURSIVE_REPORT_DIR)) return 0;
    for (const f of fsReaddir(RECURSIVE_REPORT_DIR)) {
      if (!f.endsWith(".json")) continue;
      const path = pathJoin(RECURSIVE_REPORT_DIR, f);
      try {
        const o = JSON.parse(fsRead(path, "utf8")) as { public?: RecursivePublic };
        if (o.public?.status === "running") {
          o.public.status = "needs_you";
          o.public.reason = "interrupted";
          o.public.plainReason = plainReason("interrupted");
          fsWrite(path, JSON.stringify(o), { mode: 0o600 });
          n++;
        }
      } catch {
        /* skip unreadable */
      }
    }
  } catch {
    /* ignore */
  }
  return n;
}

function loadRecoveredRecursive(jobId: string): RecursivePublic | undefined {
  try {
    const path = pathJoin(RECURSIVE_REPORT_DIR, `${jobId}.json`);
    if (!fsExists(path)) return undefined;
    return (JSON.parse(fsRead(path, "utf8")) as { public?: RecursivePublic }).public;
  } catch {
    return undefined;
  }
}

function recursiveSummary(report: RecursiveReport): string {
  const head =
    report.outcome?.status === "pass"
      ? "RECURSIVE PASSED"
      : `RECURSIVE NEEDS_YOU (${report.outcome?.status === "needs_you" ? report.outcome.reason : "unknown"})`;
  const lines = [
    `${head}: ${report.plainReason || ""}`.trim(),
    `Rounds ${report.rounds.length}/${report.maxRounds}, budget ${report.budget.percent}%.`,
  ];
  const hold = report.rounds[report.rounds.length - 1]?.holdout;
  if (hold && hold.ran > 0) lines.push(`Hidden end-to-end checks: ${hold.passed} passed, ${hold.failed} failed.`);
  if (report.openItems.length) lines.push(`Open: ${report.openItems.slice(0, 4).join("; ")}`);
  if (report.reviewerModelNote) lines.push(report.reviewerModelNote);
  return capSummary(lines.join("\n"));
}

function launchRecursiveJob(a: {
  job: CursorJob;
  options: RecursiveOptions;
  source: "web" | "mcp" | "system" | "dan";
  sourceLabel: string;
  waitMs: number;
  /**
   * Web chat: the worker is a plain run of the user's prompt in the
   * existing chat (no handoff pull/commit/push wrapper, chat mode preserved).
   */
  plainWorker?: boolean;
  /** Base mode for the worker (agent|ask|plan|debug). */
  workerMode?: string;
}): Promise<CursorJob> | CursorJob {
  const { job, options } = a;
  const workerMode =
    a.workerMode === "ask" || a.workerMode === "plan" || a.workerMode === "debug" || a.workerMode === "agent"
      ? a.workerMode
      : "agent";
  let firstWorker = true;
  const ac = new AbortController();
  const emptyReport: RecursiveReport = {
    state: "running",
    rounds: [],
    checklist: null,
    results: [],
    openItems: [],
    budget: { roundsAllowed: options.maxRounds, msAllowed: null, msUsed: 0, roundsUsed: 0, percent: 0 },
    maxRounds: options.maxRounds,
    workerModel: job.model,
    reviewerModel: options.reviewerModel,
    checklistModel: options.checklistModel,
    notes: [],
    startedAt: Date.now(),
  };
  const rs: RecursiveRunState = { report: emptyReport, ac, cancelled: false, done: Promise.resolve() };
  recursiveByJob.set(job.id, rs);

  const ctx: RecursiveRolesCtx = {
    jobId: job.id,
    projectId: job.projectId,
    chatId: job.chatId,
    cwd: job.cwd,
    prompt: job.prompt,
    branch: job.branch,
    model: job.model,
    options,
  };

  let roles: EngineRoles;
  let isStub = false;
  try {
    if (recursiveRolesOverride) {
      roles = recursiveRolesOverride(ctx);
    } else if (LAUNCH_STUB.enabled) {
      // Launch-time env flag only. Script is re-read per job so QA can swap scenarios.
      roles = createStubRoles(loadStubScript(LAUNCH_STUB.scriptPath), { repoCwd: job.cwd }).roles;
      isStub = true;
    } else {
      roles = {
        writeChecklist: makeRealChecklistWriter(job.cwd),
        runWorker: async ({ prompt, kind }) => {
          try {
            const { probeSandbox } = await import("./recursive/guard");
            if (!probeSandbox().ok) return { ok: false, error: "sandbox unavailable" };
            const skipUser = a.plainWorker && firstWorker && prompt.trim() === String(job.prompt || "").trim();
            firstWorker = false;
            await deps.runner(job.projectId, {
              chatId: job.chatId,
              prompt: a.plainWorker
                ? prompt
                : handoffPrompt(prompt, {
                    allowGitWrites: job.allowGitWrites === true,
                    branch: job.namedBranch,
                  }),
              model: job.model,
              ...(job.modelParams?.length ? { modelParams: job.modelParams } : {}),
              // Recursive overlays the selected base mode (plan/ask/debug/agent).
              mode: workerMode,
              keepTabMode: true,
              skipUserMessage: skipUser || undefined,
              cwd: job.cwd,
              queueIfBusy: true,
              source: a.source,
              sourceLabel: a.sourceLabel || undefined,
              jobId: job.id,
              ...(kind === "failed_items" ? { recursivePhase: "cross_check" as const } : {}),
              runtimeSandbox: true,
            });
          } catch (e) {
            return { ok: false, error: e instanceof Error ? e.message : String(e) };
          }
          const err = deps.lastRunError(job.projectId, job.chatId);
          return err ? { ok: false, error: trimAgentError(err) || err } : { ok: true };
        },
        reviewerAgent: realReviewerAgent,
      };
    }
  } catch (e) {
    recursiveByJob.delete(job.id);
    return finishJob(job, "error", e instanceof Error ? e.message : String(e));
  }
  rs.roles = roles;
  rs.options = options;
  rs.isStub = isStub;
  if (isStub) {
    rs.report.stub = true;
    appendTrace("warn", `cursor job ${job.id} runs in recursive STUB mode (launch-time env)`, "cursor-job");
  }

  job.status = "running";
  noteJobActivity(job);
  jobs.set(job.id, job);
  appendTrace(
    "info",
    `cursor job ${job.id} recursive start maxRounds=${options.maxRounds} checklistModel=${options.checklistModel} reviewerModel=${options.reviewerModel}`,
    "cursor-job",
  );

  rs.done = (async () => {
    enterSdkWorkerScope({
      jobId: job.id,
      ...(job.chatId ? { chatKey: `${job.projectId}::${job.chatId}` } : {}),
    });
    try {
      const report = await runRecursive({
        prompt: job.prompt,
        options,
        deps: {
          roles,
          repoCwd: job.cwd,
          workerModel: job.model,
          availableModels: () => deps.modelIds(),
          workRoot: recursiveWorkRoot,
          minBudgetMs: recursiveMinBudgetMs,
          isCancelled: () => rs.cancelled,
          signal: ac.signal,
          stub: isStub,
          projectId: job.projectId,
          onUpdate: (r) => {
            rs.report = r;
            persistRecursiveReport(job.id, r);
          },
          // Baseline AFTER the pull: only the handoff worker pulls, so only then.
          syncUpstream: a.plainWorker ? undefined : syncUpstream,
          spendGate: (pass) => recursiveSpendGate(job.projectId, pass),
          approveChecklist: (c) =>
            new Promise<Checklist>((resolve, reject) => {
              rs.pendingApproval = { checklist: c, resolve, reject };
            }),
          afterWorkerSeeds:
            workerMode === "plan" && a.plainWorker
              ? async () => {
                  const { extractPlanChecklistItems } = await import("./recursive/checklist");
                  const wsTab = deps.workspace(job.projectId).tabs.find((t) => t.id === job.chatId);
                  const planMsg = [...(wsTab?.messages || [])]
                    .reverse()
                    .find((m) => m.role === "plan" && m.planState !== "cancelled" && String(m.text || "").trim());
                  return planMsg?.text ? extractPlanChecklistItems(String(planMsg.text)) : [];
                }
              : undefined,
        },
      });
      rs.report = report;
      rs.pendingApproval = undefined;
      persistRecursiveReport(job.id, report);
      const o = report.outcome;
      const status: CursorJobStatus =
        o?.status === "pass" ? "done" : o?.status === "needs_you" && o.reason === "cancelled" ? "cancelled" : "needs_you";
      await finishJob(
        job,
        status,
        status === "needs_you" || status === "cancelled"
          ? report.notes.filter((n) => /error|failed/i.test(n)).slice(-1)[0] || undefined
          : undefined,
        recursiveSummary(report),
      );
    } catch (e) {
      await finishJob(job, "error", e instanceof Error ? e.message : String(e), undefined);
    }
  })();

  if (a.waitMs <= 0) return publicJob(job);
  return (async () => {
    await Promise.race([rs.done, Bun.sleep(a.waitMs)]);
    return publicJob(job);
  })();
}

/** Resolves when a recursive job's engine finishes. Non-recursive ids resolve immediately. */
export function whenCursorJobSettled(jobId: string): Promise<void> {
  const rs = recursiveByJob.get(jobId);
  if (!rs) return Promise.resolve();
  return rs.done.then(() => undefined);
}

/**
 * Bulk-clear guard: why a chat must NOT be deleted right now, or null when it is safe.
 * Covers a queued/running Cursor job on the chat and any Recursive job on it that is
 * active, awaiting checklist approval, or mid post-exit action.
 */
export function chatClearBlocker(
  projectId: string,
  chatId: string,
): "job_running" | "recursive_active" | "recursive_awaiting_approval" | null {
  hydrateJobsFromDisk();
  const pid = String(projectId || "").trim();
  const cid = String(chatId || "").trim();
  for (const j of jobs.values()) {
    if (j.projectId !== pid || j.chatId !== cid) continue;
    const rs = recursiveByJob.get(j.id);
    if (rs?.pendingApproval || rs?.report.awaitingApproval) return "recursive_awaiting_approval";
    if (j.status === "queued" || j.status === "running") {
      return rs ? "recursive_active" : "job_running";
    }
    if (rs?.busy) return "recursive_active";
  }
  return null;
}

/** Checklist waiting for approval (requireChecklistApproval), or null. */
export function getRecursivePendingChecklist(jobId: string): Checklist | null {
  return recursiveByJob.get(String(jobId))?.pendingApproval?.checklist ?? null;
}

/**
 * Approve (optionally edited) the pending checklist; it is then locked and the
 * worker starts. An invalid edit (too few/many items, ...) is refused WITHOUT
 * ending the wait, so the user can fix it.
 */
export function approveRecursiveChecklist(
  jobId: string,
  edits?: { items: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>; allowedPaths?: string[] },
): { ok: boolean; error?: string } {
  const rs = recursiveByJob.get(String(jobId));
  const p = rs?.pendingApproval;
  if (!rs || !p || !rs.report.awaitingApproval) {
    return { ok: false, error: "no checklist is waiting for approval for this job (already approved, timed out, or not a recursive job)" };
  }
  if (edits && !edits.items.some((i) => String(i?.text ?? "").trim())) {
    return { ok: false, error: "an edited checklist needs at least one item with text (the scope-guard item is added automatically)" };
  }
  let next: Checklist;
  try {
    next = edits ? editChecklist(p.checklist, edits) : p.checklist;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  rs.pendingApproval = undefined;
  p.resolve(next);
  return { ok: true };
}

/** Checklist view for the UI / MCP: proposed (waiting) or locked, with the approval deadline. */
export function getRecursiveChecklistView(jobId: string, projectId?: string):
  | {
      ok: true;
      jobId: string;
      awaitingApproval: boolean;
      deadline?: number;
      locked: boolean;
      items: RecursivePublic["items"];
      allowedPaths: string[];
      status: RecursivePublic["status"];
      reason?: string;
    }
  | { ok: false; error: string } {
  const job = getCursorJob(String(jobId || ""));
  if (!job || (projectId && job.projectId !== projectId)) return { ok: false, error: "job not found" };
  const r = job.recursive;
  if (!r) return { ok: false, error: "not a recursive job" };
  return {
    ok: true,
    jobId: job.id,
    awaitingApproval: Boolean(r.awaitingApproval) && Boolean(getRecursivePendingChecklist(job.id)),
    deadline: r.awaitingApproval?.deadline,
    locked: r.locked,
    items: r.items,
    allowedPaths: r.allowedPaths,
    status: r.status,
    reason: r.reason,
  };
}

// ---------------------------------------------------------------------------
// AC16 correction offers. OFFER ONLY: nothing is saved until the user accepts.
// ---------------------------------------------------------------------------

let profileSettingsPath: string | undefined;
/** Test-only: where an accepted profile offer is written. */
export function _setProfileSettingsPathForTests(p: string | undefined): void {
  profileSettingsPath = p;
}

function latestRecursiveJobForChat(projectId: string, chatId: string): CursorJob | undefined {
  let best: CursorJob | undefined;
  for (const j of jobs.values()) {
    if (j.projectId !== projectId || j.chatId !== chatId || !recursiveByJob.has(j.id)) continue;
    if (!best || j.startedAt > best.startedAt) best = j;
  }
  return best;
}

function offersFor(job: CursorJob): RecursivePublic["offers"] {
  // shown on the newest recursive job of the chat only (that is the one the UI displays)
  if (latestRecursiveJobForChat(job.projectId, job.chatId)?.id !== job.id) return undefined;
  const list = openOffersForChat(job.projectId, job.chatId);
  return list.map((o) => ({ id: o.id, kind: o.kind, text: o.text, why: o.why, createdAt: o.createdAt }));
}

/**
 * Called for a user's follow-up typed in the WEB chat (never for MCP / system sources). If it looks like a correction
 * of the chat's last finished recursive job, or repeats its requirements, record an OFFER. Never saves anything.
 */
export function noteFollowUpForCorrection(a: {
  projectId: string;
  chatId: string;
  text: string;
  source: "web" | "mcp" | "system" | string | undefined;
}): CorrectionOffer | null {
  if (a.source !== "web") return null;
  const prev = latestRecursiveJobForChat(a.projectId, a.chatId);
  if (!prev || prev.status === "queued" || prev.status === "running") return null;
  if (prev.status === "error" || prev.status === "interrupted") return null;
  const d = detectCorrection(a.text, prev.prompt);
  if (!d) return null;
  return addOffer({ projectId: a.projectId, chatId: a.chatId, jobId: prev.id, kind: d.kind, text: d.text, why: d.why });
}

export function acceptCorrectionOffer(
  projectId: string,
  offerId: string,
  body: { target: "profile" | "checklist"; text?: string },
): { ok: boolean; error?: string; savedTo?: string } {
  const offer = getOffer(offerId);
  if (!offer || offer.projectId !== projectId) return { ok: false, error: "offer not found (it may have expired after a restart)" };
  if (offer.status !== "offered") return { ok: false, error: `this offer was already ${offer.status}` };
  const text = String(body.text ?? offer.text).replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: "the check is empty" };
  if (text.length > 300) return { ok: false, error: "a check can be at most 300 characters" };
  if (body.target === "profile") {
    try {
      appendProfileCheck(projectId, text, profileSettingsPath);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    setOfferStatus(offer.id, "accepted");
    return { ok: true, savedTo: "profile" };
  }
  if (body.target === "checklist") {
    const job = latestRecursiveJobForChat(projectId, offer.chatId);
    const rs = job ? recursiveByJob.get(job.id) : undefined;
    const cl = rs?.report.checklist;
    if (!job || !rs || !cl) return { ok: false, error: "there is no finished checklist to add to" };
    const existing = cl.items.filter((i) => !i.scopeGuard);
    if (existing.length >= 8) return { ok: false, error: "the checklist already has 8 items; remove one with Edit checklist first" };
    const res = editFinishedRecursiveChecklist(job.id, projectId, {
      items: [
        ...existing.map((i) => ({ id: i.id, text: i.text, kind: i.kind, ...(i.criterionId ? { criterionId: i.criterionId } : {}) })),
        { text, kind: "RUNNABLE" },
      ],
      allowedPaths: cl.allowedPaths,
    });
    if (!res.ok) return res;
    setOfferStatus(offer.id, "accepted");
    return { ok: true, savedTo: "checklist" };
  }
  return { ok: false, error: 'target must be "profile" or "checklist"' };
}

export function declineCorrectionOffer(projectId: string, offerId: string): { ok: boolean; error?: string } {
  const offer = getOffer(offerId);
  if (!offer || offer.projectId !== projectId) return { ok: false, error: "offer not found" };
  if (offer.status !== "offered") return { ok: false, error: `this offer was already ${offer.status}` };
  setOfferStatus(offer.id, "declined"); // nothing saved anywhere
  return { ok: true };
}

// ---------------------------------------------------------------------------
// AC12 post-exit actions. HUMAN-ONLY: reachable only from the auth-gated web
// routes in app.ts. There is deliberately no MCP/AI tool for any of them (the
// names are also in AI_DENIED_TOOLS as defense in depth).
// ---------------------------------------------------------------------------

function recursiveActionsFor(job: CursorJob, rs: RecursiveRunState): NonNullable<RecursivePublic["actions"]> {
  const base = { recheck: false, forceDone: false, editChecklist: false, busy: Boolean(rs.busy) };
  const r = rs.report;
  if (r.state !== "finished" || r.outcome?.status !== "needs_you") return base;
  if (job.status !== "needs_you" && job.status !== "cancelled") return base;
  if (rs.busy) return base;
  const locked = Boolean(r.checklist?.locked);
  const canRerun = locked && Boolean(r.scopeBaseline) && Boolean(rs.roles) && Boolean(rs.options);
  return {
    busy: false,
    recheck: canRerun,
    forceDone: !r.userForced,
    editChecklist: locked,
    ...(!canRerun ? { unavailableReason: locked ? "Re-run needs the original run state, which is gone (restart or old job)." : "The checklist was never locked, so there is nothing to re-check." } : {}),
  };
}

function recursiveActionGate(
  jobId: string,
  projectId: string | undefined,
  need: "recheck" | "forceDone" | "editChecklist",
): { ok: true; job: CursorJob; rs: RecursiveRunState } | { ok: false; error: string } {
  const job = jobs.get(String(jobId || "").trim());
  if (!job || (projectId && job.projectId !== projectId)) return { ok: false, error: "job not found" };
  const rs = recursiveByJob.get(job.id);
  if (!rs) return { ok: false, error: "not a recursive job, or its live state is gone (Home Base restarted)" };
  if (rs.busy || rs.report.state === "running") return { ok: false, error: "the job is still running; wait for it to finish (or stop it first)" };
  const a = recursiveActionsFor(job, rs);
  if (!a[need]) {
    return { ok: false, error: a.unavailableReason && need === "recheck" ? a.unavailableReason : `${need} is not available for this job right now (it must have exited NEEDS_YOU${need === "forceDone" ? " and not already be force-done" : ""})` };
  }
  return { ok: true, job, rs };
}

function logRecursiveAction(rs: RecursiveRunState, kind: "recheck" | "edit_checklist" | "force_done", note: string): void {
  (rs.report.actions ||= []).push({ at: Date.now(), kind, note });
  rs.report.notes.push(note);
}

/**
 * 1.26 spending cap for a bot's recursive job, checked before every pass.
 * Worker rounds run through the chat run path, which counts the turn itself;
 * the checklist writer and reviewer are separate agents, so they count here.
 */
export async function recursiveSpendGate(projectId: string, pass: "checklist" | "worker" | "reviewer"): Promise<string> {
  try {
    const [{ isBotProjectId }, { findBotByProjectId }, { botPassGate }] = await Promise.all([
      import("./bot_chat_wire"),
      import("./bots"),
      import("./bot_spend"),
    ]);
    if (!isBotProjectId(projectId)) return "";
    const bot = findBotByProjectId(projectId);
    if (!bot) return "";
    const { botRunBlockedReason } = await import("./bots");
    const blocked = botRunBlockedReason(bot);
    if (blocked) return blocked;
    return botPassGate(bot.id, { count: pass !== "worker" });
  } catch {
    return "";
  }
}

/**
 * "Re-run check": the reviewer ONLY, on the SAME locked checklist and the SAME scope baseline. No checklist
 * writer, no worker. Returns as soon as it started; the job shows running, then the new verdicts.
 */
export function recheckRecursiveJob(jobId: string, projectId?: string): { ok: boolean; error?: string } {
  const g = recursiveActionGate(jobId, projectId, "recheck");
  if (!g.ok) return g;
  const { job, rs } = g;
  const options = rs.options!;
  rs.busy = true;
  rs.cancelled = false;
  rs.ac = new AbortController();
  const ac = rs.ac;
  job.status = "running";
  noteJobActivity(job);
  job.finishedAt = undefined;
  job.error = undefined;
  logRecursiveAction(rs, "recheck", "Re-run check started by you: reviewer only, same locked checklist, same scope baseline; no new worker run.");
  rs.done = (async () => {
    enterSdkWorkerScope({
      jobId: job.id,
      ...(job.chatId ? { chatKey: `${job.projectId}::${job.chatId}` } : {}),
    });
    try {
      const report = await runRecursive({
        prompt: job.prompt,
        options,
        resume: { report: rs.report },
        deps: {
          roles: rs.roles!,
          repoCwd: job.cwd,
          workerModel: job.model,
          availableModels: () => deps.modelIds(),
          workRoot: recursiveWorkRoot,
          minBudgetMs: recursiveMinBudgetMs,
          isCancelled: () => rs.cancelled,
          signal: ac.signal,
          stub: rs.isStub,
          projectId: job.projectId,
          onUpdate: (r) => {
            rs.report = r;
            persistRecursiveReport(job.id, r);
          },
          spendGate: (pass) => recursiveSpendGate(job.projectId, pass),
        },
      });
      rs.report = report;
      persistRecursiveReport(job.id, report);
      const o = report.outcome;
      const status: CursorJobStatus =
        o?.status === "pass" ? "done" : o?.status === "needs_you" && o.reason === "cancelled" ? "cancelled" : "needs_you";
      rs.busy = false;
      await finishJob(job, status, undefined, recursiveSummary(report));
    } catch (e) {
      rs.busy = false;
      rs.report.state = "finished";
      rs.report.outcome = { status: "needs_you", reason: "evidence_unavailable" };
      await finishJob(job, "needs_you", e instanceof Error ? e.message : String(e), undefined);
    }
  })();
  return { ok: true };
}

/**
 * "Force done": an explicit human decision. Recorded as user-forced; the report status/reason stay NEEDS_YOU (it is
 * NEVER shown as PASSED) and the job status stays needs_you for MCP/webhook consumers. Requires confirm === true.
 */
export function forceDoneRecursiveJob(jobId: string, projectId: string | undefined, confirm: boolean): { ok: boolean; error?: string } {
  if (confirm !== true) return { ok: false, error: "Force done must be confirmed explicitly (confirm: true)" };
  const g = recursiveActionGate(jobId, projectId, "forceDone");
  if (!g.ok) return g;
  const { job, rs } = g;
  rs.report.userForced = { at: Date.now(), by: "user" };
  const open = rs.report.openItems.length;
  logRecursiveAction(rs, "force_done", `You forced this job to done with ${open} item(s) still open. This was NOT verified by Recursive mode.`);
  job.summary = capSummary(`FORCED DONE BY YOU - not verified (${open} open item(s)).\n${job.summary || ""}`);
  persistRecursiveReport(job.id, rs.report);
  return { ok: true };
}

/**
 * "Edit checklist" after an exit (never while running). Re-locks. Verdicts are kept only for items whose text is
 * unchanged; edited/new items (and the scope item if the allowed paths changed) become "unverified" until a re-run.
 * It never turns a failed run into a PASS by itself.
 */
export function editFinishedRecursiveChecklist(
  jobId: string,
  projectId: string | undefined,
  edits: { items: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>; allowedPaths?: string[] },
): { ok: boolean; error?: string } {
  const g = recursiveActionGate(jobId, projectId, "editChecklist");
  if (!g.ok) return g;
  const { rs } = g;
  const r = rs.report;
  if (!edits || !Array.isArray(edits.items) || !edits.items.some((i) => String(i?.text ?? "").trim())) {
    return { ok: false, error: "an edited checklist needs at least one item with text (the scope-guard item is kept automatically)" };
  }
  const old = r.checklist!;
  let next: Checklist;
  try {
    next = editLockedChecklist(old, edits);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  const key = (t: string) => t.trim().toLowerCase();
  const oldByText = new Map(old.items.filter((i) => !i.scopeGuard).map((i) => [key(i.text), i]));
  const oldResults = new Map(r.results.map((x) => [x.id, x]));
  const lastRound = r.rounds.length;
  const pathsSame = JSON.stringify([...(old.allowedPaths || [])].sort()) === JSON.stringify([...(next.allowedPaths || [])].sort());
  const results: ItemResult[] = next.items.map((i) => {
    const prior = i.scopeGuard ? old.items.find((x) => x.scopeGuard) : oldByText.get(key(i.text));
    const pr = prior ? oldResults.get(prior.id) : undefined;
    const keep = pr && (!i.scopeGuard || pathsSame) && (prior!.kind === i.kind);
    return stampItemResult(
      i,
      keep
        ? { ...pr!, id: i.id }
        : { id: i.id, verdict: "unverified", evidence: "Checklist edited by you: not checked yet. Use Re-run check.", round: lastRound },
    );
  });
  r.checklist = next;
  r.results = results;
  r.openItems = results
    .filter((x) => x.verdict !== "pass")
    .map((x) => `${next.items.find((i) => i.id === x.id)?.text || x.id} [${x.verdict}]`);
  logRecursiveAction(rs, "edit_checklist", `You edited the checklist after the run (${next.items.length} items, re-locked). Items you changed need a Re-run check; the status is unchanged.`);
  persistRecursiveReport(g.job.id, r);
  return { ok: true };
}

/** Cancel hook used by cancelCursorJob for recursive jobs. */
async function cancelRecursiveEngine(job: CursorJob): Promise<void> {
  const rs = recursiveByJob.get(job.id);
  if (!rs) return;
  rs.cancelled = true;
  try {
    rs.ac.abort();
  } catch {
    /* ignore */
  }
  rs.pendingApproval?.reject(new Error("cancelled"));
  rs.pendingApproval = undefined;
  try {
    await killSdkWorkers({ jobId: job.id });
  } catch {
    /* ignore */
  }
  if (job.chatId) {
    try {
      await killSdkWorkers({ chatKey: `${job.projectId}::${job.chatId}` });
    } catch {
      /* ignore */
    }
  }
  // Let the engine record its own cancelled outcome (bounded wait).
  await Promise.race([rs.done, Bun.sleep(8_000)]);
}

