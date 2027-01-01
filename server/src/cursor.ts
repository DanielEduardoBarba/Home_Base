/**
 * Cursor chat workspace + @cursor/sdk local agent streaming.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import * as botSecretsStatic from "./bot_secrets";
import { attachmentPromptAppendix, normalizeFileRefs } from "./bot_attachments";
import { AGENTS_PATH, RUNTIME_DIR, ensureRuntimeDirs, loadProjects } from "./config";
import { loadRecursiveSettings, resolveRecursiveEnabled } from "./recursive/settings";
import {
  getPolicy,
  listPending,
  resolveApproval,
  setPolicy,
} from "./approvals";
import { listDir, readFile } from "./files";
import { buildHomebaseTools, wrapPrompt } from "./homebase_tools";
import { applySeatEnvForAgents } from "./shell_env";
import { hardenProcessEnvForSdk } from "./bot_hook_gitroot";
import {
  repairProjectOwnership,
  resolveProjectOwner,
} from "./project_owner";
import {
  createOwnerSdkAgentHandle,
  enterSdkWorkerScope,
  isSdkWorkerHandle,
  killSdkWorkers,
  shouldRunSdkAsOwner,
} from "./cursor_sdk_host";
import {
  bindSdkWorkerToChat,
  lookupSdkWorkerBind,
  type SdkWorkerKillInfo,
} from "./sdk_worker_cap";
import {
  agentErrorEventFields,
  chatRetryDelayMs,
  chatRetryMax,
  classifyAgentError,
  classifyRunResultError,
  formatAgentError,
  formatLimit,
  newErrorRef,
  shouldRetryChatRun,
  type AgentErrorInfo,
} from "./agent_errors";
import { recordUsageFromUpdate } from "./usage_stats";
import {
  allowSudoUse,
  clearPersistentSudo,
  clearSudo,
  denySudoUse,
  setPersistentSudo,
  setSudo,
} from "./sudo";
import { appendTrace } from "./trace";
import { pushNotification } from "./notifications";
import {
  cursorApiKeyConfigured,
  loadCursorApiKey,
} from "./secrets_vault";
import {
  botFreshSessionHistoryAppendix,
  historySliceForBots,
  isBotHistoryStub,
  isBotProjectId,
  slimBotTabsForClient,
  stepFromTool,
  type BotStep,
} from "./bot_chat_wire";

export type ChatImage = {
  mimeType: string;
  /** Raw base64 (no data: prefix). */
  data: string;
  name?: string;
  width?: number;
  height?: number;
};

export type TodoStatus = "pending" | "inProgress" | "completed" | "cancelled";

export type ChatTodoItem = {
  id?: string;
  content: string;
  status: TodoStatus;
};

/** Origin of a chat bubble. Missing / unknown → treat as human (web GUI). */
export type ChatMsgSource = "web" | "mcp" | "system" | "dan";

export type ChatMsg = {
  id: string;
  role: string;
  text: string;
  at?: number;
  streaming?: boolean;
  durationMs?: number;
  images?: ChatImage[];
  /** 1.26 Bots: files saved into the bot workspace for this message (refs only). */
  files?: Array<{ name: string; path: string; size: number; mimeType: string }>;
  /**
   * 1.26.2 — Bot→operator share cards (file / link / future kinds).
   * Paths are workspace-relative under shares/ or attachments/ only.
   */
  shares?: Array<{
    kind: string;
    id: string;
    name?: string;
    path?: string;
    size?: number;
    mimeType?: string;
    url?: string;
    title?: string;
    host?: string;
    text?: string;
    preview?: { kind: string; text?: string };
  }>;
  /** Project-relative (or absolute host) paths from the @ context picker. */
  contextPaths?: string[];
  /**
   * Who authored this bubble. MCP bots set `mcp` (+ label); human GUI = `web`
   * or omitted (legacy messages without this field render as human).
   */
  source?: ChatMsgSource;
  /** MCP token label / bot name, e.g. "devcon1-developer". */
  sourceLabel?: string;
  /** Model id when known (MCP job / send). */
  model?: string;
  /** Cursor job id when this message came from homebase_cursor_job. */
  jobId?: string;
  /**
   * Recursive overlay phase. `cross_check` = reviewer→worker follow-up after the
   * first pass (failed checklist items); stamped on that user bubble and on
   * assistant/tool bubbles in the same turn.
   */
  recursivePhase?: "cross_check";
  tool?: {
    name: string;
    status: string;
    detail?: string;
    callId?: string;
    sessionId?: string;
    path?: string;
    command?: string;
    output?: string;
    before?: string;
    after?: string;
  };
  file?: {
    path: string;
    action: string;
    before?: string;
    after?: string;
  };
  todos?: ChatTodoItem[];
  planState?: "open" | "building" | "cancelled" | "done";
  modePrompt?: {
    from?: string;
    to: string;
    reason?: string;
    status?: "pending" | "accepted" | "denied";
    approvalId?: string;
  };
  task?: {
    status?: string;
    name?: string;
  };
  /** Bots: which seatmate authored this message (team rooms: one agent per bot). */
  bot?: { id: string; name: string };
  /** Bots: a teammate (not the operator) wrote this user-role message — a handoff or DM. */
  fromBot?: { id: string; name: string };
  /** Bots: compact activity trail for this bot turn (commands, edits, browsing…). */
  steps?: ChatStep[];
  /** Bots: lifecycle of the turn that produced this message. */
  turn?: {
    status: "working" | "done" | "error" | "interrupted";
    reason?: string;
    startedAt?: number;
    endedAt?: number;
    /** Short live status while working ("thinking", "double-checking"). */
    phase?: string;
    /** The bot re-checked this work in a separate pass and it held up. */
    verified?: boolean;
  };
  /**
   * Bots: on a room's "Paused here" note, the turns that were waiting when the
   * turn budget ran out. Kept so they survive a restart until the operator's
   * next message settles them; emptied once they are resumed or dropped.
   */
  roomHeld?: Array<{
    botId: string;
    reason: string;
    fromBot?: { id: string; name: string };
    note?: string;
  }>;
  /** Bots: id of the message this one replies to. */
  replyTo?: string;
  /** Bots: bot ids the author addressed with @mentions. */
  mentions?: string[];
  /** Client-generated id echoed back so an optimistic bubble can be matched exactly. */
  clientId?: string;
  /**
   * Bots: system-authored marker rather than a typed message
   * ("verify" = double-check pass, "followup", "handoff", "error", "info").
   */
  note?: string;
};

/** One line of a bot's activity trail. */
export type ChatStep = BotStep;

/** Extra fields a caller may stamp on the user bubble a run posts. */
export type ChatUserMeta = Pick<ChatMsg, "fromBot" | "replyTo" | "mentions" | "clientId" | "note" | "files">;

export type ChatTab = {
  id: string;
  title: string;
  cwd: string;
  messages: ChatMsg[];
  model?: string;
  mode?: string;
  agentId?: string | null;
  /** 1.26: connector names the bot's agent session was last opened with. */
  botConnectorSig?: string;
  running?: boolean;
  updatedAt?: number;
  /**
   * Where the chat was created: "agent" = Home Agent, "work" = Work/Chat dock or an MCP job.
   * Missing on chats that predate the marker (treated as "legacy" by bulk clear).
   */
  origin?: "agent" | "work";
  /** Full transcript length. Set only on the copy sent to the client. */
  historyTotal?: number;
  /** Index of the first message included in this copy. */
  historyFrom?: number;
};

type Workspace = {
  tabs: ChatTab[];
  activeId: string | null;
};

type SendFn = (data: unknown) => void;

type AgentRunResult = {
  status?: string;
  result?: string;
  error?: { message?: string; code?: string };
  /** CLI TokenUsage from `run.wait()`, when the runtime reported it. */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
  /** CLI model selection (`{ id }` or a model id string). */
  model?: string | { id?: string };
};

type AgentRun = {
  id?: string;
  status?: string;
  stream: () => AsyncIterable<unknown>;
  wait: () => Promise<AgentRunResult>;
  cancel?: () => Promise<void> | void;
};

const workspaces = new Map<string, Workspace>();
const subscribers = new Map<string, Set<SendFn>>();
const running = new Map<string, AbortController>();
/**
 * Chats kept "running" by an orchestrator outside startRun — Bots team rooms,
 * where each member's agent runs in its own seat chat and the room transcript
 * itself never hosts a run.
 */
const externalRunning = new Set<string>();
/** Last stream activity per live run (bot stall watchdog). */
const runActivityAt = new Map<string, number>();
/** Live SDK Run handles — cancel must hit these even when AbortController races. */
const liveRuns = new Map<string, AgentRun>();
/** Last terminal run failure per chat (in-memory; for MCP job settle). */
const lastRunErrors = new Map<string, string>();
/** Cap-watchdog stop reason for a live chat; settle path reports this, not a cancel. */
const capStopReasons = new Map<string, string>();
/** Active run recursive phase (cross_check) — stamps streaming bubbles for that turn. */
const runRecursivePhase = new Map<string, "cross_check">();
/** Debounced disk flushes so mid-run deploys keep assistant/tool history. */
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const SAVE_DEBOUNCE_MS = 400;
const MAX_AGENT_ERROR_CHARS = 800;

function sessionKey(projectId: string, chatId: string): string {
  return `${projectId}::${chatId}`;
}

/** 1.27: who started a live bot run — used to tell a 24h unattended hold from a 560s live-chat wait. */
export type LiveRunMeta = {
  projectId: string;
  chatId: string;
  source?: string;
  sourceLabel?: string;
  cwd?: string;
  agentId?: string;
};
const liveRunMeta = new Map<string, LiveRunMeta>();

export function recordLiveRunMeta(projectId: string, chatId: string, meta: Omit<LiveRunMeta, "projectId" | "chatId">): void {
  const key = sessionKey(projectId, chatId);
  const prev = liveRunMeta.get(key);
  liveRunMeta.set(key, { ...prev, ...meta, projectId, chatId });
}

export function clearLiveRunMeta(projectId: string, chatId: string): void {
  liveRunMeta.delete(sessionKey(projectId, chatId));
}

export function lookupLiveRunForHook(q: { cwd?: string; agentId?: string }): LiveRunMeta | null {
  const cwd = String(q.cwd || "").trim();
  const agentId = String(q.agentId || "").trim();
  const rows = [...liveRunMeta.values()];
  if (agentId) {
    const hit = rows.find((r) => r.agentId && r.agentId === agentId);
    if (hit) return hit;
    for (const r of rows) {
      const tab = loadWorkspace(r.projectId).tabs.find((t) => t.id === r.chatId);
      if (tab?.agentId === agentId) return r;
    }
  }
  if (cwd) {
    const abs = cwd;
    const hits = rows.filter((r) => r.cwd && (abs === r.cwd || abs.startsWith(`${r.cwd}/`)));
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) return hits.sort((a, b) => (b.cwd || "").length - (a.cwd || "").length)[0]!;
  }
  return null;
}

/** Routines, triggers, workers and MCP starts are unattended; operator chats (source "web") are live. */
export function isUnattendedBotRun(meta: { source?: string; sourceLabel?: string; projectId?: string; chatId?: string } | null): boolean {
  if (!meta) return false;
  if (meta.projectId && meta.chatId) {
    try {
      // lazy: bot_workers imports cursor
      const { isBotWorkerChat } = require("./bot_workers") as { isBotWorkerChat: (p: string, c: string) => boolean };
      if (isBotWorkerChat(meta.projectId, meta.chatId)) return true;
    } catch {
      /* ignore */
    }
  }
  const src = String(meta.source || "").toLowerCase();
  if (src === "mcp" || src === "system") return true;
  const label = String(meta.sourceLabel || "");
  if (/routine|\bcron\b|^Trigger\b|Background worker|^MCP$/i.test(label)) return true;
  return false;
}

export function _resetLiveRunMetaForTests(): void {
  liveRunMeta.clear();
}

/** Live for the UI: an agent run on this chat, or an orchestrator holding it busy. */
function chatBusy(key: string): boolean {
  return running.has(key) || externalRunning.has(key);
}

/** True while an agent run is live on this exact chat (not orchestrator-held). */
export function isCursorChatRunning(projectId: string, chatId: string): boolean {
  return running.has(sessionKey(projectId, chatId));
}

/**
 * Mark a chat busy/idle on behalf of an orchestrator (Bots team rooms). Keeps
 * `tab.running` truthful across snapshots and reconnects; cleared on restart
 * because the set is in-memory only.
 */
export function setChatExternallyRunning(
  projectId: string,
  chatId: string,
  on: boolean,
): void {
  const key = sessionKey(projectId, chatId);
  if (on) externalRunning.add(key);
  else externalRunning.delete(key);
  const tab = loadWorkspace(projectId).tabs.find((t) => t.id === chatId);
  if (tab) tab.running = chatBusy(key);
}

/** Tools that legitimately block for a while call this so the stall watchdog stays quiet. */
export function touchCursorRunActivity(projectId: string, chatId: string): void {
  const key = sessionKey(projectId, chatId);
  if (running.has(key)) runActivityAt.set(key, Date.now());
}

/** Last stream/tool activity for a chat run, if the run is still live. */
export function getCursorRunActivityAt(projectId: string, chatId: string): number | undefined {
  const at = runActivityAt.get(sessionKey(projectId, chatId));
  return typeof at === "number" && at > 0 ? at : undefined;
}

export type CursorRunSettled = {
  projectId: string;
  chatId: string;
  outcome: "done" | "error" | "cancelled";
  error?: string;
  /** A queued follow-up prompt is about to start on this chat. */
  hasQueued: boolean;
};

const runSettledListeners = new Set<(info: CursorRunSettled) => void>();

/** Observe every finished chat run (Bots uses this for double-check passes and DM replies). */
export function onCursorRunSettled(cb: (info: CursorRunSettled) => void): () => void {
  runSettledListeners.add(cb);
  return () => {
    runSettledListeners.delete(cb);
  };
}

const holdSettleChats = new Set<string>();
function settleKey(projectId: string, chatId: string): string {
  return `${projectId}\0${chatId}`;
}

function emitRunSettled(info: CursorRunSettled): void {
  if (holdSettleChats.has(settleKey(info.projectId, info.chatId))) return;
  if (!info.hasQueued) clearLiveRunMeta(info.projectId, info.chatId);
  for (const cb of runSettledListeners) {
    try {
      cb(info);
    } catch (e) {
      appendTrace(
        "warn",
        `run-settled listener failed: ${e instanceof Error ? e.message : String(e)}`,
        "cursor",
      );
    }
  }
}

/**
 * How long a bot run may go without any stream activity before it is stopped,
 * so a wedged agent can never leave a bot chat "working" forever. Bot
 * workspaces only — a human-driven Agent chat keeps its existing behavior.
 */
function botStallMs(projectId: string): number {
  if (!isBotProjectId(projectId)) return 0;
  const raw = Number(process.env.HOMEBASE_BOT_STALL_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return 20 * 60_000;
}

/**
 * How long a Cursor job (Factory step, MCP handoff) may go without stream
 * activity before it is stopped. These runs sit on a normal project, so the
 * bot watchdog does not apply, and the job watcher has no deadline. A wedged
 * agent would otherwise stay "running" until Home Base restarts.
 * `HOMEBASE_JOB_STALL_MS=0` disables it. Default 20 min.
 */
export function jobStallMs(jobId: string | undefined): number {
  if (!String(jobId || "").trim()) return 0;
  const raw = Number(process.env.HOMEBASE_JOB_STALL_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return 20 * 60_000;
}

/**
 * Stall limit for this run. Bot workspaces keep the bot limit, including when
 * a bot run carries a job id. Any other project uses the job limit only when
 * this run is a Cursor job.
 */
export function cursorRunStallMs(projectId: string, jobId?: string): number {
  if (isBotProjectId(projectId)) return botStallMs(projectId);
  return jobStallMs(jobId);
}

/**
 * How long a bot chat waits for the first stream token before it stops and
 * shows an error. Human Agent chats keep the long stall watchdog only.
 * `HOMEBASE_BOT_FIRST_TOKEN_MS=0` disables it. Default 60s.
 */
/**
 * A tool call that is still running (a test suite, a build) streams nothing, so
 * while one is in flight the stall watchdog waits up to this long instead.
 * `HOMEBASE_BOT_TOOL_STALL_MS` overrides it. Default 60 min.
 */
export function botToolStallMs(): number {
  const raw = Number(process.env.HOMEBASE_BOT_TOOL_STALL_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return 60 * 60_000;
}

/** How long a bot run may stay quiet: longer while a tool call is running. */
export function botRunIdleLimitMs(opts: {
  stallMs: number;
  toolsInFlight: number;
  toolStallMs: number;
}): number {
  return opts.toolsInFlight > 0 ? Math.max(opts.stallMs, opts.toolStallMs) : opts.stallMs;
}

/** True when a bot run has been quiet past its limit (see botRunIdleLimitMs). */
export function botRunIdleTooLong(opts: {
  now: number;
  lastActivityAt: number;
  stallMs: number;
  toolsInFlight: number;
  toolStallMs: number;
}): boolean {
  return opts.now - opts.lastActivityAt >= botRunIdleLimitMs(opts);
}

/** Tracks which tool calls of a run have started and not yet completed. */
export function noteToolCallUpdate(inFlight: Set<string>, update: unknown): void {
  if (!update || typeof update !== "object") return;
  const e = update as Record<string, unknown>;
  const callId = typeof e.callId === "string" ? e.callId : "";
  if (!callId) return;
  if (e.type === "tool-call-started" || e.type === "partial-tool-call") inFlight.add(callId);
  else if (e.type === "tool-call-completed") inFlight.delete(callId);
}

export function botFirstTokenMs(projectId: string): number {
  if (!isBotProjectId(projectId)) return 0;
  const raw = Number(process.env.HOMEBASE_BOT_FIRST_TOKEN_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return 60_000;
}

export function botFirstTokenTimeoutMessage(ms: number): string {
  return (
    `No reply arrived within ${formatLimit(ms)} — the agent stream produced no tokens, ` +
    `so this chat was stopped instead of hanging. Send again to retry.`
  );
}

function firstTokenTimeoutInfo(ms: number, ref: string): AgentErrorInfo {
  return classifyAgentError(
    {
      hbSource: "timeout",
      hbTimer: "bot first-token timer",
      hbLimitMs: ms,
      hbReason: botFirstTokenTimeoutMessage(ms),
    },
    { ref },
  );
}

/** Say how many automatic attempts were made before giving up. */
function withAttemptCount(info: AgentErrorInfo, attempts: number): AgentErrorInfo {
  if (attempts <= 1) return info;
  const reason = info.reason.replace(/[.!?…]$/, "");
  return { ...info, reason: `${reason}; gave up after ${attempts} attempts` };
}

/** Wait `ms`, returning early when the run is stopped. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Trim agent/CLI error text for job status + webhooks (no secrets). */
export function trimAgentError(raw: unknown, max = MAX_AGENT_ERROR_CHARS): string {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(
    /(CURSOR_API_KEY|api[_-]?key|authorization|bearer|token)\s*[=:]\s*\S+/gi,
    "$1=***",
  );
  s = s.replace(/\bkey_[a-zA-Z0-9_-]{12,}\b/g, "key_***");
  // Fine-grained (`grok_`) and legacy (`crsr_`) Cursor personal API keys.
  s = s.replace(/\bgrok_[a-zA-Z0-9_-]{12,}\b/g, "grok_***");
  s = s.replace(/\bcrsr_[a-zA-Z0-9_-]{12,}\b/g, "crsr_***");
  s = s.replace(/\bsk-[a-zA-Z0-9_-]{10,}\b/g, "sk-***");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._\-+/=]{12,}/gi, "Bearer ***");
  if (s.length > max) s = `${s.slice(0, max - 1).trimEnd()}…`;
  return s;
}

/** Parse `agent --list-models` / `agent models` text into `{ id, displayName }`. */
export function parseAgentModelsCliEntries(
  text: string,
): Array<{ id: string; displayName: string }> {
  const out = new Map<string, string>();
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^available models/i.test(trimmed)) continue;
    const m = trimmed.match(/^([a-zA-Z0-9][a-zA-Z0-9._-]*)\s+-\s+(.*)$/);
    if (!m?.[1] || out.has(m[1])) continue;
    const name = (m[2] || "")
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/\s*\((current|default)[^)]*\)\s*$/i, "")
      .trim();
    out.set(m[1], name || m[1]);
  }
  return [...out].map(([id, displayName]) => ({ id, displayName }));
}

/** Parse `agent --list-models` / `agent models` text into model ids. */
export function parseAgentModelsCliOutput(text: string): string[] {
  return parseAgentModelsCliEntries(text).map((e) => e.id);
}

function modelIdsFromListItems(models: unknown[]): string[] {
  const ids: string[] = [];
  for (const item of models) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = o.id != null ? String(o.id).trim() : o.model != null ? String(o.model).trim() : "";
    if (id) ids.push(id);
    const aliases = o.aliases;
    if (Array.isArray(aliases)) {
      for (const a of aliases) {
        const s = String(a || "").trim();
        if (s) ids.push(s);
      }
    }
  }
  return [...new Set(ids)];
}

/** Every id `listModels()` accepts: picker rows, their aliases, and unlisted CLI ids. */
export function listedModelIds(listed: Record<string, unknown>): string[] {
  const models = Array.isArray(listed.models) ? (listed.models as unknown[]) : [];
  const extra = Array.isArray(listed.extraIds) ? listed.extraIds.map(String) : [];
  return [...new Set([...modelIdsFromListItems(models), ...extra])];
}

function listModelsFromCli(): Array<{ id: string; displayName: string; description?: string }> {
  const bins = ["agent", "cursor-agent"];
  const argSets = [["--list-models"], ["models"]] as const;
  for (const bin of bins) {
    for (const args of argSets) {
      try {
        const r = spawnSync(bin, [...args], {
          encoding: "utf8",
          timeout: 20_000,
          env: process.env,
        });
        if (r.status !== 0) continue;
        const entries = parseAgentModelsCliEntries(
          `${r.stdout || ""}\n${r.stderr || ""}`,
        );
        if (!entries.length) continue;
        return entries.map(({ id, displayName }) => ({
          id,
          displayName,
          description: id === "auto" ? "Auto model routing" : undefined,
        }));
      } catch {
        /* try next */
      }
    }
  }
  return [];
}

export function getLastCursorRunError(
  projectId: string,
  chatId: string,
): string | undefined {
  return lastRunErrors.get(sessionKey(projectId, chatId));
}

function setLastCursorRunError(key: string, message: string): void {
  const trimmed = trimAgentError(message);
  if (trimmed) lastRunErrors.set(key, trimmed);
  else lastRunErrors.delete(key);
}

function clearLastCursorRunError(key: string): void {
  lastRunErrors.delete(key);
}

/** Test-only: clear in-memory run errors between cases. */
export function _resetCursorRunErrorsForTests(): void {
  lastRunErrors.clear();
  capStopReasons.clear();
}

export function noteSdkWorkerCapStop(projectId: string, chatId: string, reason: string): void {
  const key = sessionKey(projectId, chatId);
  const text = String(reason || "").trim();
  if (!text) return;
  capStopReasons.set(key, text);
  const ac = running.get(key);
  if (ac && !ac.signal.aborted) ac.abort();
}

export function peekSdkWorkerCapStop(projectId: string, chatId: string): string | undefined {
  return capStopReasons.get(sessionKey(projectId, chatId));
}

/** Watchdog kill: fail the live chat with a plain reason. Does not stop homebased. */
export async function handleSdkWorkerCapKill(info: SdkWorkerKillInfo): Promise<void> {
  let projectId = info.projectId;
  let chatId = info.chatId;
  if ((!projectId || !chatId) && info.cwd) {
    const hit = lookupLiveRunForHook({ cwd: info.cwd });
    if (hit) {
      projectId = hit.projectId;
      chatId = hit.chatId;
    }
  }
  if (!projectId || !chatId) {
    const bind = lookupSdkWorkerBind(info.pid);
    projectId = bind?.projectId;
    chatId = bind?.chatId;
  }
  if (projectId && chatId) noteSdkWorkerCapStop(projectId, chatId, info.reason);
}

export function formatUnknownModelError(
  model: string,
  knownIds: string[],
): string {
  const sample = knownIds.slice(0, 24).join(", ");
  const more = knownIds.length > 24 ? ` (+${knownIds.length - 24} more)` : "";
  return (
    `Unknown Cursor model "${model}". ` +
    (sample
      ? `Valid ids include: ${sample}${more}. `
      : "") +
    `Use "auto" for automatic routing.`
  );
}

/**
 * Reject unknown model ids when a catalog is available. "auto" always passes.
 * If listing fails / returns empty, validation is skipped (runtime empty-output
 * / exit checks still apply).
 */
export async function assertKnownCursorModel(model: string): Promise<void> {
  const id = String(model || "").trim();
  if (!id || id === "auto") return;
  const ids = listedModelIds(await listModels());
  if (!ids.length) return;
  if (!ids.includes("auto")) ids.unshift("auto");
  if (ids.includes(id)) return;
  throw new Error(formatUnknownModelError(id, ids));
}

function chatPath(projectId: string): string {
  return join(RUNTIME_DIR, "chats", `${projectId}.json`);
}

/** Align persisted tab.running with in-memory AbortControllers (clears stale busy after restart). */
function reconcileTabRunning(projectId: string, ws: Workspace): boolean {
  let changed = false;
  for (const tab of ws.tabs) {
    const live = chatBusy(sessionKey(projectId, tab.id));
    if (!!tab.running !== live) {
      tab.running = live;
      changed = true;
    }
  }
  return changed;
}

function loadWorkspace(projectId: string): Workspace {
  if (workspaces.has(projectId)) return workspaces.get(projectId)!;
  ensureRuntimeDirs();
  mkdirSync(join(RUNTIME_DIR, "chats"), { recursive: true });
  let ws: Workspace = { tabs: [], activeId: null };
  const path = chatPath(projectId);
  let fileBytes = 0;
  if (existsSync(path)) {
    try {
      fileBytes = statSync(path).size;
    } catch {
      fileBytes = 0;
    }
    try {
      ws = JSON.parse(readFileSync(path, "utf8")) as Workspace;
    } catch {
      /* empty */
    }
  }
  if (!Array.isArray(ws.tabs)) ws.tabs = [];
  if (fileBytes >= COMPACT_FILE_BYTES) {
    try {
      if (compactWorkspace(ws)) {
        saveWorkspaceNow(projectId, ws);
        appendTrace(
          "info",
          `chat compact ${projectId} ${fileBytes} bytes → ${statSync(chatPath(projectId)).size}`,
          "cursor",
        );
      }
    } catch (e) {
      appendTrace(
        "warn",
        `chat compact ${projectId} failed: ${e instanceof Error ? e.message : String(e)}`,
        "cursor",
      );
    }
  }
  // Disk may still say running after a crash/restart — no live controllers yet.
  let dirty = reconcileTabRunning(projectId, ws);
  // Also clear tool/task bubbles left "running" when the chat itself is idle
  // (classic post-crash / locking-protocol hang left overnight).
  for (const tab of ws.tabs) {
    if (tab.running) continue;
    if (!Array.isArray(tab.messages)) tab.messages = [];
    const before = JSON.stringify(
      tab.messages.map((m) => [m.streaming, m.tool?.status, m.task?.status]),
    );
    finalizeInterruptedTools(tab, "error");
    const after = JSON.stringify(
      tab.messages.map((m) => [m.streaming, m.tool?.status, m.task?.status]),
    );
    if (before !== after) dirty = true;
  }
  if (dirty) {
    try {
      saveWorkspaceNow(projectId, ws);
    } catch {
      /* ignore */
    }
  }
  workspaces.set(projectId, ws);
  return ws;
}

function saveWorkspaceNow(projectId: string, ws?: Workspace): void {
  const data = ws || loadWorkspace(projectId);
  scrubBotTranscriptSecrets(projectId, data);
  mkdirSync(join(RUNTIME_DIR, "chats"), { recursive: true });
  const path = chatPath(projectId);
  const tmp = `${path}.${process.pid}.tmp`;
  // Compact JSON — chats can grow large; pretty-print only slows I/O.
  writeFileSync(tmp, JSON.stringify(data) + "\n");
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
  // chmod 0600 clears the ACL mask, which locks the seat user out of a
  // default ACL that otherwise grants them access. Restore the mask.
  try {
    spawnSync("setfacl", ["-m", "m::rwx", path], { encoding: "utf8" });
  } catch {
    /* setfacl optional */
  }
}

/**
 * 1.26: a bot can echo an injected secret (e.g. `env` in a shell). Scrub its
 * values from the transcript in memory before every write so neither the
 * chat file nor later history/wire reads carry them.
 */
let botSecretScrubber:
  | { findBot: (projectId: string) => { id: string } | null; scrub: (botId: string, v: unknown) => boolean }
  | null = null;
export function _setBotSecretScrubberForTests(s: typeof botSecretScrubber): void {
  botSecretScrubber = s;
}
type BotSecretsMod = typeof import("./bot_secrets");
// Static import: live-stream scrubbing must work from the very first frame.
let botSecretsMod: BotSecretsMod | null = botSecretsStatic;
let findBotForSecrets: ((projectId: string) => { id: string } | null) | null = null;
const botIdByProject = new Map<string, { botId: string; at: number }>();
const BOT_ID_CACHE_MS = 5_000;
const botSecretsReady = (async () => {
  try {
    const [{ findBotByProjectId }, mod] = await Promise.all([import("./bots"), import("./bot_secrets")]);
    botSecretsMod = mod;
    findBotForSecrets = findBotByProjectId;
    botSecretScrubber ||= { findBot: findBotByProjectId, scrub: mod.scrubBotSecretsDeep };
  } catch {
    /* bots optional */
  }
})();
/** Tests: wait until live-stream scrubbing is wired. */
export function _botSecretsReadyForTests(): Promise<void> {
  return botSecretsReady;
}

/** Bot id + its injected secret entries when this project's stream must be scrubbed. */
function streamSecretsFor(projectId: string): { botId: string; entries: import("./bot_secrets").SecretEntry[] } | null {
  if (!String(projectId || "").startsWith("hb-bot-") || !botSecretsMod) return null;
  if (!findBotForSecrets) {
    // Bot lookup not wired yet: scrub with every bot's injected values (safe superset).
    const all = botSecretsMod.allInjectedSecretEntries();
    return all.length ? { botId: "", entries: all } : null;
  }
  // Only positive hits are cached: a bot's chat can broadcast before its
  // profile row is written (create), so a miss must be retried next time.
  // (Short TTL so a deleted/recreated or renamed bot is picked up quickly.)
  const hit = botIdByProject.get(projectId);
  let botId = hit && Date.now() - hit.at < BOT_ID_CACHE_MS ? hit.botId : null;
  if (!botId) {
    try {
      botId = findBotForSecrets(projectId)?.id || null;
    } catch {
      botId = null;
    }
    if (botId) botIdByProject.set(projectId, { botId, at: Date.now() });
    else botIdByProject.delete(projectId);
  }
  if (!botId) return null;
  const entries = botSecretsMod.botSecretEntries(botId);
  return entries.length ? { botId, entries } : null;
}

/** Deep-scrub an outbound payload for a bot project (no-op otherwise). */
function scrubOutbound<T>(projectId: string, payload: T): T {
  const s = streamSecretsFor(projectId);
  if (!s || !botSecretsMod) return payload;
  try {
    return botSecretsMod.scrubPayloadWith(s.entries, payload);
  } catch {
    return payload;
  }
}

/** Per-stream (bubble / shell call) chunk scrubbers so split secrets never leak. */
const streamScrubbers = new Map<string, import("./bot_secrets").SecretStreamScrubber>();
function scrubChunk(projectId: string, streamKey: string, chunk: string): string {
  const s = streamSecretsFor(projectId);
  if (!s || !botSecretsMod) return chunk;
  const k = `${projectId}\u0000${streamKey}`;
  let sc = streamScrubbers.get(k);
  if (!sc) {
    sc = new botSecretsMod.SecretStreamScrubber(s.entries);
    streamScrubbers.set(k, sc);
    if (streamScrubbers.size > 500) streamScrubbers.delete(streamScrubbers.keys().next().value!);
  }
  return sc.push(chunk);
}
function scrubText(projectId: string, text: string, snapshot = false): string {
  const s = streamSecretsFor(projectId);
  if (!s || !botSecretsMod) return text;
  if (snapshot) return botSecretsMod.scrubSnapshot(text, s.entries);
  return botSecretsMod.scrubPayloadWith(s.entries, text);
}
function dropStreamScrubbers(projectId: string): void {
  const prefix = `${projectId}\u0000`;
  for (const k of [...streamScrubbers.keys()]) if (k.startsWith(prefix)) streamScrubbers.delete(k);
}

export function scrubBotTranscriptSecrets(projectId: string, ws: unknown): boolean {
  if (!String(projectId || "").startsWith("hb-bot-") || !botSecretScrubber) return false;
  try {
    const bot = botSecretScrubber.findBot(projectId);
    return bot ? botSecretScrubber.scrub(bot.id, ws) : false;
  } catch {
    return false;
  }
}

/** Immediate durable write (cancels a pending debounce for this project). */
export function saveWorkspace(projectId: string): void {
  const pending = saveTimers.get(projectId);
  if (pending) {
    clearTimeout(pending);
    saveTimers.delete(projectId);
  }
  saveWorkspaceNow(projectId);
}

/**
 * Queue a durable write. Streaming tokens call this often; we coalesce so a
 * --deploy / SIGTERM mid-run still leaves assistant/thinking/tool bubbles on disk
 * (not only the user prompt that was flushed at send time).
 */
function scheduleSaveWorkspace(projectId: string): void {
  if (saveTimers.has(projectId)) return;
  saveTimers.set(
    projectId,
    setTimeout(() => {
      saveTimers.delete(projectId);
      try {
        saveWorkspaceNow(projectId);
      } catch {
        /* ignore */
      }
    }, SAVE_DEBOUNCE_MS),
  );
}

/**
 * Forget every in-memory chat workspace (used after the chat files on disk are wiped, e.g.
 * Settings → Reset data). Without this the cached tabs keep being listed and the next debounced
 * or shutdown save writes them straight back to disk. Live runs are aborted first.
 */
export function dropAllChatState(): { dropped: number } {
  let dropped = 0;
  for (const [projectId, ws] of workspaces) {
    for (const tab of ws.tabs) {
      const ac = running.get(sessionKey(projectId, tab.id));
      if (ac) {
        try {
          ac.abort();
        } catch {
          /* ignore */
        }
      }
      promptQueues.delete(sessionKey(projectId, tab.id));
      dropped += 1;
    }
  }
  for (const [projectId, timer] of saveTimers) {
    clearTimeout(timer);
    saveTimers.delete(projectId);
  }
  const ids = [...workspaces.keys()];
  workspaces.clear();
  for (const projectId of ids) {
    try {
      broadcast(projectId, workspacePayload(projectId, loadWorkspace(projectId)));
    } catch {
      /* ignore */
    }
  }
  return { dropped };
}

/** Flush every in-memory chat workspace — call on SIGTERM/SIGINT before exit. */
export function flushAllChatWorkspaces(): void {
  for (const [projectId, timer] of saveTimers) {
    clearTimeout(timer);
    saveTimers.delete(projectId);
  }
  for (const projectId of workspaces.keys()) {
    try {
      saveWorkspaceNow(projectId);
    } catch {
      /* ignore */
    }
  }
}

function loadAgentIds(): Record<string, string> {
  if (!existsSync(AGENTS_PATH)) return {};
  try {
    return JSON.parse(readFileSync(AGENTS_PATH, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

function saveAgentIds(data: Record<string, string>): void {
  ensureRuntimeDirs();
  writeFileSync(AGENTS_PATH, JSON.stringify(data) + "\n");
}

/** Historical keys used `project:chat`; current uses `project::chat`. */
function agentMapKeys(projectId: string, chatId: string): string[] {
  return [`${projectId}::${chatId}`, `${projectId}:${chatId}`];
}

function unmapAgentId(projectId: string, chatId: string): string | null {
  const ids = loadAgentIds();
  let agentId: string | null = null;
  let dirty = false;
  for (const k of agentMapKeys(projectId, chatId)) {
    const v = ids[k];
    if (!v) continue;
    if (!agentId) agentId = v;
    delete ids[k];
    dirty = true;
  }
  if (dirty) saveAgentIds(ids);
  return agentId;
}

/** Drop every agents.json key belonging to a project (current + legacy separators). */
function stripAgentIdsForProject(projectId: string): number {
  const ids = loadAgentIds();
  let n = 0;
  for (const k of Object.keys(ids)) {
    if (k.startsWith(`${projectId}::`) || k.startsWith(`${projectId}:`)) {
      delete ids[k];
      n += 1;
    }
  }
  if (n) saveAgentIds(ids);
  return n;
}

function resolveChatCwd(projectId: string, tabCwd?: string | null): string {
  const project = loadProjects().get(projectId);
  const raw = (tabCwd || "").trim();
  if (!raw) return project?.path || process.cwd();
  if (raw.startsWith("/")) return raw;
  return project?.path ? join(project.path, raw) : raw;
}

const AGENT_CLEANUP_MS = 8_000;
/** After Stop: do not hang forever waiting for hung Task/subagent wait(). */
const CANCEL_SETTLE_MS = 2_500;
/** Cap SDK cancel/listRuns so Stop ack stays snappy. */
const CANCEL_SDK_MS = 2_000;

/** Race a promise against a timeout (resolves fallback — never rejects on timer). */
export async function raceTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T | (() => T),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          resolve(typeof fallback === "function" ? (fallback as () => T)() : fallback);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * After abort+cancel, wait for run.wait() but never block the chat lock forever
 * (hung Task / subagent was leaving UI on "stopping…" indefinitely).
 */
export async function settleCancelledRun(
  waitPromise: Promise<AgentRunResult>,
  settleMs = CANCEL_SETTLE_MS,
): Promise<AgentRunResult> {
  return raceTimeout(
    waitPromise.catch(() => ({ status: "cancelled" as const })),
    settleMs,
    { status: "cancelled" as const },
  );
}

/** Best-effort SDK cleanup — never block the delete response. */
async function disposeAgentBackground(agentId: string, cwd: string): Promise<void> {
  if (!agentId) return;
  const work = async () => {
    try {
      await clearStuckAgentRuns(agentId, cwd);
    } catch {
      /* ignore */
    }
    try {
      const { Agent } = await import("@cursor/sdk");
      if (typeof Agent.delete === "function") {
        await Agent.delete(agentId, { runtime: "local", cwd } as never);
      }
    } catch {
      /* local delete may be unsupported — ignore */
    }
  };
  await Promise.race([
    work(),
    new Promise<void>((resolve) => setTimeout(resolve, AGENT_CLEANUP_MS)),
  ]);
}

export type ChatSummary = {
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  running: boolean;
  messageCount: number;
  model?: string;
  mode?: string;
  recent: Array<{
    role: string;
    streaming?: boolean;
    text?: string;
    tool?: {
      name?: string;
      status?: string;
      detail?: string;
      path?: string;
      command?: string;
    };
    file?: { path?: string; action?: string };
    task?: { status?: string; name?: string };
  }>;
};

function slimRecentMessages(messages: ChatMsg[] | undefined): ChatSummary["recent"] {
  const src = messages || [];
  const start = Math.max(0, src.length - 24);
  const out: ChatSummary["recent"] = [];
  for (let i = start; i < src.length; i++) {
    const m = src[i]!;
    const row: ChatSummary["recent"][number] = { role: m.role };
    if (m.streaming) row.streaming = true;
    if (m.text) row.text = m.text.length > 160 ? `${m.text.slice(0, 160)}…` : m.text;
    if (m.tool) {
      row.tool = {
        name: m.tool.name,
        status: m.tool.status,
        detail: m.tool.detail
          ? m.tool.detail.length > 80
            ? `${m.tool.detail.slice(0, 80)}…`
            : m.tool.detail
          : undefined,
        path: m.tool.path,
        command: m.tool.command
          ? m.tool.command.length > 80
            ? `${m.tool.command.slice(0, 80)}…`
            : m.tool.command
          : undefined,
      };
    }
    if (m.file) row.file = { path: m.file.path, action: m.file.action };
    if (m.task) row.task = { status: m.task.status, name: m.task.name };
    out.push(row);
  }
  return out;
}

export function getWorkspace(projectId: string): Workspace {
  return loadWorkspace(projectId);
}

/** Lean chat list for Home Agent — no full message bodies / images. */
export function listChatSummaries(projectId: string): {
  configured: boolean;
  activeId: string | null;
  chats: ChatSummary[];
} {
  const ws = loadWorkspace(projectId);
  return {
    configured: cursorConfigured(),
    activeId: ws.activeId,
    chats: ws.tabs.map((tab) => ({
      id: tab.id,
      title: tab.title || "Chat",
      cwd: tab.cwd || "",
      updatedAt: tab.updatedAt || 0,
      running: chatBusy(sessionKey(projectId, tab.id)),
      messageCount: tab.messages?.length || 0,
      ...(tab.model ? { model: tab.model } : {}),
      ...(tab.mode ? { mode: tab.mode } : {}),
      recent: slimRecentMessages(tab.messages),
    })),
  };
}

export function createChat(
  projectId: string,
  opts: {
    title?: string;
    cwd?: string;
    origin?: "agent" | "work";
    /** A bot's private team-room session: hidden from clients from the first event. */
    seat?: boolean;
  } = {},
): ChatTab {
  const ws = loadWorkspace(projectId);
  const tab: ChatTab = {
    id: randomBytes(8).toString("hex"),
    title: String(opts.title || "New chat"),
    cwd: String(opts.cwd || ""),
    messages: [],
    mode: "agent",
    running: false,
    updatedAt: Date.now(),
  };
  if (opts.origin === "agent" || opts.origin === "work") tab.origin = opts.origin;
  ws.tabs.push(tab);
  if (opts.seat) {
    markSeatChat(projectId, tab.id);
  } else {
    // A seat never becomes the project's selected chat.
    ws.activeId = tab.id;
  }
  saveWorkspace(projectId);
  broadcast(projectId, { type: "tab", tab });
  broadcast(projectId, workspacePayload(projectId, ws));
  return tab;
}

export type ChatClearRow = {
  id: string;
  title: string;
  origin: "agent" | "work" | "legacy";
  /** A Cursor run is live for this chat right now. */
  running: boolean;
  /** Last message or tab update, epoch ms. 0 if unknown. */
  updatedAt: number;
  /** This workspace's selected tab (`activeId`). */
  open: boolean;
};

/**
 * Every workspace id that holds chats: in-memory plus `chats/<id>.json` on disk. Includes ids that
 * are no longer registered projects, so bulk clear can reach chats of removed workspaces.
 */
export function listChatWorkspaceIds(): string[] {
  const ids = new Set<string>(workspaces.keys());
  const dir = join(RUNTIME_DIR, "chats");
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      if (id && !id.includes(".")) ids.add(id);
    }
  } catch {
    /* no chats dir yet */
  }
  return [...ids];
}

/** Minimal per-chat facts for bulk clear (no message bodies). */
export function listChatsForClear(projectId: string): ChatClearRow[] {
  const ws = loadWorkspace(projectId);
  return ws.tabs.map((t) => ({
    id: t.id,
    title: t.title || "Chat",
    origin: t.origin === "agent" || t.origin === "work" ? t.origin : "legacy",
    running: chatBusy(sessionKey(projectId, t.id)),
    updatedAt: t.updatedAt || 0,
    open: !!ws.activeId && t.id === ws.activeId,
  }));
}

/**
 * Fast chat delete: persist + ack immediately; SDK agent cleanup is background.
 */
export function deleteChat(
  projectId: string,
  chatId: string,
): { ok: boolean; deleted: boolean; activeId: string | null } {
  const id = String(chatId || "").trim();
  if (!id) return { ok: false, deleted: false, activeId: loadWorkspace(projectId).activeId };

  const ws = loadWorkspace(projectId);
  const tab = ws.tabs.find((t) => t.id === id);
  const key = sessionKey(projectId, id);
  const mappedId = unmapAgentId(projectId, id);
  const agentId = (tab?.agentId || mappedId || "").trim() || null;
  const cwd = resolveChatCwd(projectId, tab?.cwd);

  // Sync abort so the chat unlocks immediately.
  const ac = running.get(key);
  if (ac) {
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
  }
  promptQueues.delete(key);

  let deleted = false;
  if (tab) {
    ws.tabs = ws.tabs.filter((t) => t.id !== id);
    if (ws.activeId === id) ws.activeId = ws.tabs[0]?.id || null;
    saveWorkspace(projectId);
    deleted = true;
  }

  const activeId = ws.activeId;
  broadcast(projectId, { type: "deleted", chatId: id, activeId, deleted });
  // Keep open Chat panels in sync without waiting for SDK cleanup.
  if (deleted) broadcast(projectId, workspacePayload(projectId, ws));

  void (async () => {
    const live = liveRuns.get(key);
    liveRuns.delete(key);
    running.delete(key);
    if (live?.cancel) {
      try {
        await live.cancel();
      } catch {
        /* ignore */
      }
    }
    if (agentId) await disposeAgentBackground(agentId, cwd);
  })();

  return { ok: true, deleted, activeId };
}

/**
 * Clear message history for one chat tab without deleting the tab (bots/groups keep
 * primaryChatId / chatId). Aborts a live run and drops the SDK agent mapping.
 */
export function clearChatHistory(
  projectId: string,
  chatId: string,
): { ok: boolean; found: boolean; messagesCleared: number } {
  const id = String(chatId || "").trim();
  if (!id) return { ok: false, found: false, messagesCleared: 0 };

  const ws = loadWorkspace(projectId);
  const tab = ws.tabs.find((t) => t.id === id);
  if (!tab) return { ok: false, found: false, messagesCleared: 0 };

  const key = sessionKey(projectId, id);
  const mappedId = unmapAgentId(projectId, id);
  const agentId = (tab.agentId || mappedId || "").trim() || null;
  const cwd = resolveChatCwd(projectId, tab.cwd);
  const messagesCleared = Array.isArray(tab.messages) ? tab.messages.length : 0;

  const ac = running.get(key);
  if (ac) {
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
  }
  promptQueues.delete(key);

  tab.messages = [];
  tab.agentId = null;
  tab.running = false;
  tab.updatedAt = Date.now();
  saveWorkspace(projectId);

  broadcast(projectId, { type: "tab", tab });
  broadcast(projectId, { type: "history", chatId: id, messages: [], total: 0, done: true });
  broadcast(projectId, workspacePayload(projectId, ws));

  void (async () => {
    const live = liveRuns.get(key);
    liveRuns.delete(key);
    running.delete(key);
    if (live?.cancel) {
      try {
        await live.cancel();
      } catch {
        /* ignore */
      }
    }
    if (agentId) await disposeAgentBackground(agentId, cwd);
  })();

  return { ok: true, found: true, messagesCleared };
}

/**
 * Wipe chat workspace state for a removed project: tabs/agents, disk file, subscribers.
 * Does not touch the app repo on disk. Safe to call when nothing exists yet.
 */
export function purgeProjectWorkspace(projectId: string): {
  chatsDeleted: number;
  agentsUnmapped: number;
} {
  const id = String(projectId || "").trim();
  if (!id) return { chatsDeleted: 0, agentsUnmapped: 0 };

  const pending = saveTimers.get(id);
  if (pending) {
    clearTimeout(pending);
    saveTimers.delete(id);
  }

  // Prefer per-chat delete so live runs abort and SDK agents dispose in background.
  let chatsDeleted = 0;
  if (workspaces.has(id) || existsSync(chatPath(id))) {
    const ws = loadWorkspace(id);
    for (const tab of [...ws.tabs]) {
      if (deleteChat(id, tab.id).deleted) chatsDeleted += 1;
    }
  }

  const agentsUnmapped = stripAgentIdsForProject(id);

  workspaces.delete(id);
  subscribers.delete(id);
  try {
    const path = chatPath(id);
    if (existsSync(path)) unlinkSync(path);
  } catch {
    /* ignore */
  }

  return { chatsDeleted, agentsUnmapped };
}

export function cursorConfigured(): boolean {
  if (cursorApiKeyConfigured()) {
    const k = loadCursorApiKey();
    if (k && !(process.env.CURSOR_API_KEY || "").trim()) {
      process.env.CURSOR_API_KEY = k;
    }
    return Boolean(k || (process.env.CURSOR_API_KEY || "").trim());
  }
  return Boolean((process.env.CURSOR_API_KEY || "").trim());
}

export function defaultModel(): string {
  return (process.env.CURSOR_MODEL || "composer-2.5").trim() || "composer-2.5";
}

type ListedModel = {
  id: string;
  displayName: string;
  description?: string;
  aliases?: string[];
  parameters?: Array<{
    id: string;
    displayName?: string;
    values: Array<{ value: string; displayName?: string }>;
  }>;
  variants?: Array<{
    params: Array<{ id: string; value: string }>;
    displayName: string;
    description?: string;
    isDefault?: boolean;
    isMaxMode?: boolean;
  }>;
};

/**
 * The SDK's model catalog only — ids with their tunable parameters (effort,
 * context…). Unlike listModels() this never shells out to the CLI, so it is
 * safe on a hot path: it cannot block the event loop.
 */
export async function listSdkModelCatalog(): Promise<
  Array<Pick<ListedModel, "id" | "parameters">>
> {
  if (!cursorConfigured()) return [];
  const { Cursor } = await import("@cursor/sdk");
  const apiKey = loadCursorApiKey() || (process.env.CURSOR_API_KEY || "").trim();
  const listed = await Cursor.models.list(apiKey ? { apiKey } : undefined);
  if (!Array.isArray(listed)) return [];
  const out: Array<Pick<ListedModel, "id" | "parameters">> = [];
  for (const m of listed) {
    if (!m || typeof m !== "object") continue;
    const item = m as ListedModel;
    if (!item.id) continue;
    out.push({ id: String(item.id), parameters: item.parameters });
  }
  return out;
}

export async function listModels(): Promise<Record<string, unknown>> {
  const configured = cursorConfigured();
  if (!configured) {
    return {
      configured: false,
      default: defaultModel(),
      models: [],
      error: "Cursor API key not set — add it in Settings or onboarding",
    };
  }
  const byId = new Map<string, ListedModel>();
  const aliasOwner = new Map<string, string>();
  const add = (
    id: string,
    displayName?: string,
    description?: string,
    extra?: Pick<ListedModel, "parameters" | "variants">,
  ) => {
    const key = String(id || "").trim();
    if (!key || aliasOwner.has(key)) return;
    const existing = byId.get(key);
    if (existing) {
      // Prefer richer catalog metadata when a later source has parameters.
      if (!existing.parameters?.length && extra?.parameters?.length) existing.parameters = extra.parameters;
      if (!existing.variants?.length && extra?.variants?.length) existing.variants = extra.variants;
      if (!existing.description && description) existing.description = description;
      return;
    }
    byId.set(key, {
      id: key,
      displayName: String(displayName || key).trim() || key,
      ...(description ? { description } : {}),
      ...(extra?.parameters?.length ? { parameters: extra.parameters } : {}),
      ...(extra?.variants?.length ? { variants: extra.variants } : {}),
    });
  };
  add("auto", "Auto", "Auto model routing");
  // Aliases ("opus-5-5", "opus-latest") and CLI variant ids ("claude-opus-5-5-high")
  // stay valid for runs/validation but must not become extra picker rows —
  // the base model's parameters already expose effort/fast/context.
  const addAlias = (ownerId: string, alias: string) => {
    const a = String(alias || "").trim();
    if (!a || a === ownerId || byId.has(a) || aliasOwner.has(a)) return;
    aliasOwner.set(a, ownerId);
    const owner = byId.get(ownerId);
    if (owner) owner.aliases = [...(owner.aliases || []), a];
  };

  try {
    const { Cursor } = await import("@cursor/sdk");
    const apiKey = loadCursorApiKey() || (process.env.CURSOR_API_KEY || "").trim();
    const listed = await Cursor.models.list(apiKey ? { apiKey } : undefined);
    if (Array.isArray(listed)) {
      for (const m of listed) {
        if (!m || typeof m !== "object") continue;
        const item = m as ListedModel & { aliases?: string[] };
        if (!item.id) continue;
        if (item.id === "default") {
          addAlias("auto", item.id);
          continue;
        }
        add(item.id, item.displayName, item.description, {
          parameters: item.parameters,
          variants: item.variants,
        });
        for (const a of item.aliases || []) addAlias(item.id, String(a));
      }
    }
  } catch (e) {
    appendTrace("warn", `listModels SDK: ${e instanceof Error ? e.message : String(e)}`, "cursor");
  }

  try {
    const { Agent } = await import("@cursor/sdk");
    const legacyList = (Agent as unknown as { listModels?: () => Promise<unknown[]> }).listModels;
    if (typeof legacyList === "function") {
      const models = await legacyList();
      if (Array.isArray(models)) {
        for (const m of models) {
          if (!m || typeof m !== "object") continue;
          const item = m as ListedModel;
          if (item.id) {
            add(item.id, item.displayName, item.description, {
              parameters: item.parameters,
              variants: item.variants,
            });
          }
        }
      }
    }
  } catch (e) {
    appendTrace("warn", `listModels Agent: ${e instanceof Error ? e.message : String(e)}`, "cursor");
  }

  const parameterized = [...byId.values()]
    .filter((m) => m.parameters?.length)
    .map((m) => m.id)
    .sort((a, b) => b.length - a.length);
  // With an SDK catalog, CLI-only legacy ids ("cursor-grok-4.5-high",
  // "claude-4.6-opus-high") duplicate catalog models under old names: runnable, not listed.
  const haveCatalog = parameterized.length > 0;
  const extraIds: string[] = [];
  for (const m of listModelsFromCli()) {
    if (byId.has(m.id) || aliasOwner.has(m.id)) continue;
    const base = parameterized.find((id) => m.id.startsWith(`${id}-`));
    if (base) addAlias(base, m.id);
    else if (haveCatalog) extraIds.push(m.id);
    else add(m.id, m.displayName, m.description);
  }

  if (byId.size <= 1) {
    add(defaultModel(), defaultModel(), "Configured default model");
  }

  return {
    configured: true,
    default: defaultModel(),
    models: [...byId.values()],
    extraIds,
  };
}

/**
 * Subscribe to a project's chat events. `internal` subscribers (the Bots team
 * engine) also receive events from team-room seat chats; browser clients never
 * do — a seat is a bot's private agent session, shown only through its room.
 */
export function subscribeCursor(
  projectId: string,
  send: SendFn,
  opts: { internal?: boolean } = {},
): () => void {
  let set = subscribers.get(projectId);
  if (!set) {
    set = new Set();
    subscribers.set(projectId, set);
  }
  set.add(send);
  if (opts.internal) internalSubscribers.add(send);
  return () => {
    set!.delete(send);
  };
}

const internalSubscribers = new WeakSet<SendFn>();
/** Known team-room seat chats (`project::chat`). */
const seatChats = new Set<string>();
/** Bot projects whose seats have been loaded from the roster since boot. */
const seatProjectsLoaded = new Set<string>();

/** A bot's private session for a team room was created. */
export function markSeatChat(projectId: string, chatId: string): void {
  if (projectId && chatId) seatChats.add(sessionKey(projectId, chatId));
}

function isSeatChat(projectId: string, chatId: string): boolean {
  if (!chatId || !isBotProjectId(projectId)) return false;
  if (!seatProjectsLoaded.has(projectId)) {
    // Once per project per boot: seats recorded before this process started.
    seatProjectsLoaded.add(projectId);
    try {
      const { listSeatChatIds } = require("./bots") as typeof import("./bots");
      for (const id of listSeatChatIds(projectId)) seatChats.add(sessionKey(projectId, id));
    } catch {
      /* bots module optional at boot */
    }
  }
  return seatChats.has(sessionKey(projectId, chatId));
}

export function cursorSubscriberCount(projectId?: string): number {
  if (projectId) return subscribers.get(projectId)?.size || 0;
  let n = 0;
  for (const set of subscribers.values()) n += set.size;
  return n;
}

export function broadcastAllCursor(payload: unknown): void {
  for (const projectId of subscribers.keys()) {
    broadcast(projectId, payload);
  }
}

function outbound(projectId: string, payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const msg = payload as { type?: string; tab?: ChatTab };
  if (msg.type !== "tab" || !msg.tab) return payload;
  const slim = isBotProjectId(projectId)
    ? (slimBotTabsForClient([msg.tab]) as ChatTab[])
    : slimTabsForClient([msg.tab]);
  const [tab] = slim;
  if (!tab) return payload;
  return {
    ...msg,
    tab: {
      ...tab,
      // startRun flags the tab just before it registers the live run, and
      // orchestrated rooms are only in the external set — honour either.
      running: !!tab.running || chatBusy(sessionKey(projectId, tab.id)),
      messages: tab.messages.filter((m) => m.id !== "hb-wire-trim"),
    },
  };
}

/** Which chat an event is about (tab snapshots carry it on the tab). */
function payloadChatId(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const p = payload as { type?: string; chatId?: unknown; tab?: { id?: unknown } };
  if (p.type === "tab") return p.tab?.id ? String(p.tab.id) : "";
  return p.chatId ? String(p.chatId) : "";
}

function broadcast(projectId: string, rawPayload: unknown): void {
  const set = subscribers.get(projectId);
  if (!set) return;
  // 1.26: a bot's injected secret values never reach a client.
  const payload = scrubOutbound(projectId, rawPayload);
  // Team-room seat chats are private agent sessions: only the engine hears them.
  const seatOnly = isSeatChat(projectId, payloadChatId(payload));
  let wire: unknown;
  let wired = false;
  for (const send of set) {
    if (seatOnly && !internalSubscribers.has(send)) continue;
    if (!wired) {
      wire = outbound(projectId, payload);
      wired = true;
    }
    try {
      send(wire);
    } catch {
      /* ignore */
    }
  }
}

/** Push an event to every client watching a project's chats (Bots team engine). */
export function broadcastCursor(projectId: string, payload: unknown): void {
  broadcast(projectId, payload);
}

/**
 * Persist a workspace an orchestrator mutated through getWorkspace().
 * Debounced by default (streaming); pass now:true at message boundaries.
 */
/** True while any chat in this project has a live run (agent or orchestrator-held). */
export function isProjectRunning(projectId: string): boolean {
  const prefix = sessionKey(projectId, "");
  for (const k of running.keys()) if (k.startsWith(prefix)) return true;
  for (const k of externalRunning) if (k.startsWith(prefix)) return true;
  return false;
}

export const WORKSPACE_RENAME_NOTE =
  "Workspace folder renamed, so this chat starts a fresh session. Its memory and this chat history are kept.";

/**
 * 1.26: a bot's workspace folder moved. Rebase every chat cwd under the old
 * folder and drop the SDK session id (it was opened in the old folder); chats
 * that had a session get a visible note. History and memory are untouched.
 */
export function rebaseProjectChats(projectId: string, oldRoot: string, newRoot: string): number {
  const ws = loadWorkspace(projectId);
  let n = 0;
  for (const tab of ws.tabs) {
    const cwd = String(tab.cwd || "");
    if (cwd === oldRoot || cwd.startsWith(oldRoot + "/")) tab.cwd = newRoot + cwd.slice(oldRoot.length);
    if (tab.agentId) {
      tab.agentId = null;
      tab.botConnectorSig = undefined;
      tab.messages.push({
        id: `hb-ws-rename-${randomBytes(4).toString("hex")}`,
        role: "system",
        note: "info",
        text: WORKSPACE_RENAME_NOTE,
        at: Date.now(),
      });
    }
    n += 1;
  }
  saveWorkspace(projectId);
  broadcast(projectId, workspacePayload(projectId, ws));
  return n;
}

export function saveChatWorkspace(projectId: string, opts: { now?: boolean } = {}): void {
  if (opts.now) saveWorkspace(projectId);
  else scheduleSaveWorkspace(projectId);
}

export type ModelParamValue = { id: string; value: string };

type QueuedPrompt = {
  prompt: string;
  model: string;
  modelParams?: ModelParamValue[];
  mode: string;
  cwd?: string;
  images?: ChatImage[];
  contextPaths?: string[];
  source?: ChatMsgSource;
  sourceLabel?: string;
  jobId?: string;
  keepTabMode?: boolean;
  /** When true, do not append another user bubble (already posted). */
  skipUserMessage?: boolean;
  userMeta?: ChatUserMeta;
  quiet?: boolean;
};

function parseModelParams(raw: unknown): ModelParamValue[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ModelParamValue[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as { id?: unknown; value?: unknown };
    const id = String(o.id || "").trim().slice(0, 64);
    const value = String(o.value ?? "").trim().slice(0, 64);
    if (!id || !value) continue;
    out.push({ id, value });
    if (out.length >= 16) break;
  }
  return out.length ? out : undefined;
}

const MAX_CONTEXT_PATHS = 12;
const MAX_CONTEXT_FILE_CHARS = 48_000;
const MAX_CONTEXT_TOTAL_CHARS = 160_000;

function normalizeContextPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_CONTEXT_PATHS) break;
    const p = String(item || "")
      .trim()
      .replace(/\\/g, "/")
      .slice(0, 500);
    if (!p || p.includes("\0") || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/** Load @-attached files/dirs into a prompt appendix (truncated). */
function buildContextAppendix(projectId: string, paths: string[]): string {
  if (!paths.length) return "";
  const project = loadProjects().get(projectId);
  if (!project) return "";
  const blocks: string[] = [];
  let total = 0;
  for (const rel of paths) {
    if (total >= MAX_CONTEXT_TOTAL_CHARS) {
      blocks.push(`… (${paths.length - blocks.length} more path(s) omitted for size)`);
      break;
    }
    try {
      const file = readFile(project, rel);
      let body = file.content;
      let note = "";
      if (body.length > MAX_CONTEXT_FILE_CHARS) {
        body = body.slice(0, MAX_CONTEXT_FILE_CHARS);
        note = "\n… (truncated)";
      }
      const block = `### File: ${file.path}\n\`\`\`\n${body}${note}\n\`\`\``;
      blocks.push(block);
      total += block.length;
      continue;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // readFile uses not_found for missing paths and directories — try listDir next.
      if (msg !== "not_found") {
        blocks.push(`### Path: ${rel}\n(unavailable: ${msg.slice(0, 120)})`);
        continue;
      }
    }
    try {
      const listing = listDir(project, rel);
      const names = (listing.entries as { name: string; type: string }[])
        .slice(0, 80)
        .map((e) => `${e.type === "dir" ? "dir " : "    "}${e.name}`)
        .join("\n");
      const block =
        `### Directory: ${listing.path}\n\`\`\`\n${names || "(empty)"}\n\`\`\``;
      blocks.push(block);
      total += block.length;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      blocks.push(`### Path: ${rel}\n(unavailable: ${msg.slice(0, 120)})`);
    }
  }
  if (!blocks.length) return "";
  return (
    "\n\n[Attached context — user selected these paths via @; prefer them when relevant]\n" +
    blocks.join("\n\n")
  );
}

const MAX_CHAT_IMAGES = 4;
const MAX_CHAT_IMAGE_BYTES = 4 * 1024 * 1024;
const ALLOWED_IMAGE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
]);

export function normalizeChatImages(raw: unknown): ChatImage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatImage[] = [];
  for (const item of raw) {
    if (out.length >= MAX_CHAT_IMAGES) break;
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    let mime = String(o.mimeType || o.mediaType || "").toLowerCase().trim();
    let data = String(o.data || "").trim();
    if (!data && typeof o.url === "string" && o.url.startsWith("data:")) {
      const m = /^data:([^;]+);base64,(.+)$/s.exec(o.url);
      if (m) {
        mime = m[1]!.toLowerCase();
        data = m[2]!;
      }
    }
    if (mime === "image/jpg") mime = "image/jpeg";
    if (!ALLOWED_IMAGE_MIME.has(mime) || !data) continue;
    // Rough size check from base64 length.
    const approx = Math.floor((data.length * 3) / 4);
    if (approx <= 0 || approx > MAX_CHAT_IMAGE_BYTES) continue;
    const img: ChatImage = { mimeType: mime, data };
    if (typeof o.name === "string" && o.name.trim()) img.name = o.name.trim().slice(0, 120);
    const w = Number(o.width ?? (o.dimension as { width?: number } | undefined)?.width);
    const h = Number(o.height ?? (o.dimension as { height?: number } | undefined)?.height);
    if (Number.isFinite(w) && w > 0) img.width = Math.floor(w);
    if (Number.isFinite(h) && h > 0) img.height = Math.floor(h);
    out.push(img);
  }
  return out;
}

function toSdkImages(images: ChatImage[]): Array<{
  data: string;
  mimeType: string;
  dimension?: { width: number; height: number };
}> {
  return images.map((img) => {
    const row: {
      data: string;
      mimeType: string;
      dimension?: { width: number; height: number };
    } = { data: img.data, mimeType: img.mimeType };
    if (img.width && img.height) {
      row.dimension = { width: img.width, height: img.height };
    }
    return row;
  });
}

const promptQueues = new Map<string, QueuedPrompt[]>();

/** On-disk chats above this are slimmed before they are sent to a phone. */
const COMPACT_FILE_BYTES = 1_500_000;
const MAX_STORED_MESSAGES = 200;
/** Keep long assistant/user paste blocks on disk (wire still slims for phones). */
const MAX_STORED_TEXT = 200_000;
const MAX_STORED_TOOL = 12_000;
const MAX_WIRE_BYTES = 1_200_000;
const MAX_WIRE_MESSAGES = 50;
const MAX_WIRE_TEXT = 48_000;
/** Under hard payload pressure, still keep readable chat text (not a 4k stub). */
const MAX_WIRE_TEXT_HARD = 24_000;
const MAX_WIRE_TOOL = 16_000;
/** Suffix appended when text is clipped for wire/storage. Clients detect this for full-text fetch. */
export const WIRE_TRUNC_MARK = "\n…[truncated]";
const TRUNC_MARK = WIRE_TRUNC_MARK;

function clipField(value: string | undefined, max: number): { value?: string; changed: boolean } {
  if (!value || value.length <= max) return { value, changed: false };
  const keep = Math.max(0, max - TRUNC_MARK.length);
  return { value: value.slice(0, keep) + TRUNC_MARK, changed: true };
}

function clipMsgFields(msg: ChatMsg, textMax: number, toolMax: number): boolean {
  let changed = false;
  const text = clipField(msg.text, textMax);
  if (text.changed) {
    msg.text = text.value || "";
    changed = true;
  }
  if (msg.tool) {
    const detail = clipField(msg.tool.detail, toolMax);
    const output = clipField(msg.tool.output, toolMax);
    const before = clipField(msg.tool.before, toolMax);
    const after = clipField(msg.tool.after, toolMax);
    const command = clipField(msg.tool.command, 2_000);
    if (detail.changed || output.changed || before.changed || after.changed || command.changed) {
      msg.tool = {
        ...msg.tool,
        detail: detail.value,
        output: output.value,
        before: before.value,
        after: after.value,
        command: command.value,
      };
      changed = true;
    }
  }
  if (msg.file) {
    const before = clipField(msg.file.before, toolMax);
    const after = clipField(msg.file.after, toolMax);
    if (before.changed || after.changed) {
      msg.file = { ...msg.file, before: before.value, after: after.value };
      changed = true;
    }
  }
  return changed;
}

/**
 * Shrink a workspace that can no longer be opened on a phone (multi‑MB tool
 * logs and base64 screenshots). Recent messages and the last couple of images
 * stay. Idempotent once the file is under the caps.
 */
export function compactWorkspace(ws: Workspace): boolean {
  if (!Array.isArray(ws.tabs)) {
    ws.tabs = [];
    return true;
  }
  let changed = false;
  for (const tab of ws.tabs) {
    if (!Array.isArray(tab.messages)) {
      tab.messages = [];
      changed = true;
      continue;
    }
    const imageIdx: number[] = [];
    tab.messages.forEach((m, i) => {
      if (m.images?.some((img) => img.data && img.data.length > 0)) imageIdx.push(i);
    });
    const keepImages = new Set(imageIdx.slice(-2));
    for (let i = 0; i < tab.messages.length; i++) {
      const msg = tab.messages[i]!;
      if (clipMsgFields(msg, MAX_STORED_TEXT, MAX_STORED_TOOL)) changed = true;
      if (!msg.images?.length) continue;
      const drop =
        !keepImages.has(i) ||
        msg.images.some((img) => (img.data?.length || 0) > 400_000);
      if (!drop) continue;
      delete msg.images;
      changed = true;
    }
    if (tab.messages.length > MAX_STORED_MESSAGES) {
      const kept = tab.messages.slice(-(MAX_STORED_MESSAGES - 1));
      const omitted = tab.messages.length - kept.length;
      tab.messages = [
        {
          id: "hb-history-trim",
          role: "system",
          text: `${omitted} older messages were trimmed so this workspace can open on a phone.`,
          at: Date.now(),
        },
        ...kept,
      ];
      changed = true;
    }
  }
  return changed;
}

/** Memory relief: drop older in-memory chat screenshots, keep the latest image. */
export function dropLoadedChatScreenshotData(): number {
  let dropped = 0;
  for (const [projectId, ws] of workspaces) {
    if (!Array.isArray(ws.tabs)) continue;
    let changed = false;
    for (const tab of ws.tabs) {
      if (!Array.isArray(tab.messages)) continue;
      const imageIdx: number[] = [];
      tab.messages.forEach((m, i) => {
        if (m.images?.some((img) => img.data && img.data.length > 0)) imageIdx.push(i);
      });
      const keep = new Set(imageIdx.slice(-1));
      for (let i = 0; i < tab.messages.length; i++) {
        const msg = tab.messages[i]!;
        if (!msg.images?.length || keep.has(i)) continue;
        delete msg.images;
        changed = true;
        dropped += 1;
      }
    }
    if (changed) {
      try {
        saveWorkspaceNow(projectId, ws);
      } catch {
        /* ignore */
      }
    }
  }
  return dropped;
}

function slimMsgForWire(msg: ChatMsg): ChatMsg {
  const copy: ChatMsg = { ...msg };
  const text = clipField(copy.text, MAX_WIRE_TEXT);
  if (text.value !== undefined) copy.text = text.value;
  if (copy.tool) {
    copy.tool = { ...copy.tool };
    copy.tool.detail = clipField(copy.tool.detail, MAX_WIRE_TOOL).value;
    copy.tool.output = clipField(copy.tool.output, MAX_WIRE_TOOL).value;
    copy.tool.before = clipField(copy.tool.before, 8_000).value;
    copy.tool.after = clipField(copy.tool.after, 8_000).value;
    copy.tool.command = clipField(copy.tool.command, 2_000).value;
  }
  if (copy.file) {
    copy.file = { ...copy.file };
    copy.file.before = clipField(copy.file.before, 8_000).value;
    copy.file.after = clipField(copy.file.after, 8_000).value;
  }
  if (copy.images?.length) {
    copy.images = copy.images.map((img) => {
      if ((img.data?.length || 0) > 100_000) {
        return { ...img, data: "" };
      }
      return img;
    });
  }
  return copy;
}

/** Roles the Bots UI (and humans) actually read — must survive wire slimming. */
const WIRE_CONVO_ROLES = new Set(["user", "assistant", "ask", "debug", "plan", "system"]);

function isWireConvo(m: ChatMsg): boolean {
  return WIRE_CONVO_ROLES.has(m.role);
}

/**
 * Newest `maxCount` rows for the wire. If that suffix is all tool noise,
 * older user/assistant cards are spliced in and extra tools are dropped so
 * the window never grows past `maxCount`.
 */
export function selectWireWindow(messages: ChatMsg[], maxCount: number): {
  messages: ChatMsg[];
  from: number;
} {
  const all = Array.isArray(messages) ? messages : [];
  if (all.length === 0) return { messages: [], from: 0 };
  const cap = Math.max(1, maxCount);
  if (all.length <= cap) return { messages: all.map(slimMsgForWire), from: 0 };

  const totalConvo = all.reduce((n, m) => n + (isWireConvo(m) ? 1 : 0), 0);
  const targetConvo = Math.min(12, cap, totalConvo);
  let slice = all.slice(all.length - cap);
  const convoCount = (rows: ChatMsg[]) => rows.reduce((n, m) => n + (isWireConvo(m) ? 1 : 0), 0);
  if (targetConvo > 0 && convoCount(slice) < targetConvo) {
    const have = new Set(slice.map((m) => m.id));
    const missing: ChatMsg[] = [];
    for (let i = all.length - cap - 1; i >= 0 && convoCount(slice) + missing.length < targetConvo; i--) {
      const row = all[i]!;
      if (isWireConvo(row) && !have.has(row.id)) missing.push(row);
    }
    missing.reverse();
    slice = [...missing, ...slice];
    while (slice.length > cap) {
      const drop = slice.findIndex((m) => !isWireConvo(m));
      if (drop >= 0) slice = [...slice.slice(0, drop), ...slice.slice(drop + 1)];
      else slice = slice.slice(slice.length - cap);
    }
  }
  const firstId = slice[0]?.id;
  const from = firstId ? Math.max(0, all.findIndex((m) => m.id === firstId)) : Math.max(0, all.length - slice.length);
  return {
    messages: slice.map(slimMsgForWire),
    from,
  };
}

/** Shrink an already-selected window: drop oldest non-convo first, then oldest. */
function shrinkWireMessages(messages: ChatMsg[], hardClipText: boolean): ChatMsg[] {
  let msgs = messages.slice();
  const dropOldestNoise = (): boolean => {
    const idx = msgs.findIndex(
      (m) => !isWireConvo(m) && m.id !== "hb-history-trim" && m.id !== "hb-wire-trim",
    );
    if (idx >= 0) {
      msgs = [...msgs.slice(0, idx), ...msgs.slice(idx + 1)];
      return true;
    }
    if (msgs.length > 1) {
      msgs = msgs.slice(1);
      return true;
    }
    return false;
  };
  let guard = 0;
  while (
    JSON.stringify(msgs).length > MAX_WIRE_BYTES &&
    msgs.length > 8 &&
    guard++ < 500
  ) {
    if (!dropOldestNoise()) break;
  }
  if (hardClipText || JSON.stringify(msgs).length > MAX_WIRE_BYTES) {
    msgs = msgs.map((m) => {
      const textCap =
        hardClipText && isWireConvo(m) ? MAX_WIRE_TEXT_HARD : hardClipText ? 4_000 : MAX_WIRE_TEXT;
      return {
        ...m,
        text: clipField(m.text, textCap).value || "",
        images: hardClipText ? undefined : m.images,
        tool: m.tool
          ? hardClipText
            ? { name: m.tool.name, status: m.tool.status, path: m.tool.path }
            : {
                ...m.tool,
                detail: clipField(m.tool.detail, MAX_WIRE_TOOL).value,
                output: clipField(m.tool.output, MAX_WIRE_TOOL).value,
                before: clipField(m.tool.before, MAX_WIRE_TOOL).value,
                after: clipField(m.tool.after, MAX_WIRE_TOOL).value,
              }
          : undefined,
      };
    });
  }
  guard = 0;
  while (
    JSON.stringify(msgs).length > MAX_WIRE_BYTES &&
    msgs.length > 8 &&
    guard++ < 500
  ) {
    if (!dropOldestNoise()) break;
  }
  return msgs;
}

/** Phone-sized workspace tabs. Does not mutate the stored chat. */
export function slimTabsForClient(tabs: ChatTab[]): ChatTab[] {
  const slim = tabs.map((tab) => {
    const messages = Array.isArray(tab.messages) ? tab.messages : [];
    const win = selectWireWindow(messages, MAX_WIRE_MESSAGES);
    const historyTotal = messages.filter(
      (m) => m.id && !isBotHistoryStub(m.id),
    ).length;
    return {
      ...tab,
      messages: win.messages,
      historyTotal,
      historyFrom: win.from,
    };
  });
  let encoded = JSON.stringify(slim);
  if (encoded.length <= MAX_WIRE_BYTES) return slim;
  const next = slim.map((tab) => {
    const shrunk = shrinkWireMessages(tab.messages, false);
    const dropped = tab.messages.length - shrunk.length;
    return {
      ...tab,
      messages: shrunk,
      historyFrom: (tab.historyFrom ?? 0) + Math.max(0, dropped),
    };
  });
  encoded = JSON.stringify(next);
  if (encoded.length <= MAX_WIRE_BYTES) return next;
  return next.map((tab) => {
    const shrunk = shrinkWireMessages(tab.messages, true);
    const dropped = tab.messages.length - shrunk.length;
    return {
      ...tab,
      messages: shrunk,
      historyFrom: (tab.historyFrom ?? 0) + Math.max(0, dropped),
    };
  });
}

/** Older messages that come strictly before `beforeId`, newest of that page last. */
export function historySlice(
  messages: ChatMsg[],
  beforeId: string,
  limit: number,
): { messages: ChatMsg[]; total: number; done: boolean } {
  const all = Array.isArray(messages) ? messages : [];
  const total = all.filter((m) => m.id && !isBotHistoryStub(m.id)).length;
  const size = Math.min(50, Math.max(1, Math.floor(limit) || 50));
  let end = all.length;
  if (beforeId) {
    const idx = all.findIndex((m) => m.id === beforeId);
    if (idx < 0) return { messages: [], total, done: true };
    end = idx;
  }
  const start = Math.max(0, end - size);
  return {
    messages: all.slice(start, end).map(slimMsgForWire),
    total,
    done: start === 0,
  };
}

/** HTTP/WS view of a workspace. Never the raw on-disk transcript. */
export function clientWorkspace(projectId: string): Record<string, unknown> {
  const payload = workspacePayload(projectId, loadWorkspace(projectId));
  const workspace: Record<string, unknown> = { ...payload };
  delete workspace.type;
  return workspace;
}

/**
 * Full stored message fields for Copy (bypasses wire slim / …[truncated]).
 * Returns null when the chat or message is missing.
 */
export function getChatMessageFull(
  projectId: string,
  chatId: string,
  messageId: string,
): {
  id: string;
  role: string;
  text: string;
  tool?: ChatMsg["tool"];
  file?: ChatMsg["file"];
  todos?: ChatMsg["todos"];
} | null {
  const cid = String(chatId || "").trim();
  const mid = String(messageId || "").trim();
  if (!cid || !mid) return null;
  const ws = loadWorkspace(projectId);
  const tab = ws.tabs.find((t) => t.id === cid);
  if (!tab) return null;
  const msg = (tab.messages || []).find((m) => m.id === mid);
  if (!msg) return null;
  return {
    id: msg.id,
    role: msg.role,
    text: msg.text || "",
    ...(msg.tool ? { tool: msg.tool } : {}),
    ...(msg.file ? { file: msg.file } : {}),
    ...(msg.todos?.length ? { todos: msg.todos } : {}),
  };
}

function workspacePayload(projectId: string, ws: Workspace): Record<string, unknown> {
  if (reconcileTabRunning(projectId, ws)) {
    try {
      saveWorkspace(projectId);
    } catch {
      /* ignore */
    }
  }
  const slim = isBotProjectId(projectId)
    ? // Seat chats (a bot's private session for a team room) never reach a client.
      (slimBotTabsForClient(ws.tabs.filter((t) => !isSeatChat(projectId, t.id))) as ChatTab[])
    : slimTabsForClient(ws.tabs);
  const tabs = slim.map((t) => ({
    ...t,
    running: chatBusy(sessionKey(projectId, t.id)),
  }));
  return scrubOutbound(projectId, {
    type: "workspace",
    ...ws,
    // Always advertise live run state, never a stale persisted flag.
    // Tabs are a phone-sized copy — the stored workspace is not mutated here.
    // hb-bot-* workspaces use bot_chat_wire (convo-only pages) to avoid tool-storm OOM.
    tabs,
    configured: cursorConfigured(),
    importable: ws.tabs.length === 0,
    approvalPolicy: getPolicy(),
    pendingApprovals: listPending(),
  });
}

/** Compact every on-disk chat once at boot so the first phone connect is small. */
export function compactLargeChats(): void {
  const dir = join(RUNTIME_DIR, "chats");
  if (!existsSync(dir)) return;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!id || id.includes(".")) continue;
    try {
      loadWorkspace(id);
    } catch (e) {
      appendTrace(
        "warn",
        `chat compact boot ${id} failed: ${e instanceof Error ? e.message : String(e)}`,
        "cursor",
      );
    }
  }
}

function isAgentBusyError(err: unknown): boolean {
  if (!err) return false;
  const name =
    typeof err === "object" && err && "name" in err
      ? String((err as { name?: string }).name || "")
      : "";
  const msg = err instanceof Error ? err.message : String(err);
  // "locking protocol" surfaces after restart / orphaned SDK runs when sqlite
  // still holds an active-run lock even though Home Base's in-memory map is clear.
  return (
    name === "AgentBusyError" ||
    /already has active run/i.test(msg) ||
    /locking protocol/i.test(msg)
  );
}

/** Mark in-flight tool/task bubbles terminal so a crashed run cannot look forever-live. */
function finalizeInterruptedTools(tab: ChatTab, status: "error" | "cancelled" = "error"): void {
  for (const m of tab.messages) {
    if (m.streaming) m.streaming = false;
    if (m.role === "tool" && m.tool) {
      const st = String(m.tool.status || "").toLowerCase();
      if (st === "running" || st === "pending") m.tool.status = status;
    }
    if (m.role === "task" && m.task) {
      const st = String(m.task.status || "").toLowerCase();
      if (st === "running" || st === "pending") m.task.status = status;
    }
  }
}

/** Cancel orphaned SDK runs left after crash/restart (Home Base lock is free). */
async function clearStuckAgentRuns(agentId: string, cwd: string): Promise<number> {
  if (!agentId) return 0;
  let cleared = 0;
  try {
    const { Agent } = await import("@cursor/sdk");
    const listed = await Agent.listRuns(agentId, { runtime: "local", cwd });
    for (const run of listed.items || []) {
      const status = String((run as { status?: string }).status || "").toLowerCase();
      // Anything non-terminal blocks the next send (SDK activeRunId).
      if (status === "finished" || status === "error" || status === "cancelled") continue;
      const runId = String((run as { id?: string }).id || "");
      try {
        if (runId && typeof Agent.cancelRun === "function") {
          await Agent.cancelRun(runId, { runtime: "local", cwd });
        } else if (typeof (run as AgentRun).cancel === "function") {
          await (run as AgentRun).cancel!();
        } else {
          continue;
        }
        cleared += 1;
      } catch (e) {
        appendTrace(
          "warn",
          `cancel stuck run ${runId || "?"} for ${agentId}: ${
            e instanceof Error ? e.message : String(e)
          }`,
          "cursor",
        );
      }
    }
  } catch (e) {
    appendTrace(
      "warn",
      `listRuns for stuck agent ${agentId}: ${
        e instanceof Error ? e.message : String(e)
      }`,
      "cursor",
    );
  }
  return cleared;
}

let seatAgentEnvUid: number | null = null;
function ensureSeatAgentEnv(cwd?: string): void {
  // HB-OWN-01: prefer checkout owner HOME/USER so agent-written git files match.
  const owner = cwd ? resolveProjectOwner(cwd) : undefined;
  const seat = applySeatEnvForAgents(owner);
  if (seat.applied && seat.seat) {
    if (seatAgentEnvUid !== seat.seat.uid) {
      appendTrace(
        "info",
        `agent env seat=${seat.seat.name} home=${seat.seat.home}`,
        "cursor",
      );
    }
    seatAgentEnvUid = seat.seat.uid;
  }
  // H9: the in-process Agent.create/resume inherits this process.env (SDK I1
  // spreads it). Strip the same discovery vars the worker env and our check use.
  hardenProcessEnvForSdk();
}

function toModelSelection(model: string, params?: ModelParamValue[]): { id: string; params?: ModelParamValue[] } {
  const id = model || defaultModel();
  const cleaned = (params || [])
    .map((p) => ({ id: String(p.id || "").trim(), value: String(p.value ?? "").trim() }))
    .filter((p) => p.id && p.value);
  return cleaned.length ? { id, params: cleaned } : { id };
}

async function createAgentHandleInner(opts: {
  projectId: string;
  chatId: string;
  cwd: string;
  model: string;
  modelParams?: ModelParamValue[];
  mode: string;
  agentId?: string | null;
  /** Recursive worker: run the SDK child inside bwrap with the runtime dir hidden. */
  runtimeSandbox?: boolean;
}): Promise<{
  agent: {
    agentId?: string;
    send: (
      message:
        | string
        | {
            text: string;
            images?: Array<{
              data: string;
              mimeType: string;
              dimension?: { width: number; height: number };
            }>;
          },
      options?: {
        onDelta?: (args: { update: Record<string, unknown> }) => void | Promise<void>;
      },
    ) => Promise<AgentRun>;
    close?: () => Promise<void> | void;
    [Symbol.asyncDispose]?: () => Promise<void>;
  };
}> {
  // Cursor SDK shells inherit process.env. Under systemd root that means
  // /root + dubious ownership on seat worktrees — apply checkout-owner
  // HOME/PATH/git so field prompts (git fetch, gh, etc.) match a laptop terminal.
  ensureSeatAgentEnv(opts.cwd);

  const apiKey = loadCursorApiKey() || (process.env.CURSOR_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error(
      "Cursor API key not loaded — open Settings → Cursor API key and save it again",
    );
  }
  const readonly = opts.mode === "ask";
  const tools = buildHomebaseTools(opts.projectId, readonly, {
    chatId: opts.chatId,
    getMode: () => {
      const tab = loadWorkspace(opts.projectId).tabs.find((t) => t.id === opts.chatId);
      return tab?.mode || opts.mode || "agent";
    },
  });
  const customTools: Record<
    string,
    {
      description?: string;
      inputSchema?: Record<string, unknown>;
      execute: (args: Record<string, unknown>) => Promise<string>;
    }
  > = {};
  for (const [name, t] of Object.entries(tools)) {
    customTools[name] = {
      description: t.description,
      inputSchema: t.parameters,
      execute: async (args) => String(await t.execute(args)),
    };
  }

  // HB-OWN-02: when homebased is root, run the SDK in a setpriv child as the
  // checkout owner (real uid/gid/groups). Keep post-run ownership repair as a
  // backstop for any leftover root-owned files.
  const modelSel = toModelSelection(opts.model || defaultModel(), opts.modelParams);
  // 1.26: per-bot connectors as inline mcpServers + operator-approved sign-in.
  const { botAgentMcpOptions } = await import("./bot_mcp_wiring");
  const botMcp = await botAgentMcpOptions(opts.projectId, opts.chatId);
  // 1.27 (B1): bot runs register Home Base's approval hook (project layer, isolated hooks.json).
  const { botHookConfigFor, buildBotHooksJson, BotHookError } = await import("./bot_hooks");
  const hookCfg = await botHookConfigFor(opts.projectId, opts.cwd);
  if (hookCfg.hook?.secretFile) {
    // Removed when the run ends (releaseGitrootHooksFor), so a finished run's secret does not linger.
    const { runSecretIdFromFile } = await import("./internal_secrets");
    const { installAuditorClaimHelper } = await import("./factory/auditor_claim_run");
    installAuditorClaimHelper({
      projectId: opts.projectId,
      cwd: opts.cwd,
      secretFile: hookCfg.hook.secretFile,
    });
    const id = runSecretIdFromFile(hookCfg.hook.secretFile);
    if (id) {
      const k = runGitrootKey(opts.projectId, opts.chatId);
      const set = runSecretIds.get(k) || new Set<string>();
      set.add(id);
      runSecretIds.set(k, set);
    }
  }
  const botRun = hookCfg.botRun;
  let botHook = hookCfg.hook;
  // Option (c), only with HB_BOT_HOOK_MODE=gitroot (default off): hooks.json at the
  // SDK project root, backed up and restored when the run settles (runGitrootKey).
  {
    const gr = await import("./bot_hook_gitroot");
    if (botHook && gr.botHookMode() === "gitroot") {
      const key = runGitrootKey(opts.projectId, opts.chatId);
      gr.releaseRunLease(key); // a re-create in the same run mints a new secret
      if (!botHook.secretFile) throw new BotHookError("gitroot mode needs a per-run secret file");
      const json = JSON.stringify(buildBotHooksJson(botHook, botHook.secretFile), null, 2);
      gr.holdRunLease(key, gr.acquireGitrootHooks(opts.cwd, json, key));
      botHook = { ...botHook, mode: "gitroot" };
    }
  }

  if (opts.runtimeSandbox || shouldRunSdkAsOwner(opts.cwd)) {
    const owner = resolveProjectOwner(opts.cwd);
    const { agent, childUid, childPid } = await createOwnerSdkAgentHandle({
      cwd: opts.cwd,
      apiKey,
      model: modelSel.id,
      modelParams: modelSel.params,
      mode: opts.mode,
      agentId: opts.agentId,
      tools: customTools,
      owner,
      mcpServers: botMcp.mcpServers,
      onMcpAuthRequest: botMcp.onMcpAuthRequest,
      extraEnv: botMcp.injectedEnv,
      hook: botHook || undefined,
      botRun,
      isolateRuntime: Boolean(opts.runtimeSandbox),
    });
    bindSdkWorkerToChat(childPid, {
      projectId: opts.projectId,
      chatId: opts.chatId,
      cwd: opts.cwd,
    });
    appendTrace(
      "info",
      `cursor SDK job child uid=${childUid} pid=${childPid} owner=${owner.name} (${owner.uid})`,
      "cursor",
    );
    return { agent: agent as never };
  }

  if (botMcp.injectedEnv) {
    // In-process runs share homebased's own process.env with every other
    // run, so per-bot injection is only safe in the owner worker process.
    appendTrace(
      "warn",
      `bot ${botMcp.botId} injected env not applied: run is in-process (no per-bot worker)`,
      "bots",
    );
  }
  const { Agent } = await import("@cursor/sdk");
  const { buildSdkAgentOptions } = await import("./sdk_agent_options");
  const sdkOpts = buildSdkAgentOptions({
    apiKey,
    model: modelSel,
    cwd: opts.cwd,
    customTools,
    mode: opts.mode,
    mcpServers: botMcp.mcpServers,
    onMcpAuthRequest: botMcp.onMcpAuthRequest,
    hook: botHook || undefined,
    botRun,
  });

  const createOpts = sdkOpts.create as Parameters<typeof Agent.create>[0];

  let agent: Awaited<ReturnType<typeof Agent.create>>;
  if (opts.agentId) {
    try {
      agent = await Agent.resume(
        opts.agentId,
        sdkOpts.resume as Parameters<typeof Agent.resume>[1],
      );
    } catch {
      agent = await Agent.create(createOpts);
    }
  } else {
    agent = await Agent.create(createOpts);
  }
  return { agent: agent as never };
}

/** Lease key for option (c) gitroot hooks: one per bot chat run. */
function runGitrootKey(projectId: string, chatId: string | undefined): string {
  return `${projectId}:${chatId || "main"}`;
}

/** Run-secret ids minted for a run (a re-create in the same run adds more). */
const runSecretIds = new Map<string, Set<string>>();

/** End of a run: restore SDK-root files (flag on) and delete this run's hook secrets. */
async function releaseGitrootHooksFor(projectId: string, chatId: string | undefined): Promise<void> {
  try {
    const k = runGitrootKey(projectId, chatId);
    const ids = runSecretIds.get(k);
    runSecretIds.delete(k);
    if (ids?.size) {
      const { revokeRunHookSecret } = await import("./internal_secrets");
      for (const id of ids) revokeRunHookSecret(id);
    }
  } catch (e) {
    appendTrace("error", `run secret cleanup failed: ${e instanceof Error ? e.message : String(e)}`, "bots");
  }
  try {
    const { releaseRunLease } = await import("./bot_hook_gitroot");
    const problems = releaseRunLease(runGitrootKey(projectId, chatId));
    if (problems.length) appendTrace("error", `gitroot hook restore problems: ${problems.join("; ")}`, "bots");
  } catch (e) {
    appendTrace("error", `gitroot hook restore failed: ${e instanceof Error ? e.message : String(e)}`, "bots");
  }
}

let agentFactoryForTests: ((
  opts: Parameters<typeof createAgentHandleInner>[0],
) => ReturnType<typeof createAgentHandleInner>) | null = null;

/** Test seam: replace Agent.create/resume so stall and IPC paths run without a Cursor key. */
export function _setAgentFactoryForTests(
  fn: typeof agentFactoryForTests,
): void {
  agentFactoryForTests = fn;
}

/** B1: a bot run whose approval hook is not registered is refused (and counted for /api/health). */
async function createAgentHandle(
  opts: Parameters<typeof createAgentHandleInner>[0],
): ReturnType<typeof createAgentHandleInner> {
  if (agentFactoryForTests) return agentFactoryForTests(opts);
  try {
    return await createAgentHandleInner(opts);
  } catch (e) {
    await releaseGitrootHooksFor(opts.projectId, opts.chatId);
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("BOT_HOOK_REFUSED")) {
      const { recordBotHookResult } = await import("./bot_hooks");
      recordBotHookResult(false, [msg], "run");
      appendTrace("error", `!!! ${msg}`, "bots");
    }
    throw e;
  }
}

/** 1.26: spending-cap gate for a bot run (null = allowed; the turn is counted). */
async function botSpendGate(projectId: string, chatId: string): Promise<{ text: string; notify: boolean } | null> {
  try {
    const [{ findBotByProjectId }, spend] = await Promise.all([import("./bots"), import("./bot_spend")]);
    const bot = findBotByProjectId(projectId);
    if (!bot) return null;
    const r = spend.beginBotTurn(bot.id, chatId);
    if (r.allowed) return null;
    appendTrace("warn", `bot ${bot.id} at spending cap (${r.reason}) — run not started`, "bots");
    return { text: spend.spendNoticeText(r.reason), notify: r.notify };
  } catch {
    return null;
  }
}

async function botSpendObserve(projectId: string, chatId: string, update: Record<string, unknown>): Promise<void> {
  try {
    const type = String(update?.type || "");
    if (type !== "token-delta" && type !== "model-call-completed" && type !== "turn-ended") return;
    const spend = await import("./bot_spend");
    const { findBotByProjectId } = await import("./bots");
    const bot = findBotByProjectId(projectId);
    if (!bot) return;
    // 1.27: per-model-call metering; stop the running pass at the cap.
    const r = spend.observeBotUsage(bot.id, `${projectId}:${chatId}`, update);
    if (!r.cancel) return;
    appendTrace("warn", `bot ${bot.id} reached its token cap mid-run (${r.reason}) — run stopped`, "bots");
    const text = spend.spendNoticeText(r.reason);
    broadcast(projectId, { type: "error", error: text, chatId, recoverable: true });
    void cancelRun(projectId, chatId, false).catch(() => undefined);
  } catch {
    /* metering must never break a run */
  }
}

let connectorSigImpl: ((projectId: string) => Promise<string | undefined>) | null = null;
/** Test seam for the connector-change session reset. */
export function _setBotConnectorSignatureForTests(fn: typeof connectorSigImpl): void {
  connectorSigImpl = fn;
}
async function botConnectorSignatureFor(projectId: string): Promise<string | undefined> {
  if (connectorSigImpl) return connectorSigImpl(projectId);
  const { botConnectorSignature } = await import("./bot_mcp_wiring");
  return botConnectorSignature(projectId);
}

function toolCallName(tc: unknown): string {
  if (!tc || typeof tc !== "object") return "tool";
  const o = tc as Record<string, unknown>;
  if (typeof o.type === "string" && o.type && o.type !== "object") return o.type;
  if (typeof o.name === "string" && o.name) return o.name;
  if (typeof o.toolName === "string" && o.toolName) return o.toolName;
  const nested = o.tool;
  if (nested && typeof nested === "object") {
    const n = nested as Record<string, unknown>;
    if (typeof n.type === "string" && n.type) return n.type;
    if (typeof n.name === "string" && n.name) return n.name;
  }
  // Discriminated union often uses the variant key as the tool name.
  for (const k of Object.keys(o)) {
    if (k !== "args" && k !== "result" && k !== "error" && typeof o[k] === "object") {
      return k;
    }
  }
  return "tool";
}

function toolCallArgs(tc: unknown): Record<string, unknown> | null {
  if (!tc || typeof tc !== "object") return null;
  const o = tc as Record<string, unknown>;
  const direct = o.args ?? o.input;
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  // Nested under variant key: { updateTodos: { args: {...} } }
  for (const v of Object.values(o)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const nested = v as Record<string, unknown>;
    const args = nested.args ?? nested.input ?? nested;
    if (args && typeof args === "object" && !Array.isArray(args)) {
      return args as Record<string, unknown>;
    }
  }
  return null;
}

function normalizeTodoStatus(raw: unknown): TodoStatus {
  const s = String(raw || "pending");
  if (s === "in_progress" || s === "inProgress") return "inProgress";
  if (s === "completed" || s === "cancelled" || s === "pending") return s;
  return "pending";
}

function extractTodos(tc: unknown): ChatTodoItem[] | null {
  const name = toolCallName(tc).toLowerCase();
  if (name !== "updatetodos" && name !== "update_todos" && name !== "readtodos") {
    return null;
  }
  const args = toolCallArgs(tc);
  const list = (args?.todos ?? args?.items) as unknown;
  if (!Array.isArray(list)) return null;
  return list
    .map((item, i) => {
      if (!item || typeof item !== "object") return null;
      const o = item as Record<string, unknown>;
      const content = String(o.content || o.text || o.title || "").trim();
      if (!content) return null;
      return {
        id: o.id != null ? String(o.id) : String(i),
        content,
        status: normalizeTodoStatus(o.status),
      } satisfies ChatTodoItem;
    })
    .filter(Boolean) as ChatTodoItem[];
}

function extractPlanText(tc: unknown): string | null {
  const name = toolCallName(tc).toLowerCase();
  if (name !== "createplan" && name !== "create_plan") return null;
  const args = toolCallArgs(tc);
  const plan = args?.plan ?? args?.content ?? args?.text;
  if (typeof plan === "string" && plan.trim()) return plan.trim();
  return null;
}

function pickToolArgLine(obj: Record<string, unknown>): string | undefined {
  const keys = [
    "command",
    "cmd",
    "path",
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
    "pattern",
    "query",
    "url",
    "glob",
    "glob_pattern",
    "globPattern",
    "description",
    "prompt",
    "title",
    "plan",
    "name",
  ];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const nested = pickToolArgLine(v as Record<string, unknown>);
      if (nested) return nested;
    }
  }
  return undefined;
}

function summarizeTodos(todos: ChatTodoItem[]): string {
  const n = todos.length;
  const done = todos.filter((t) => t.status === "completed").length;
  const active = todos.find((t) => t.status === "inProgress");
  if (active) return `${done}/${n} · ${active.content}`;
  return `${done}/${n} tasks`;
}

function toolCallDetail(tc: unknown): string | undefined {
  const todos = extractTodos(tc);
  if (todos) return summarizeTodos(todos);
  const plan = extractPlanText(tc);
  if (plan) {
    const first = plan.split("\n").find((l) => l.trim()) || "Plan";
    return first.replace(/^#+\s*/, "").slice(0, 120);
  }
  if (!tc || typeof tc !== "object") return undefined;
  const o = tc as Record<string, unknown>;
  const args = toolCallArgs(tc) ?? ((o.args ?? o.input) as unknown);
  if (args == null) return undefined;
  try {
    if (typeof args === "string") {
      const s = args.trim();
      return s.length > 280 ? `${s.slice(0, 280)}…` : s;
    }
    if (typeof args === "object" && !Array.isArray(args)) {
      const nice = pickToolArgLine(args as Record<string, unknown>);
      if (nice) return nice.length > 280 ? `${nice.slice(0, 280)}…` : nice;
      // Avoid dumping raw JSON into the transcript.
      const keys = Object.keys(args as Record<string, unknown>);
      return keys.length ? `${keys.slice(0, 4).join(", ")}${keys.length > 4 ? "…" : ""}` : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function pickArgString(
  args: Record<string, unknown> | null,
  keys: string[],
): string | undefined {
  if (!args) return undefined;
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

function toolFilePath(args: Record<string, unknown> | null): string | undefined {
  return pickArgString(args, [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
    "file",
  ]);
}

function isFileEditTool(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z]/g, "");
  return (
    n === "write" ||
    n === "edit" ||
    n === "strreplace" ||
    n === "searchreplace" ||
    n === "delete" ||
    n === "applypatch" ||
    n === "editfile" ||
    n === "writefile" ||
    n.includes("strreplace") ||
    n.includes("searchreplace")
  );
}

function isShellToolName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z]/g, "");
  return n === "shell" || n === "bash" || n === "awaitshell";
}

/** Pre-edit snapshots keyed by tool callId (cleared on complete). */
const pendingFileBefore = new Map<string, string>();
/** Accumulated shell stdout keyed by callId. */
const shellOutputBuf = new Map<string, string>();

function mapToolCallUpdate(
  tc: unknown,
  callId: unknown,
  status: string,
): Record<string, unknown> {
  const name = toolCallName(tc);
  const todos = extractTodos(tc);
  if (todos) {
    return {
      type: "todo-delta",
      name,
      callId,
      status,
      todos,
      detail: summarizeTodos(todos),
    };
  }
  const plan = extractPlanText(tc);
  if (plan) {
    return {
      type: "plan-delta",
      name,
      callId,
      status,
      plan,
      detail: toolCallDetail(tc),
    };
  }
  const lower = name.toLowerCase();
  if (lower === "task" || lower === "await") {
    const args = toolCallArgs(tc);
    const desc =
      (args && typeof args.description === "string" && args.description) ||
      (args && typeof args.prompt === "string" && args.prompt) ||
      toolCallDetail(tc) ||
      name;
    return {
      type: "task-delta",
      name,
      callId,
      status,
      detail: String(desc).slice(0, 280),
      taskName: String(desc).slice(0, 120),
    };
  }
  const args = toolCallArgs(tc);
  const path = toolFilePath(args);
  const command = isShellToolName(name)
    ? pickArgString(args, ["command", "cmd"])
    : undefined;
  const oldStr = pickArgString(args, [
    "old_string",
    "oldString",
    "old_str",
    "search",
  ]);
  const newStr = pickArgString(args, [
    "new_string",
    "newString",
    "new_str",
    "replace",
  ]);
  const contents = pickArgString(args, ["contents", "content", "text", "new_text"]);
  return {
    type: "tool-delta",
    name,
    callId,
    status,
    detail: toolCallDetail(tc),
    path,
    command,
    oldString: oldStr,
    newString: newStr,
    contents,
    editTool: isFileEditTool(name),
    shellTool: isShellToolName(name),
  };
}

/** Map raw SDK InteractionUpdate (onDelta) → SPA WS events. */
function mapDeltaUpdate(update: unknown): Record<string, unknown> | null {
  if (!update || typeof update !== "object") return null;
  const e = update as Record<string, unknown>;
  const type = String(e.type || "");

  if (type === "text-delta") {
    const text = String(e.text || "");
    return text ? { type: "text-delta", text } : null;
  }
  if (type === "thinking-delta") {
    const text = String(e.text || "");
    return text ? { type: "thinking-delta", text } : null;
  }
  if (type === "thinking-completed") {
    return {
      type: "thinking-completed",
      ms: e.thinkingDurationMs ?? e.ms,
    };
  }
  if (type === "tool-call-started" || type === "partial-tool-call") {
    return mapToolCallUpdate(e.toolCall, e.callId, "running");
  }
  if (type === "tool-call-completed") {
    const tc = e.toolCall;
    const err =
      tc && typeof tc === "object" && (tc as Record<string, unknown>).error
        ? "error"
        : "completed";
    return mapToolCallUpdate(tc, e.callId, err);
  }
  if (type === "shell-output-delta") {
    const text = String(e.text || e.delta || e.chunk || "");
    return text
      ? {
          type: "shell-delta",
          text,
          callId: e.callId,
          sessionId: e.sessionId,
        }
      : null;
  }
  if (type === "step-started" || type === "step-completed") {
    return { type: "status-delta", status: type.replace(/-/g, " ") };
  }
  if (type === "summary-started" || type === "summary-completed" || type === "summary") {
    const text = String(e.text || e.summary || "").trim();
    return text
      ? { type: "status-delta", status: text.slice(0, 160) }
      : { type: "status-delta", status: type.replace(/-/g, " ") };
  }
  if (type === "token-delta" || type === "turn-ended" || type === "user-message-appended") {
    return null;
  }
  if (type === "nested-task" || type === "nested-task-update") {
    return {
      type: "task-delta",
      name: "task",
      status: String(e.status || "running"),
      detail: String(e.text || e.description || "Subagent"),
      taskName: String(e.name || e.text || "Subagent").slice(0, 120),
      callId: e.callId || e.id,
    };
  }
  // Coarse stream() fallbacks (if consumed)
  if (type === "assistant" || type === "message") {
    const message = (e.message || e) as Record<string, unknown>;
    const content = (message.content || []) as Array<Record<string, unknown>>;
    let text = "";
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string") text += block.text;
    }
    // Full snapshot — client/server treat as replace, not append.
    return text ? { type: "text-snapshot", text } : null;
  }
  if (type === "thinking") {
    const text = String(e.text || "");
    return text
      ? {
          type: "thinking-snapshot",
          text,
          ms: e.thinking_duration_ms ?? e.thinkingDurationMs,
        }
      : null;
  }
  if (type === "task") {
    return {
      type: "task-delta",
      name: "task",
      status: String(e.status || "running"),
      detail: String(e.text || "Task"),
      taskName: String(e.text || "Task").slice(0, 120),
    };
  }
  if (type === "tool_call" || type === "tool-call") {
    return mapToolCallUpdate(
      e.toolCall || e,
      e.call_id || e.callId || e.id,
      String(e.status || "running"),
    );
  }
  if (type === "status") {
    return { type: "status-delta", status: e.status || e.text };
  }
  if (type === "usage" || type === "request" || type === "system") {
    return null;
  }
  // Unknown — never dump raw JSON into the transcript.
  return type
    ? { type: "status-delta", status: `update: ${type.replace(/-/g, " ")}` }
    : null;
}

function assistantRoleForMode(mode: string): string {
  if (mode === "ask") return "ask";
  if (mode === "debug") return "debug";
  if (mode === "plan") return "plan";
  return "assistant";
}

function normalizeChatMode(raw: string): string {
  const m = String(raw || "agent").toLowerCase();
  // Recursive is a toggle overlay, not a stored chat mode.
  if (m === "ask" || m === "plan" || m === "debug" || m === "agent") return m;
  return "agent";
}

/** Apply a chat mode mid-conversation (used by homebase_propose_mode). */
export function applyChatMode(opts: {
  projectId: string;
  chatId: string;
  mode: string;
  reason?: string;
  /** When false, skip the status bubble (quiet UI mode clicks). */
  announce?: boolean;
}): { ok: boolean; mode: string; previous?: string } {
  const ws = loadWorkspace(opts.projectId);
  const tab = ws.tabs.find((t) => t.id === opts.chatId);
  if (!tab) return { ok: false, mode: normalizeChatMode(opts.mode) };
  const previous = tab.mode || "agent";
  const mode = normalizeChatMode(opts.mode);
  if (previous === mode) {
    return { ok: true, mode, previous };
  }
  tab.mode = mode;
  tab.updatedAt = Date.now();
  if (opts.announce !== false) {
    tab.messages.push({
      id: randomBytes(6).toString("hex"),
      role: "status",
      text: `Switched to ${mode}${opts.reason ? ` — ${opts.reason}` : ""}`,
      at: Date.now(),
    });
  }
  saveWorkspace(opts.projectId);
  broadcast(opts.projectId, { type: "mode", chatId: opts.chatId, mode });
  broadcast(opts.projectId, { type: "tab", tab });
  return { ok: true, mode, previous };
}

const TEXT_ROLES = new Set(["assistant", "ask", "debug", "plan"]);

/** Close open answer bubbles so later text lands after tools (bottom of the turn). */
function sealStreamingAnswers(tab: ChatTab): void {
  for (const m of tab.messages) {
    if (m.streaming && TEXT_ROLES.has(m.role)) {
      m.streaming = false;
    }
  }
}

function upsertStreamingBubble(
  tab: ChatTab,
  role: string,
  chunk: string,
  mode: "append" | "replace" = "append",
  phase?: "cross_check",
): ChatMsg {
  // Starting assistant-family text closes an open thinking bubble.
  if (role !== "thinking") {
    for (let i = tab.messages.length - 1; i >= 0; i--) {
      const m = tab.messages[i]!;
      if (m.role === "thinking" && m.streaming) {
        m.streaming = false;
        break;
      }
    }
  }
  // Only continue a streaming answer if it is still the newest message.
  // Otherwise (tools ran after it) open a fresh bubble at the bottom.
  let bubble: ChatMsg | undefined;
  const last = tab.messages[tab.messages.length - 1];
  if (last && last.role === role && last.streaming) {
    bubble = last;
  } else {
    // Stale mid-list streaming answer — seal it.
    for (const m of tab.messages) {
      if (m.role === role && m.streaming) m.streaming = false;
    }
  }
  if (!bubble) {
    bubble = {
      id: randomBytes(6).toString("hex"),
      role,
      text: "",
      streaming: true,
      at: Date.now(),
      ...(role === "plan" ? { planState: "open" as const } : {}),
      ...(phase ? { recursivePhase: phase } : {}),
    };
    tab.messages.push(bubble);
  } else if (phase && !bubble.recursivePhase) {
    bubble.recursivePhase = phase;
  }
  bubble.text = mode === "replace" ? chunk : `${bubble.text || ""}${chunk}`;
  bubble.at = Date.now();
  return bubble;
}

/** Ensure the completed answer sits after tools/todos for this turn. */
function placeFinalAnswerAtBottom(
  tab: ChatTab,
  role: string,
  finalText: string,
): void {
  const text = finalText.trim();
  if (!text) return;
  let lastUser = -1;
  for (let i = tab.messages.length - 1; i >= 0; i--) {
    if (tab.messages[i]!.role === "user") {
      lastUser = i;
      break;
    }
  }
  const turnStart = lastUser + 1;
  let lastActivity = -1;
  let lastAnswer = -1;
  for (let i = turnStart; i < tab.messages.length; i++) {
    const m = tab.messages[i]!;
    if (
      m.role === "tool" ||
      m.role === "todo" ||
      m.role === "task" ||
      m.role === "file" ||
      m.role === "thinking"
    ) {
      lastActivity = i;
    }
    if (TEXT_ROLES.has(m.role)) lastAnswer = i;
  }
  // Answer already last (after activity) — update in place.
  if (lastAnswer >= 0 && lastAnswer > lastActivity) {
    const m = tab.messages[lastAnswer]!;
    m.text = text;
    m.streaming = false;
    m.at = Date.now();
    return;
  }
  // Activity after the answer (or no answer yet) — append a bottom bubble.
  tab.messages.push({
    id: randomBytes(6).toString("hex"),
    role,
    text,
    streaming: false,
    at: Date.now(),
    ...(role === "plan" ? { planState: "open" as const } : {}),
  });
}

function upsertTodoBubble(
  tab: ChatTab,
  todos: ChatTodoItem[],
  callId?: string,
): ChatMsg {
  const lastTodo = [...tab.messages].reverse().find((m) => m.role === "todo");
  let bubble =
    (callId
      ? tab.messages.find((m) => m.role === "todo" && m.tool?.callId === callId)
      : undefined) || lastTodo;
  if (!bubble) {
    bubble = {
      id: randomBytes(6).toString("hex"),
      role: "todo",
      text: summarizeTodos(todos),
      at: Date.now(),
      todos,
      tool: callId
        ? { name: "updateTodos", status: "completed", callId, detail: summarizeTodos(todos) }
        : undefined,
    };
    tab.messages.push(bubble);
  } else {
    bubble.todos = todos;
    bubble.text = summarizeTodos(todos);
    bubble.at = Date.now();
    if (callId) {
      bubble.tool = {
        name: "updateTodos",
        status: "completed",
        callId,
        detail: summarizeTodos(todos),
      };
    }
  }
  return bubble;
}

function upsertPlanBubble(tab: ChatTab, plan: string, callId?: string): ChatMsg {
  let bubble =
    (callId
      ? tab.messages.find((m) => m.role === "plan" && m.tool?.callId === callId)
      : undefined) ||
    [...tab.messages].reverse().find((m) => m.role === "plan" && m.planState === "open");
  if (!bubble) {
    bubble = {
      id: randomBytes(6).toString("hex"),
      role: "plan",
      text: plan,
      at: Date.now(),
      planState: "open",
      tool: callId ? { name: "createPlan", status: "completed", callId } : undefined,
    };
    tab.messages.push(bubble);
  } else {
    bubble.text = plan;
    bubble.planState = bubble.planState || "open";
    bubble.at = Date.now();
  }
  return bubble;
}

function upsertTaskBubble(
  tab: ChatTab,
  opts: { status: string; detail: string; name?: string; callId?: string },
): ChatMsg {
  let bubble = opts.callId
    ? tab.messages.find((m) => m.role === "task" && m.tool?.callId === opts.callId)
    : undefined;
  if (!bubble) {
    bubble = {
      id: randomBytes(6).toString("hex"),
      role: "task",
      text: opts.detail,
      at: Date.now(),
      task: { status: opts.status, name: opts.name || opts.detail },
      tool: {
        name: "task",
        status: opts.status,
        detail: opts.detail,
        callId: opts.callId,
      },
    };
    tab.messages.push(bubble);
  } else {
    bubble.text = opts.detail;
    bubble.task = { status: opts.status, name: opts.name || opts.detail };
    if (bubble.tool) {
      bubble.tool.status = opts.status;
      bubble.tool.detail = opts.detail;
    }
    bubble.at = Date.now();
  }
  return bubble;
}

/** Gate used by the chat WebSocket send path. Missing recursive follows the app-wide setting. */
export function chatSendWantsRecursive(msg: Record<string, unknown>): boolean {
  return resolveRecursiveEnabled({
    mode: msg.mode,
    recursive: msg.recursive,
    defaultForNewChats: loadRecursiveSettings().defaultForNewChats,
  });
}

export async function handleCursorMessage(
  projectId: string,
  msg: Record<string, unknown>,
  send: SendFn,
  opts?: { fromFactoryFloor?: boolean },
): Promise<void> {
  const { isFloorManagerTarget } = await import("./bots");
  // Inbox and ordinary Cursor sockets stay closed. The Floor page opens the
  // same chat through the factory Floor socket after it checks floor membership.
  if (!opts?.fromFactoryFloor && isFloorManagerTarget(projectId)) {
    send({
      type: "error",
      error: "open it from its Floor",
      chatId: String(msg.chatId || ""),
      recoverable: false,
    });
    return;
  }
  const ws = loadWorkspace(projectId);
  const type = String(msg.type || "");

  // Bots: sends and stops go through the team engine. Group rooms run one
  // agent per member; one-to-one chats get delivery acks and depth-based effort.
  if (isBotProjectId(projectId) && (type === "send" || type === "cancel")) {
    try {
      const { handleBotChatMessage } = await import("./bot_team");
      if (await handleBotChatMessage(projectId, msg, send)) return;
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      appendTrace("error", `bot chat ${type} failed: ${detail}`, "bots");
      send({
        type: "error",
        error: detail,
        chatId: String(msg.chatId || ""),
        recoverable: true,
      });
      return;
    }
  }

  if (type === "history") {
    const chatId = String(msg.chatId || ws.activeId || "");
    const tab = ws.tabs.find((t) => t.id === chatId);
    if (!tab) {
      send({ type: "history", chatId, messages: [], total: 0, done: true });
      return;
    }
    const beforeId = String(msg.beforeId || "");
    const limit = Number(msg.limit) || 50;
    const page = isBotProjectId(projectId)
      ? historySliceForBots(tab.messages || [], beforeId, limit)
      : historySlice(tab.messages || [], beforeId, limit);
    send(scrubOutbound(projectId, { type: "history", chatId, ...page }));
    return;
  }

  if (type === "ping") {
    send({ type: "pong", t: Date.now() });
    return;
  }

  if (type === "workspace" || !type) {
    try {
      send(workspacePayload(projectId, ws));
    } catch (e) {
      appendTrace(
        "error",
        `workspace send failed: ${e instanceof Error ? e.message : String(e)}`,
        "cursor",
      );
      const fallback = ws.tabs.slice(-1).map((t) => ({
        ...t,
        messages: (t.messages || []).slice(-12).map((m) => ({
          id: m.id,
          role: m.role,
          text: (m.text || "").slice(0, 2000),
        })),
      }));
      send({
        type: "workspace",
        tabs: fallback,
        activeId: ws.activeId || fallback[0]?.id || null,
        configured: cursorConfigured(),
        importable: ws.tabs.length === 0,
      });
    }
    return;
  }

  if (type === "import") {
    ws.tabs = (msg.tabs as ChatTab[]) || [];
    ws.activeId = (msg.activeId as string) || ws.tabs[0]?.id || null;
    saveWorkspace(projectId);
    send({ type: "import-ack", ok: true });
    broadcast(projectId, workspacePayload(projectId, ws));
    return;
  }

  if (type === "new") {
    const tab = createChat(projectId, {
      title: String(msg.title || "New chat"),
      cwd: String(msg.cwd || ""),
      origin: "work",
    });
    send({ type: "tab", tab });
    return;
  }

  if (type === "select") {
    ws.activeId = String(msg.chatId || "");
    saveWorkspace(projectId);
    broadcast(projectId, workspacePayload(projectId, ws));
    return;
  }

  if (type === "delete") {
    const chatId = String(msg.chatId || "");
    const result = deleteChat(projectId, chatId);
    send({
      type: "deleted",
      chatId,
      ok: result.ok,
      deleted: result.deleted,
      activeId: result.activeId,
    });
    return;
  }

  if (type === "send" && chatSendWantsRecursive(msg)) {
    // Recursive overlay from the web chat: checklist → worker → reviewer on THIS chat.
    // Base mode stays Agent/Ask/Plan/Debug (Recursive is not a replacement mode).
    const chatId = String(msg.chatId || ws.activeId || "");
    if (Array.isArray(msg.images) && msg.images.length) {
      send({ type: "error", error: "Recursive does not support image attachments yet — turn it off for this prompt.", chatId });
      return;
    }
    if (Array.isArray(msg.contextPaths) && msg.contextPaths.length) {
      send({ type: "error", error: "Recursive does not support attached files yet — turn it off for this prompt.", chatId });
      return;
    }
    const rawMode = String(msg.mode || "agent").toLowerCase();
    const workerMode =
      rawMode === "ask" || rawMode === "plan" || rawMode === "debug" || rawMode === "agent"
        ? rawMode
        : "agent";
    // Keep the chat on the selected base mode (never store "recursive" as the mode).
    applyChatMode({ projectId, chatId, mode: workerMode, announce: false });
    const prompt = String(msg.prompt || "");
    // Post the user bubble immediately so it stays visible while checklist writing runs.
    const tab = ws.tabs.find((t) => t.id === chatId);
    if (tab && prompt.trim()) {
      const last = tab.messages[tab.messages.length - 1];
      const already =
        last?.role === "user" && String(last.text || "").trim() === prompt.trim();
      if (!already) {
        tab.messages.push({
          id: randomBytes(6).toString("hex"),
          role: "user",
          text: prompt,
          at: Date.now(),
          source: "web",
          model: String(msg.model || defaultModel()),
        });
        tab.updatedAt = Date.now();
        saveWorkspace(projectId);
        broadcast(projectId, { type: "tab", tab });
      }
    }
    void (async () => {
      try {
        const { startCursorJob, noteFollowUpForCorrection } = await import("./cursor_jobs");
        // AC16: may record an OFFER about the previous job (never saves anything), BEFORE the new job exists.
        try {
          noteFollowUpForCorrection({ projectId, chatId, text: prompt, source: "web" });
        } catch {
          /* offers are best-effort */
        }
        await startCursorJob({
          projectId,
          prompt,
          model: String(msg.model || defaultModel()),
          modelParams: parseModelParams(msg.modelParams),
          mode: "recursive",
          workerMode,
          cwd: msg.cwd != null ? String(msg.cwd) : undefined,
          chatId,
          source: "web",
          waitMs: 0,
          recursive: msg.requireChecklistApproval === true ? { requireChecklistApproval: true } : {},
        });
      } catch (e) {
        send({ type: "error", error: e instanceof Error ? e.message : String(e), chatId });
      }
    })();
    return;
  }

  if (type === "send") {
    if (msg.replaceLastUser !== true) {
      // AC16: a typed follow-up may look like a correction of the chat's last Recursive job -> record an OFFER only.
      const offerChat = String(msg.chatId || ws.activeId || "");
      const offerText = String(msg.prompt || "");
      void import("./cursor_jobs")
        .then((m) => m.noteFollowUpForCorrection({ projectId, chatId: offerChat, text: offerText, source: "web" }))
        .catch(() => undefined);
    }
    void startRun(projectId, {
      chatId: String(msg.chatId || ws.activeId || ""),
      prompt: String(msg.prompt || ""),
      model: String(msg.model || defaultModel()),
      modelParams: parseModelParams(msg.modelParams),
      mode: String(msg.mode || "agent"),
      cwd: msg.cwd != null ? String(msg.cwd) : undefined,
      images: normalizeChatImages(msg.images),
      contextPaths: normalizeContextPaths(msg.contextPaths),
      replaceLastUser: msg.replaceLastUser === true,
      queueIfBusy: msg.queueIfBusy !== false,
      source: "web",
    });
    return;
  }

  if (type === "regenerate") {
    const chatId = String(msg.chatId || ws.activeId || "");
    const tab = ws.tabs.find((t) => t.id === chatId);
    if (!tab) {
      send({ type: "error", error: "Chat not found", chatId });
      return;
    }
    let lastUserIdx = -1;
    for (let i = tab.messages.length - 1; i >= 0; i--) {
      if (tab.messages[i]!.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx < 0) {
      send({ type: "error", error: "Nothing to regenerate", chatId });
      return;
    }
    if (await refuseBlockedBotRun(projectId, { chatId })) return;
    const lastUser = tab.messages[lastUserIdx]!;
    const prompt = lastUser.text || "";
    const images = lastUser.images ? [...lastUser.images] : [];
    const contextPaths = lastUser.contextPaths ? [...lastUser.contextPaths] : [];
    const retryFiles = lastUser.files?.length ? normalizeFileRefs(lastUser.files) : undefined;
    tab.messages = tab.messages.slice(0, lastUserIdx);
    saveWorkspace(projectId);
    broadcast(projectId, { type: "tab", tab });
    void startRun(projectId, {
      chatId,
      prompt,
      model: String(msg.model || tab.model || defaultModel()),
      modelParams: parseModelParams(msg.modelParams),
      mode: String(msg.mode || tab.mode || "agent"),
      cwd: tab.cwd || undefined,
      images,
      contextPaths,
      queueIfBusy: false,
      ...(retryFiles ? { userMeta: { files: retryFiles } } : {}),
    });
    return;
  }

  if (type === "cancel") {
    const chatId = String(msg.chatId || "");
    // Explicit Stop drops follow-ups (Cursor Esc). Interject-from-send keeps the queue.
    promptQueues.delete(sessionKey(projectId, chatId));
    const invalidate = msg.invalidate === true || msg.hard === true;
    void (async () => {
      const ok = await cancelRun(projectId, chatId, invalidate);
      try {
        const { cancelCursorJobByChat } = await import("./cursor_jobs");
        await cancelCursorJobByChat(projectId, chatId);
      } catch {
        /* ignore — job may not exist */
      }
      send({ type: "cancelled", ok, chatId, hard: invalidate });
      // If the run loop is still wedged, force-unlock so the UI can idle.
      const key = sessionKey(projectId, chatId);
      if (running.has(key)) {
        try {
          running.get(key)?.abort();
        } catch {
          /* ignore */
        }
      }
    })();
    return;
  }

  if (type === "reset") {
    void cancelRun(projectId, String(msg.chatId || ""), true).then(() => {
      const tab = ws.tabs.find((t) => t.id === msg.chatId);
      if (tab) {
        tab.messages = [];
        tab.agentId = null;
        tab.running = false;
        promptQueues.delete(sessionKey(projectId, String(msg.chatId || "")));
        saveWorkspace(projectId);
        send({ type: "tab", tab });
      }
    });
    return;
  }

  if (type === "approval_policy") {
    setPolicy(String(msg.policy || "ask"));
    const payload = {
      type: "approval-policy",
      policy: getPolicy(),
      pendingApprovals: listPending(),
    };
    send(payload);
    broadcast(projectId, payload);
    return;
  }

  if (type === "approve") {
    const id = String(msg.id || "");
    // Dismiss is the same message with allow:false or denied:true.
    const allow = msg.allow !== false && msg.denied !== true;
    const result = resolveApproval(id, allow, msg.sha != null ? String(msg.sha) : undefined);
    const payload = {
      type: "approval-resolved",
      id,
      ok: result.ok,
      allow,
      // Always present. A refusal with no string is `error: null` (a second
      // approve, or a decide after the card was already expired off the list).
      error: result.ok ? null : (result.error ?? null),
      pendingApprovals: listPending(),
    };
    send(payload);
    broadcast(projectId, payload);
    return;
  }

  if (type === "set_mode") {
    const chatId = String(msg.chatId || ws.activeId || "");
    const mode = normalizeChatMode(String(msg.mode || "agent"));
    const applied = applyChatMode({
      projectId,
      chatId,
      mode,
      announce: msg.announce !== false && msg.quiet !== true,
      reason: msg.reason != null ? String(msg.reason) : undefined,
    });
    if (!applied.ok) {
      send({ type: "error", error: "chat not found" });
      return;
    }
    // applyChatMode already broadcasts mode + tab; ack the requester.
    send({ type: "mode", chatId, mode: applied.mode });
    return;
  }

  if (type === "plan_action") {
    const chatId = String(msg.chatId || ws.activeId || "");
    const messageId = String(msg.messageId || "");
    const action = String(msg.action || "");
    const tab = ws.tabs.find((t) => t.id === chatId);
    if (!tab) {
      send({ type: "error", error: "chat not found" });
      return;
    }
    const planMsg = tab.messages.find((m) => m.id === messageId && m.role === "plan");
    if (!planMsg) {
      send({ type: "error", error: "plan not found" });
      return;
    }
    if (action === "cancel") {
      planMsg.planState = "cancelled";
      tab.updatedAt = Date.now();
      saveWorkspace(projectId);
      broadcast(projectId, { type: "tab", tab });
      send({ type: "plan-ack", chatId, messageId, action: "cancel" });
      return;
    }
    if (action === "build") {
      if (await refuseBlockedBotRun(projectId, { chatId })) return;
      planMsg.planState = "building";
      tab.mode = "agent";
      tab.updatedAt = Date.now();
      saveWorkspace(projectId);
      broadcast(projectId, { type: "mode", chatId, mode: "agent" });
      broadcast(projectId, { type: "tab", tab });
      send({ type: "plan-ack", chatId, messageId, action: "build" });
      const implement =
        "Implement the plan below. Follow it closely; do not ask to re-plan unless blocked.\n\n" +
        String(planMsg.text || "");
      void startRun(projectId, {
        chatId,
        prompt: implement,
        model: String(msg.model || tab.model || defaultModel()),
        mode: "agent",
        cwd: tab.cwd,
      });
      return;
    }
    send({ type: "error", error: "unknown plan action" });
    return;
  }

  if (type === "sudo") {
    const password = String(msg.password || "");
    if (!password) {
      send({ type: "sudo-ack", ok: false, error: "password required" });
      return;
    }
    const persistent = Boolean(msg.persistent);
    const status = persistent
      ? setPersistentSudo(password)
      : setSudo(password, Number(msg.ttlSec) || undefined);
    let fedSession = false;
    const sessionId = msg.sessionId ? String(msg.sessionId) : "";
    if (sessionId && password) {
      try {
        const { writeInput } = await import("./pty");
        // Interactive sudo on a PTY: feed password + newline once vaulted.
        writeInput(sessionId, `${password}\n`);
        fedSession = true;
      } catch {
        /* session may not exist (askpass-only flow) */
      }
    }
    const askpassArmed = Boolean(status.askpassArmed);
    send({
      type: "sudo-ack",
      ok: true,
      ...status,
      fedSession,
      // True when vaulted password is armed for SUDO_ASKPASS (Chat deploy / -A).
      fedAskpass: askpassArmed,
      persistent,
      chatId: msg.chatId,
      sessionId: msg.sessionId,
      callId: msg.callId,
    });
    broadcast(projectId, {
      type: "sudo-ack",
      ok: true,
      ...status,
      fedSession,
      fedAskpass: askpassArmed,
      persistent,
      chatId: msg.chatId,
    });
    return;
  }

  if (type === "sudo_allow") {
    const status = allowSudoUse(msg.id ? String(msg.id) : undefined);
    send({
      type: "sudo-ack",
      ok: Boolean(status.ok !== false),
      ...status,
      fedAskpass: Boolean(status.askpassArmed),
      allowed: true,
    });
    broadcast(projectId, {
      type: "sudo-ack",
      ok: Boolean(status.ok !== false),
      ...status,
      fedAskpass: Boolean(status.askpassArmed),
      allowed: true,
    });
    return;
  }

  if (type === "sudo_deny") {
    const status = denySudoUse(msg.id ? String(msg.id) : undefined);
    send({ type: "sudo-ack", ok: true, ...status, denied: true });
    broadcast(projectId, { type: "sudo-ack", ok: true, ...status, denied: true });
    return;
  }

  if (type === "sudo_clear") {
    clearSudo();
    send({ type: "sudo-ack", ok: true, cleared: true, ttlSec: 0, cached: false });
    return;
  }

  if (type === "sudo_clear_persistent") {
    clearPersistentSudo();
    clearSudo();
    send({
      type: "sudo-ack",
      ok: true,
      cleared: true,
      persistentCleared: true,
      ttlSec: 0,
      cached: false,
    });
    return;
  }

  if (type === "browser_secret") {
    const { browserResolveSecret } = await import("./browser_session");
    const id = String(msg.id || "");
    // Secret value must never be logged or broadcast back.
    const secret = String(msg.secret ?? msg.value ?? "");
    const result = await browserResolveSecret(id, secret);
    send({
      type: "browser-secret-ack",
      id,
      ok: Boolean(result.ok),
      charsTyped: result.charsTyped,
      error: result.error,
      label: result.label,
    });
    broadcast(projectId, {
      type: "browser-secret-ack",
      id,
      ok: Boolean(result.ok),
      charsTyped: result.charsTyped,
      error: result.error,
      label: result.label,
    });
    return;
  }

  if (type === "browser_secret_deny") {
    const { browserDenySecret } = await import("./browser_session");
    const id = msg.id ? String(msg.id) : undefined;
    const result = browserDenySecret(id);
    send({
      type: "browser-secret-ack",
      id,
      ok: true,
      denied: true,
      label: result.label,
    });
    broadcast(projectId, {
      type: "browser-secret-ack",
      id,
      ok: true,
      denied: true,
      label: result.label,
    });
    return;
  }

  if (type === "browser_email_approve") {
    const { browserResolveEmail } = await import("./browser_session");
    const id = String(msg.id || "");
    const result = await browserResolveEmail(id, {
      to: msg.to != null ? String(msg.to) : undefined,
      subject: msg.subject != null ? String(msg.subject) : undefined,
      body: msg.body != null ? String(msg.body) : undefined,
    });
    send({
      type: "browser-email-ack",
      id,
      ok: Boolean(result.ok),
      sent: Boolean(result.sent),
      to: result.to,
      subject: result.subject,
      error: result.error,
      url: result.url,
    });
    broadcast(projectId, {
      type: "browser-email-ack",
      id,
      ok: Boolean(result.ok),
      sent: Boolean(result.sent),
      to: result.to,
      subject: result.subject,
      error: result.error,
    });
    return;
  }

  if (type === "browser_email_deny") {
    const { browserDenyEmail } = await import("./browser_session");
    const id = msg.id ? String(msg.id) : undefined;
    const result = browserDenyEmail(id);
    send({
      type: "browser-email-ack",
      id,
      ok: true,
      denied: true,
      subject: result.subject,
    });
    broadcast(projectId, {
      type: "browser-email-ack",
      id,
      ok: true,
      denied: true,
      subject: result.subject,
    });
    return;
  }

  send(workspacePayload(projectId, ws));
}

/** Public entry for MCP / automation job handoff (same as internal chat send). */
export type CursorRunStartResult = { ok: true } | { ok: false; error: string };

/**
 * Persist a system error row. Bots chat renders `note: "error"`; other system
 * rows are hidden. Returns the stored text, or "" when nothing was written.
 */
export function appendChatErrorNote(projectId: string, chatId: string, message: string): string {
  let text = String(message || "Run failed");
  try {
    const { scrubSecretShapes } = require("./bot_chat_read") as typeof import("./bot_chat_read");
    text = scrubSecretShapes(text);
  } catch {
    /* still record the message */
  }
  text = text.slice(0, 2000);
  if (!projectId || !chatId || !text) return "";
  try {
    const ws = loadWorkspace(projectId);
    let tab = ws.tabs.find((t) => t.id === chatId);
    if (!tab) {
      tab = {
        id: chatId,
        title: "New chat",
        cwd: "",
        messages: [],
        mode: "agent",
        running: false,
        updatedAt: Date.now(),
      };
      ws.tabs.push(tab);
    }
    const last = tab.messages[tab.messages.length - 1];
    if (last?.role === "system" && last.note === "error" && String(last.text || "") === text) return text;
    tab.messages.push({
      id: `hb-start-fail-${randomBytes(4).toString("hex")}`,
      role: "system",
      note: "error",
      text,
      at: Date.now(),
    });
    tab.updatedAt = Date.now();
    saveWorkspace(projectId);
    broadcast(projectId, { type: "tab", tab });
    return text;
  } catch {
    return "";
  }
}

/** Record a start failure on the chat so bot_chat_read (and the UI) can see it. */
export function appendChatStartFailure(projectId: string, chatId: string, message: string): void {
  const text = appendChatErrorNote(projectId, chatId, message || "Run failed to start");
  if (!text) return;
  broadcast(projectId, { type: "error", error: text, chatId, recoverable: true });
}

export async function startCursorRun(
  projectId: string,
  opts: {
    chatId: string;
    prompt: string;
    model: string;
    modelParams?: ModelParamValue[];
    mode: string;
    cwd?: string;
    images?: ChatImage[];
    contextPaths?: string[];
    replaceLastUser?: boolean;
    queueIfBusy?: boolean;
    source?: ChatMsgSource;
    sourceLabel?: string;
    jobId?: string;
    /** Recursive worker runs: keep the chat's picked mode instead of overwriting it with "agent". */
    keepTabMode?: boolean;
    /** Skip posting the user bubble (already posted at recursive kickoff). */
    skipUserMessage?: boolean;
    /** Recursive follow-up after reviewer fail — highlight as cross-check. */
    recursivePhase?: "cross_check";
    /** Recursive worker: sandbox the SDK child so it cannot read the runtime dir. */
    runtimeSandbox?: boolean;
    /** Fired once the user message is posted and the chat is marked running. */
    onStarted?: () => void;
    /**
     * When the chat is busy: true (default) stops the current turn so this
     * prompt runs next (operator steering); false just waits its turn
     * (teammate DMs, routines, follow-ups must not cancel live work).
     */
    interject?: boolean;
    /** Extra fields stamped on the user bubble this run posts. */
    userMeta?: ChatUserMeta;
    /** Skip the done/error inbox notification (orchestrated turns report once, as a team). */
    quiet?: boolean;
    /**
     * Fired once the run has started (agent created or queued) or when start
     * failed (no key, no model, spawn failure, BOT_HOOK_REFUSED, …). The
     * run promise itself still settles only when the turn finishes.
     */
    onStartResult?: (result: CursorRunStartResult) => void;
    /**
     * Recursive overlay. true/false is an explicit choice.
     * Omit to follow the app-wide setting (fresh install: off).
     * Inner recursive worker runs set jobId and are never re-wrapped.
     */
    recursive?: boolean;
  },
): Promise<void> {
  if (await refuseBlockedBotRun(projectId, opts)) return;
  if (!opts.jobId && !opts.runtimeSandbox && !opts.keepTabMode) {
    const on =
      opts.recursive === true
        ? true
        : opts.recursive === false
          ? false
          : resolveRecursiveEnabled({
              mode: opts.mode,
              defaultForNewChats: loadRecursiveSettings().defaultForNewChats,
            });
    if (on) {
      await runAsRecursiveJob(projectId, opts);
      return;
    }
  }
  return startRun(projectId, opts);
}

/**
 * Every run in a bot workspace passes here: room turns, team messages,
 * follow-ups, verify passes, workers, approved actions and direct chat.
 * Non-empty when that bot may not start a new turn.
 */
async function botRunBlockedForProject(projectId: string): Promise<string> {
  const { isBotProjectId } = await import("./bot_chat_wire");
  if (!isBotProjectId(projectId)) return "";
  const { botRunBlockedReason, findBotByProjectId } = await import("./bots");
  return botRunBlockedReason(findBotByProjectId(projectId));
}

/**
 * startRun and startCursorRun both call this first, so send, retry, plan
 * Build, queued prompts and the recursive wrapper are all covered. A blocked
 * chat also drops its whole queue: nothing may fire later on Resume.
 */
async function refuseBlockedBotRun(
  projectId: string,
  opts: { chatId: string; onStartResult?: (result: CursorRunStartResult) => void },
): Promise<boolean> {
  const blocked = await botRunBlockedForProject(projectId);
  if (!blocked) return false;
  const key = sessionKey(projectId, opts.chatId);
  if (promptQueues.has(key)) {
    promptQueues.delete(key);
    broadcast(projectId, { type: "queued", chatId: opts.chatId, position: 0 });
  }
  appendChatStartFailure(projectId, opts.chatId, blocked);
  try {
    opts.onStartResult?.({ ok: false, error: blocked });
  } catch {
    /* botChatSend waiters must not break the caller */
  }
  emitRunSettled({ projectId, chatId: opts.chatId, outcome: "error", error: blocked, hasQueued: false });
  return true;
}

async function runAsRecursiveJob(
  projectId: string,
  opts: {
    chatId: string;
    prompt: string;
    model: string;
    modelParams?: ModelParamValue[];
    mode: string;
    cwd?: string;
    source?: ChatMsgSource;
    sourceLabel?: string;
    onStarted?: () => void;
    onStartResult?: (result: CursorRunStartResult) => void;
  },
): Promise<void> {
  const key = settleKey(projectId, opts.chatId);
  holdSettleChats.add(key);
  const workerMode =
    opts.mode === "ask" || opts.mode === "plan" || opts.mode === "debug" || opts.mode === "agent"
      ? opts.mode
      : "agent";
  try {
    const { startCursorJob, whenCursorJobSettled, getCursorJob } = await import("./cursor_jobs");
    const job = await startCursorJob({
      projectId,
      prompt: opts.prompt,
      model: opts.model,
      modelParams: opts.modelParams,
      mode: "recursive",
      workerMode,
      cwd: opts.cwd,
      chatId: opts.chatId,
      source: opts.source === "web" || opts.source === "system" ? opts.source : "mcp",
      sourceLabel: opts.sourceLabel,
      waitMs: 0,
    });
    opts.onStartResult?.({ ok: true });
    opts.onStarted?.();
    await whenCursorJobSettled(job.id);
    holdSettleChats.delete(key);
    const final = getCursorJob(job.id);
    const status = final?.status;
    const outcome = status === "cancelled" ? "cancelled" : status === "error" ? "error" : "done";
    emitRunSettled({
      projectId,
      chatId: opts.chatId,
      outcome,
      ...(outcome === "error" && final?.error ? { error: final.error } : {}),
      hasQueued: false,
    });
  } catch (e) {
    holdSettleChats.delete(key);
    const error = e instanceof Error ? e.message : String(e);
    opts.onStartResult?.({ ok: false, error });
    emitRunSettled({ projectId, chatId: opts.chatId, outcome: "error", error, hasQueued: false });
    throw e;
  }
}

/** Whitelisted, size-capped copy of caller-supplied user-bubble metadata. */
function userMetaFields(meta: ChatUserMeta | undefined): ChatUserMeta {
  if (!meta) return {};
  const out: ChatUserMeta = {};
  if (meta.fromBot?.id) {
    out.fromBot = {
      id: String(meta.fromBot.id).slice(0, 64),
      name: String(meta.fromBot.name || "").slice(0, 64),
    };
  }
  if (meta.replyTo) out.replyTo = String(meta.replyTo).slice(0, 64);
  if (Array.isArray(meta.mentions) && meta.mentions.length) {
    out.mentions = meta.mentions.map((m) => String(m).slice(0, 64)).slice(0, 12);
  }
  if (meta.clientId) out.clientId = String(meta.clientId).slice(0, 64);
  if (meta.note) out.note = String(meta.note).slice(0, 32);
  if (Array.isArray(meta.files) && meta.files.length) out.files = normalizeFileRefs(meta.files);
  return out;
}

/**
 * 1.27 — the reasoning-depth dial outside rooms. Every Bot run (solo chat, routine, trigger, MCP
 * start, background worker) uses the same level → effort mapping as room turns
 * (resolveBotModelParams → pickDepthModelParams). Parameters the caller already chose win; other
 * projects, "auto", and models that expose no effort-style parameter run as they are.
 */
export async function resolveBotRunModelParams(
  projectId: string,
  model: string,
  given?: ModelParamValue[],
): Promise<ModelParamValue[] | undefined> {
  if (given?.length) return given;
  if (!isBotProjectId(projectId)) return given;
  try {
    const { resolveBotModelParams } = await import("./bot_team");
    return (await resolveBotModelParams(model)) ?? given;
  } catch {
    return given;
  }
}

async function startRun(
  projectId: string,
  opts: {
    chatId: string;
    prompt: string;
    model: string;
    modelParams?: ModelParamValue[];
    mode: string;
    cwd?: string;
    images?: ChatImage[];
    contextPaths?: string[];
    replaceLastUser?: boolean;
    queueIfBusy?: boolean;
    source?: ChatMsgSource;
    sourceLabel?: string;
    jobId?: string;
    keepTabMode?: boolean;
    skipUserMessage?: boolean;
    recursivePhase?: "cross_check";
    runtimeSandbox?: boolean;
    onStarted?: () => void;
    interject?: boolean;
    userMeta?: ChatUserMeta;
    quiet?: boolean;
    onStartResult?: (result: CursorRunStartResult) => void;
  },
): Promise<void> {
  if (await refuseBlockedBotRun(projectId, opts)) return;
  enterSdkWorkerScope({
    chatKey: sessionKey(projectId, opts.chatId),
    jobId: opts.jobId,
  });
  const images = opts.images || [];
  const contextPaths = opts.contextPaths || [];
  let prompt = opts.prompt.trim();
  if (!prompt && images.length) {
    prompt =
      images.length === 1
        ? "Please look at the attached image."
        : `Please look at the ${images.length} attached images.`;
  }
  if (!prompt && contextPaths.length) {
    prompt =
      contextPaths.length === 1
        ? "Please review the attached file."
        : `Please review the ${contextPaths.length} attached paths.`;
  }
  let startNotified = false;
  const notifyStart = (result: CursorRunStartResult) => {
    if (startNotified) return;
    startNotified = true;
    if (!result.ok) {
      appendChatStartFailure(projectId, opts.chatId, result.error);
    }
    try {
      opts.onStartResult?.(result);
    } catch {
      /* botChatSend waiters must not break the run */
    }
  };
  if (!prompt) {
    notifyStart({ ok: false, error: "empty prompt" });
    return;
  }
  if (!cursorConfigured()) {
    const error = "Cursor API key not set — add it in Settings or onboarding";
    notifyStart({ ok: false, error });
    return;
  }
  if (!String(opts.model || "").trim()) {
    notifyStart({ ok: false, error: "No model is configured" });
    return;
  }

  opts.modelParams = await resolveBotRunModelParams(projectId, opts.model, opts.modelParams);

  const ws = loadWorkspace(projectId);
  let tab = ws.tabs.find((t) => t.id === opts.chatId);
  if (!tab) {
    tab = {
      id: opts.chatId || randomBytes(8).toString("hex"),
      title: "New chat",
      cwd: opts.cwd || "",
      messages: [],
      mode: opts.mode,
    };
    ws.tabs.push(tab);
    ws.activeId = tab.id;
    opts.chatId = tab.id;
  }
  const key = sessionKey(projectId, opts.chatId);
  if (running.has(key)) {
    if (opts.queueIfBusy !== false) {
      const q = promptQueues.get(key) || [];
      q.push({
        prompt,
        model: opts.model,
        modelParams: opts.modelParams,
        mode: opts.mode,
        cwd: opts.cwd,
        images,
        contextPaths,
        source: opts.source,
        sourceLabel: opts.sourceLabel,
        jobId: opts.jobId,
        keepTabMode: opts.keepTabMode,
        skipUserMessage: opts.skipUserMessage,
        userMeta: opts.userMeta,
        quiet: opts.quiet,
      });
      promptQueues.set(key, q);
      broadcast(projectId, {
        type: "queued",
        chatId: opts.chatId,
        position: q.length,
        prompt: prompt.slice(0, 120),
      });
      if (opts.interject !== false) {
        // Cursor-like interject: stop the current turn so the follow-up runs next
        // instead of waiting on a hung Task/plan for tens of minutes.
        broadcast(projectId, {
          type: "status-delta",
          chatId: opts.chatId,
          status: "steering…",
        });
        void cancelRun(projectId, opts.chatId, false);
      }
      try {
        opts.onStarted?.();
      } catch {
        /* kickoff waiters must not break the queue */
      }
      notifyStart({ ok: true });
      return;
    }
    broadcast(projectId, {
      type: "error",
      error: "Agent is already working on this chat — wait or press Stop, then retry.",
      chatId: opts.chatId,
      recoverable: true,
      busy: true,
    });
    return;
  }

  // 1.26: per-bot spending cap — at the cap, don't start the run.
  if (isBotProjectId(projectId)) {
    const blocked = await botSpendGate(projectId, opts.chatId);
    if (blocked) {
      if (!opts.skipUserMessage) {
        tab.messages.push({ id: randomBytes(6).toString("hex"), role: "user", text: prompt, at: Date.now(), source: opts.source || "web" });
      }
      if (blocked.notify) {
        tab.messages.push({
          id: `hb-spend-cap-${randomBytes(4).toString("hex")}`,
          role: "system",
          note: "error",
          text: blocked.text,
          at: Date.now(),
        });
      }
      saveWorkspace(projectId);
      broadcast(projectId, { type: "tab", tab });
      broadcast(projectId, { type: "error", error: blocked.text, chatId: opts.chatId, recoverable: true });
      try {
        opts.onStarted?.();
      } catch {
        /* ignore */
      }
      notifyStart({ ok: false, error: blocked.text || "spending cap reached" });
      emitRunSettled({ projectId, chatId: opts.chatId, outcome: "error", error: "spending cap reached", hasQueued: false });
      return;
    }
  }

  if (opts.cwd) tab.cwd = opts.cwd.slice(0, 500);
  if (!opts.keepTabMode) tab.mode = opts.mode;
  tab.model = opts.model;

  if (opts.replaceLastUser) {
    let lastUserIdx = -1;
    for (let i = tab.messages.length - 1; i >= 0; i--) {
      if (tab.messages[i]!.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) tab.messages = tab.messages.slice(0, lastUserIdx);
  }

  const userCount = tab.messages.filter((m) => m.role === "user").length;
  if (userCount === 0 && (tab.title === "New chat" || tab.title.startsWith("./"))) {
    tab.title = prompt.slice(0, 32) + (prompt.length > 32 ? "…" : "");
  }
  const msgSource: ChatMsgSource = opts.source || "web";
  const lastMsg = tab.messages[tab.messages.length - 1];
  const duplicateUser =
    lastMsg?.role === "user" && String(lastMsg.text || "").trim() === prompt.trim();
  if (!opts.skipUserMessage && !duplicateUser) {
    tab.messages.push({
      id: randomBytes(6).toString("hex"),
      role: "user",
      text: prompt,
      at: Date.now(),
      source: msgSource,
      model: opts.model,
      ...(opts.sourceLabel ? { sourceLabel: opts.sourceLabel.slice(0, 64) } : {}),
      ...(opts.jobId ? { jobId: opts.jobId.slice(0, 32) } : {}),
      ...(opts.recursivePhase ? { recursivePhase: opts.recursivePhase } : {}),
      ...(images.length ? { images } : {}),
      ...(contextPaths.length ? { contextPaths } : {}),
      ...userMetaFields(opts.userMeta),
    });
  } else if (duplicateUser && opts.jobId && lastMsg) {
    // Attach job meta onto the already-posted user bubble.
    lastMsg.jobId = opts.jobId.slice(0, 32);
    if (opts.sourceLabel) lastMsg.sourceLabel = opts.sourceLabel.slice(0, 64);
    lastMsg.source = msgSource;
    if (opts.recursivePhase) lastMsg.recursivePhase = opts.recursivePhase;
  } else if (duplicateUser && lastMsg && opts.userMeta) {
    // Same text resent (retry): keep one bubble, adopt the newest client id.
    Object.assign(lastMsg, userMetaFields(opts.userMeta));
  }
  if (opts.recursivePhase === "cross_check") runRecursivePhase.set(key, "cross_check");
  else runRecursivePhase.delete(key);
  tab.running = true;
  tab.updatedAt = Date.now();
  recordLiveRunMeta(projectId, opts.chatId, {
    source: opts.source,
    sourceLabel: opts.sourceLabel,
    cwd: opts.cwd || tab.cwd || "",
    agentId: tab.agentId || undefined,
  });
  saveWorkspace(projectId);
  broadcast(projectId, { type: "tab", tab });
  broadcast(projectId, { type: "run", chatId: opts.chatId, model: opts.model });

  const ac = new AbortController();
  running.set(key, ac);
  clearLastCursorRunError(key);
  capStopReasons.delete(key);
  /** Correlation id shown with any error for this turn and written to the logs. */
  const runRef = newErrorRef();
  /** Stream updates seen so far (a retry is only safe before the first one). */
  let deltaCount = 0;
  let attempts = 1;
  /** SDK worker processes started for this turn; closed when it settles. */
  const workerAgents: Array<{ close?: () => unknown }> = [];
  try {
    opts.onStarted?.();
  } catch {
    /* kickoff waiters must not break the run */
  }

  // Bot workspaces: stop a run that has gone silent so a wedged agent can never
  // leave the chat (or a whole team room waiting on it) "working" forever.
  let outcome: CursorRunSettled["outcome"] = "done";
  let outcomeError = "";
  let stalled = false;
  let sawToken = false;
  let firstTokenTimedOut = false;
  const firstTokenMs = botFirstTokenMs(projectId);
  let firstTokenTimer: ReturnType<typeof setTimeout> | null = null;
  let rejectFirstToken: ((e: Error) => void) | null = null;
  const firstTokenBarrier = new Promise<never>((_, reject) => {
    rejectFirstToken = reject;
  });
  // The barrier rejects only on timeout. If send() already won the race, that
  // rejection must not become an unhandledRejection.
  void firstTokenBarrier.catch(() => undefined);
  const clearFirstTokenTimer = () => {
    if (firstTokenTimer) clearTimeout(firstTokenTimer);
    firstTokenTimer = null;
  };
  const noteFirstToken = () => {
    if (sawToken) return;
    sawToken = true;
    clearFirstTokenTimer();
  };
  const armFirstTokenTimer = () => {
    if (firstTokenMs <= 0 || firstTokenTimer || sawToken) return;
    firstTokenTimer = setTimeout(() => {
      if (sawToken || ac.signal.aborted || firstTokenTimedOut) return;
      firstTokenTimedOut = true;
      appendTrace(
        "warn",
        `bot run ${key} produced no tokens within ${Math.max(1, Math.round(firstTokenMs / 1000))}s — stopping`,
        "cursor",
      );
      ac.abort();
      rejectFirstToken?.(new Error(botFirstTokenTimeoutMessage(firstTokenMs)));
    }, firstTokenMs);
    if (firstTokenTimer && typeof firstTokenTimer === "object" && "unref" in firstTokenTimer) {
      firstTokenTimer.unref();
    }
  };
  runActivityAt.set(key, Date.now());
  const stallMs = cursorRunStallMs(projectId, opts.jobId);
  const toolStallMs = botToolStallMs();
  const toolsInFlight = new Set<string>();
  let stalledLimitMs = stallMs;
  const stallTimer =
    stallMs > 0
      ? setInterval(
          () => {
            if (stalled || ac.signal.aborted) return;
            if (
              !botRunIdleTooLong({
                now: Date.now(),
                lastActivityAt: runActivityAt.get(key) || 0,
                stallMs,
                toolsInFlight: toolsInFlight.size,
                toolStallMs,
              })
            ) {
              return;
            }
            stalled = true;
            stalledLimitMs = botRunIdleLimitMs({
              stallMs,
              toolsInFlight: toolsInFlight.size,
              toolStallMs,
            });
            appendTrace(
              "warn",
              `${isBotProjectId(projectId) ? "bot" : "job"} run ${key} had no activity for ${Math.round(stalledLimitMs / 1000)}s ` +
                `(${toolsInFlight.size} tool call(s) running) — stopping`,
              "cursor",
            );
            ac.abort();
          },
          Math.min(15_000, Math.max(200, Math.floor(stallMs / 4))),
        )
      : null;
  if (stallTimer && typeof stallTimer === "object" && "unref" in stallTimer) {
    stallTimer.unref();
  }

  const project = loadProjects().get(projectId);
  const cwd = tab.cwd || project?.path || process.cwd();
  /** MCP jobs must observe run failures (empty/done was HB-R3-01). */
  const failJobRun = Boolean(opts.jobId);
  let jobRunFailure: Error | null = null;
  let cliUsageNoted = false;
  const noteCliUsage = async (cliResult: unknown) => {
    if (!opts.jobId || cliUsageNoted) return;
    cliUsageNoted = true;
    try {
      const { usageFromCliResult } = await import("./cursor_job_usage");
      const { recordCursorJobUsage } = await import("./cursor_jobs");
      recordCursorJobUsage(
        opts.jobId,
        usageFromCliResult(cliResult, opts.model, { source: "cursor" }),
      );
    } catch {
      /* a usage write must not fail the run */
    }
  };

  /** Build the SDK prompt; fresh bot sessions get prior turns from the transcript. */
  const buildWrapped = (freshSession: boolean): string => {
    const hist =
      freshSession && isBotProjectId(projectId)
        ? botFreshSessionHistoryAppendix(tab.messages, prompt)
        : "";
    const withContext =
      hist +
      prompt +
      buildContextAppendix(projectId, contextPaths) +
      attachmentPromptAppendix(opts.userMeta?.files);
    return wrapPrompt(withContext, projectId, {
      chatId: opts.chatId,
      cwd,
    });
  };

  const buildSdkMessage = (text: string) =>
    images.length > 0 ? { text, images: toSdkImages(images) } : text;

  try {
    const ids = loadAgentIds();
    let storedId = ids[key] || tab.agentId || null;

    // After homebased restart / crashed wait(), SDK sqlite may still mark a run
    // active while Home Base's in-memory lock is free. Clear orphans before send.
    if (storedId) {
      const n = await clearStuckAgentRuns(storedId, cwd);
      if (n > 0) {
        appendTrace(
          "info",
          `cleared ${n} stuck SDK run(s) for ${storedId} before send`,
          "cursor",
        );
      }
    }

    const makeAgent = async (agentId: string | null) => {
      const made = await createAgentHandle({
        projectId,
        chatId: opts.chatId,
        cwd,
        model: opts.model,
        modelParams: opts.modelParams,
        mode: opts.mode,
        agentId,
        runtimeSandbox: opts.runtimeSandbox,
      });
      if (isSdkWorkerHandle(made.agent)) workerAgents.push(made.agent as { close?: () => unknown });
      return made;
    };

    // 1.26: all connectors removed since the last turn → the SDK can't resume
    // with fewer options, so start fresh on purpose and say so in the chat.
    const connectorSig = await botConnectorSignatureFor(projectId);
    if (connectorSig !== undefined) {
      const { connectorSessionShouldReset, CONNECTOR_RESET_NOTE } = await import("./bot_mcp_wiring");
      if (connectorSessionShouldReset(tab.botConnectorSig, connectorSig, !!storedId)) {
        appendTrace("info", `bot chat ${key}: connectors removed — fresh agent session`, "bots");
        storedId = null;
        tab.agentId = null;
        tab.messages.push({
          id: `hb-connector-reset-${randomBytes(4).toString("hex")}`,
          role: "system",
          // `note` is what the Bots chat renders; system rows without it are hidden.
          note: "info",
          text: CONNECTOR_RESET_NOTE,
          at: Date.now(),
        });
        saveWorkspace(projectId);
        broadcast(projectId, { type: "tab", tab });
      }
    }

    let { agent } = await makeAgent(storedId);
    notifyStart({ ok: true });
    if (connectorSig !== undefined) tab.botConnectorSig = connectorSig;
    let agentId =
      (agent as { agentId?: string }).agentId ||
      (agent as { agent_id?: string }).agent_id ||
      storedId ||
      undefined;
    // Resume keeps SDK context; a new agent id (or no prior id) is a fresh session.
    const freshSession = !storedId || !agentId || agentId !== storedId;
    if (freshSession && isBotProjectId(projectId) && storedId) {
      appendTrace(
        "info",
        `bot chat ${key}: resume miss — fresh session with transcript appendix`,
        "bots",
      );
    }
    let wrapped = buildWrapped(freshSession);
    if (agentId) {
      tab.agentId = agentId;
      ids[key] = agentId;
      saveAgentIds(ids);
      broadcast(projectId, {
        type: "agent",
        agentId,
        chatId: opts.chatId,
        mode: opts.mode,
      });
    }

    // Token-level streaming requires onDelta — run.stream() only emits coarse steps.
    let sdkMessage = buildSdkMessage(wrapped);
    const textRole = assistantRoleForMode(opts.mode);
    const phase = () => runRecursivePhase.get(key);
    const sendOpts = {
      mode: opts.mode === "plan" ? "plan" : "agent",
      onDelta: async ({ update }: { update: Record<string, unknown> }) => {
        deltaCount++;
        runActivityAt.set(key, Date.now());
        noteToolCallUpdate(toolsInFlight, update);
        noteFirstToken();
        if (ac.signal.aborted) return;
        try {
          recordUsageFromUpdate(update, {
            projectId,
            chatId: opts.chatId,
            model: opts.model,
          });
        } catch {
          /* ignore */
        }
        if (isBotProjectId(projectId)) void botSpendObserve(projectId, opts.chatId, update);
        const mapped = mapDeltaUpdate(update);
        if (!mapped) return;
        mapped.chatId = opts.chatId;

        if (mapped.type === "text-delta" || mapped.type === "text-snapshot") {
          const how = mapped.type === "text-snapshot" ? "replace" : "append";
          const bubble = upsertStreamingBubble(
            tab,
            textRole,
            String(mapped.text || ""),
            how,
            phase(),
          );
          mapped.role = textRole;
          // The server's bubble id lets clients upsert by id instead of guessing
          // which local bubble a delta belongs to (no duplicates after resync).
          mapped.msgId = bubble.id;
          // 1.26: scrub injected secrets, holding back a possibly split value.
          if (streamSecretsFor(projectId)) {
            bubble.text = scrubText(projectId, bubble.text);
            mapped.text =
              how === "append"
                ? scrubChunk(projectId, `text:${bubble.id}`, String(mapped.text || ""))
                : scrubText(projectId, String(mapped.text || ""), true);
            if (how === "append" && !mapped.text) return;
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "thinking-delta" || mapped.type === "thinking-snapshot") {
          const how = mapped.type === "thinking-snapshot" ? "replace" : "append";
          const thought = upsertStreamingBubble(tab, "thinking", String(mapped.text || ""), how, phase());
          if (streamSecretsFor(projectId)) {
            thought.text = scrubText(projectId, thought.text);
            mapped.text =
              how === "append"
                ? scrubChunk(projectId, `thinking:${thought.id}`, String(mapped.text || ""))
                : scrubText(projectId, String(mapped.text || ""), true);
            if (how === "append" && !mapped.text) {
              scheduleSaveWorkspace(projectId);
              return;
            }
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "thinking-completed") {
          const thinking = tab.messages.find((m) => m.role === "thinking" && m.streaming);
          if (thinking) {
            thinking.streaming = false;
            if (typeof mapped.ms === "number") thinking.durationMs = mapped.ms as number;
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "todo-delta") {
          sealStreamingAnswers(tab);
          const todos = Array.isArray(mapped.todos)
            ? (mapped.todos as ChatTodoItem[])
            : [];
          if (todos.length) {
            upsertTodoBubble(
              tab,
              todos,
              mapped.callId ? String(mapped.callId) : undefined,
            );
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "plan-delta") {
          // Structured plan card is the answer — still seal freeform text above tools.
          sealStreamingAnswers(tab);
          const plan = String(mapped.plan || "");
          if (plan.trim()) {
            upsertPlanBubble(
              tab,
              plan,
              mapped.callId ? String(mapped.callId) : undefined,
            );
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "task-delta") {
          sealStreamingAnswers(tab);
          const taskBubble = upsertTaskBubble(tab, {
            status: String(mapped.status || "running"),
            detail: String(mapped.detail || mapped.taskName || "Task"),
            name: mapped.taskName ? String(mapped.taskName) : undefined,
            callId: mapped.callId ? String(mapped.callId) : undefined,
          });
          mapped.msgId = taskBubble.id;
          if (isBotProjectId(projectId)) {
            const st = String(mapped.status || "running").toLowerCase();
            mapped.step = {
              id: taskBubble.id,
              kind: "tool",
              label: `Subtask: ${String(mapped.taskName || mapped.detail || "work")}`.slice(0, 160),
              status:
                st === "running" || st === "pending"
                  ? "running"
                  : st === "error" || st === "failed"
                    ? "error"
                    : st === "cancelled"
                      ? "stopped"
                      : "done",
            } satisfies BotStep;
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "tool-delta") {
          sealStreamingAnswers(tab);
          const callId = mapped.callId ? String(mapped.callId) : "";
          const name = String(mapped.name || "tool");
          const status = String(mapped.status || "running");
          const detail =
            mapped.detail != null ? String(mapped.detail) : undefined;
          const path =
            mapped.path != null ? String(mapped.path) : undefined;
          const command =
            mapped.command != null ? String(mapped.command) : undefined;
          const editTool = Boolean(mapped.editTool);
          const shellTool = Boolean(mapped.shellTool);

          // Snapshot file before AI edit (best-effort).
          if (
            editTool &&
            path &&
            callId &&
            (status === "running" || status === "pending") &&
            !pendingFileBefore.has(callId)
          ) {
            try {
              const project = loadProjects().get(projectId);
              if (project) {
                const abs = path.startsWith("/")
                  ? path
                  : `${(opts.cwd || project.path).replace(/\/$/, "")}/${path}`;
                const data = readFile(project, abs);
                pendingFileBefore.set(callId, data.content);
              }
            } catch {
              pendingFileBefore.set(callId, "");
            }
          }

          let before =
            callId && pendingFileBefore.has(callId)
              ? pendingFileBefore.get(callId)
              : undefined;
          let after: string | undefined;
          if (editTool && (status === "completed" || status === "error")) {
            const oldStr =
              mapped.oldString != null ? String(mapped.oldString) : "";
            const newStr =
              mapped.newString != null ? String(mapped.newString) : "";
            const contents =
              mapped.contents != null ? String(mapped.contents) : "";
            if (contents) {
              after = contents;
            } else if (before != null && oldStr) {
              const idx = before.indexOf(oldStr);
              if (idx >= 0) {
                after =
                  before.slice(0, idx) + newStr + before.slice(idx + oldStr.length);
              }
            }
            if (after == null && path) {
              try {
                const project = loadProjects().get(projectId);
                if (project) {
                  const abs = path.startsWith("/")
                    ? path
                    : `${(opts.cwd || project.path).replace(/\/$/, "")}/${path}`;
                  after = readFile(project, abs).content;
                }
              } catch {
                /* ignore */
              }
            }
            if (callId) pendingFileBefore.delete(callId);
          }

          let output: string | undefined;
          if (shellTool && callId) {
            output = shellOutputBuf.get(callId);
            if (status === "completed" || status === "error") {
              shellOutputBuf.delete(callId);
            }
          }

          let toolMsg = callId
            ? tab.messages.find((m) => m.role === "tool" && m.tool?.callId === callId)
            : undefined;
          const toolFields = {
            name,
            status,
            detail: detail ?? toolMsg?.tool?.detail,
            callId: callId || toolMsg?.tool?.callId,
            path: path || toolMsg?.tool?.path,
            command: command || toolMsg?.tool?.command,
            output: output ?? toolMsg?.tool?.output,
            before: before ?? toolMsg?.tool?.before,
            after: after ?? toolMsg?.tool?.after,
          };
          if (!toolMsg) {
            const p = phase();
            toolMsg = {
              id: randomBytes(6).toString("hex"),
              role: "tool",
              text: "",
              at: Date.now(),
              tool: toolFields,
              ...(p ? { recursivePhase: p } : {}),
            };
            tab.messages.push(toolMsg);
          } else {
            toolMsg.tool = toolFields;
            toolMsg.at = Date.now();
            const p = phase();
            if (p && !toolMsg.recursivePhase) toolMsg.recursivePhase = p;
          }

          // Dedicated file bubble for completed AI edits (click → diff editor).
          if (
            editTool &&
            path &&
            status === "completed" &&
            (before != null || after != null)
          ) {
            tab.messages.push({
              id: randomBytes(6).toString("hex"),
              role: "file",
              text: "",
              at: Date.now(),
              file: {
                path,
                action: name,
                before,
                after,
              },
            });
            mapped.file = { path, action: name, before, after };
          }

          mapped.path = toolFields.path;
          mapped.command = toolFields.command;
          mapped.output = toolFields.output;
          mapped.before = toolFields.before;
          mapped.after = toolFields.after;
          mapped.msgId = toolMsg.id;
          // Bots show a one-line activity trail, never tool payloads.
          if (isBotProjectId(projectId)) {
            mapped.step = stepFromTool(toolFields, toolMsg.id);
          }
          scheduleSaveWorkspace(projectId);
          broadcast(projectId, mapped);
          return;
        }
        if (mapped.type === "shell-delta") {
          const callId = mapped.callId ? String(mapped.callId) : "";
          const chunk = String(mapped.text || "");
          if (callId && chunk) {
            const prev = shellOutputBuf.get(callId) || "";
            const next = (prev + chunk).slice(-80_000);
            shellOutputBuf.set(callId, next);
            const toolMsg = tab.messages.find(
              (m) => m.role === "tool" && m.tool?.callId === callId,
            );
            if (toolMsg?.tool) {
              toolMsg.tool.output = next;
              mapped.output = next;
            }
            if (streamSecretsFor(projectId)) {
              mapped.text = scrubChunk(projectId, `shell:${callId}`, chunk);
              if (toolMsg?.tool) toolMsg.tool.output = scrubText(projectId, next);
              mapped.output = scrubText(projectId, next, true);
            }
          }
          broadcast(projectId, mapped);
          return;
        }
        broadcast(projectId, mapped);
      },
    };

    const sendWithWatch = (ag: typeof agent): Promise<AgentRun> => {
      const p = ag.send(sdkMessage, sendOpts);
      void p
        .then((late) => {
          if (firstTokenTimedOut) void Promise.resolve(late.cancel?.()).catch(() => undefined);
        })
        .catch(() => undefined);
      return firstTokenMs > 0 ? Promise.race([p, firstTokenBarrier]) : p;
    };

    armFirstTokenTimer();
    const announceAgentId = (nextId: string | undefined) => {
      agentId = nextId;
      if (!nextId) return;
      tab.agentId = nextId;
      ids[key] = nextId;
      saveAgentIds(ids);
      broadcast(projectId, {
        type: "agent",
        agentId: nextId,
        chatId: opts.chatId,
        mode: opts.mode,
      });
    };
    /** Send once; when the agent is busy, clear the stuck run, then fall back to a fresh agent. */
    const sendRecoveringBusy = async (): Promise<AgentRun> => {
      try {
        return await sendWithWatch(agent);
      } catch (sendErr) {
        if (!isAgentBusyError(sendErr) || !agentId) throw sendErr;
        appendTrace(
          "warn",
          `agent busy on send (${agentId}); clearing stuck run and retrying`,
          "cursor",
        );
        broadcast(projectId, {
          type: "status-delta",
          chatId: opts.chatId,
          status: "clearing stuck run…",
        });
        await clearStuckAgentRuns(agentId, cwd);
        try {
          return await sendWithWatch(agent);
        } catch (retryErr) {
          if (!isAgentBusyError(retryErr)) throw retryErr;
          // Last resort: drop the stuck agent id and start a fresh conversation thread.
          appendTrace(
            "warn",
            `agent still busy after cancel (${agentId}); creating new agent`,
            "cursor",
          );
          delete ids[key];
          tab.agentId = null;
          saveAgentIds(ids);
          ;({ agent } = await makeAgent(null));
          announceAgentId(
            (agent as { agentId?: string }).agentId ||
              (agent as { agent_id?: string }).agent_id,
          );
          // Fresh agent after a stuck resume — restore earlier turns into the prompt.
          wrapped = buildWrapped(true);
          sdkMessage = buildSdkMessage(wrapped);
          return await sendWithWatch(agent);
        }
      }
    };
    /** New agent handle after a thrown failure (its SDK worker may be gone); resumes the same thread. */
    const renewAgent = async () => {
      const prev = agent as { close?: () => unknown };
      const owned = workerAgents.indexOf(prev);
      if (owned >= 0) {
        workerAgents.splice(owned, 1);
        void Promise.resolve()
          .then(() => prev.close?.())
          .catch(() => undefined);
      }
      if (agentId) await raceTimeout(clearStuckAgentRuns(agentId, cwd).catch(() => 0), CANCEL_SDK_MS, 0);
      ;({ agent } = await makeAgent(agentId || null));
      const nextId =
        (agent as { agentId?: string }).agentId || (agent as { agent_id?: string }).agent_id;
      if (nextId && nextId !== agentId) {
        announceAgentId(nextId);
        wrapped = buildWrapped(true);
        sdkMessage = buildSdkMessage(wrapped);
      }
    };

    // Abort → cancel the run; otherwise wait for completion.
    const abortWait = new Promise<void>((resolve) => {
      if (ac.signal.aborted) {
        resolve();
        return;
      }
      ac.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    const maxRetries = chatRetryMax();
    let run: AgentRun | null = null;
    let waitPromise: Promise<AgentRunResult> = Promise.resolve({ status: "cancelled" });
    let raced: { kind: "done"; r: AgentRunResult } | { kind: "abort" } = { kind: "abort" };
    for (;;) {
      const deltasBefore = deltaCount;
      let threw = false;
      let thrown: unknown;
      let failure: AgentErrorInfo | null = null;
      try {
        const thisRun = await sendRecoveringBusy();
        run = thisRun;
        liveRuns.set(key, thisRun);
        waitPromise = thisRun.wait();
        void waitPromise.catch(() => undefined);
        raced = await Promise.race([
          waitPromise.then((r) => ({ kind: "done" as const, r })),
          abortWait.then(() => ({ kind: "abort" as const })),
        ]);
        if (raced.kind === "done") {
          const st = String(raced.r?.status || "").toLowerCase();
          if (st === "error" || st === "failed") failure = classifyRunResultError(raced.r, runRef);
        }
      } catch (e) {
        threw = true;
        thrown = e;
        failure = classifyAgentError(e, { ref: runRef });
      }
      if (!failure) break;
      const retry = shouldRetryChatRun(failure, {
        retriesDone: attempts - 1,
        sawOutput: deltaCount > deltasBefore,
        aborted: ac.signal.aborted || firstTokenTimedOut || stalled || capStopReasons.has(key),
        maxRetries,
      });
      if (!retry) {
        if (threw) throw thrown;
        break;
      }
      const delay = chatRetryDelayMs(attempts, failure);
      appendTrace(
        "warn",
        `cursor run ${key} ref=${runRef} attempt ${attempts} failed (${failure.label}: ${failure.reason}); retrying in ${delay}ms`,
        "cursor",
      );
      const retryNote = `${failure.label} — retrying (attempt ${attempts + 1} of ${maxRetries + 1})…`;
      broadcast(projectId, {
        type: "status-delta",
        chatId: opts.chatId,
        status: retryNote,
        text: retryNote,
      });
      liveRuns.delete(key);
      run = null;
      await sleepUnlessAborted(delay, ac.signal);
      if (ac.signal.aborted) {
        raced = { kind: "abort" };
        waitPromise = Promise.resolve({ status: "cancelled" });
        break;
      }
      attempts++;
      if (threw) await renewAgent();
    }

    if (raced.kind === "abort") {
      try {
        await raceTimeout(
          Promise.resolve(run?.cancel?.()),
          CANCEL_SDK_MS,
          undefined,
        );
      } catch {
        /* ignore */
      }
      if (agentId) {
        try {
          await raceTimeout(clearStuckAgentRuns(agentId, cwd), CANCEL_SDK_MS, 0);
        } catch {
          /* ignore */
        }
      }
    }
    // Critical: never await wait() unbound after cancel — hung Task/subagents
    // previously left running/tab.running stuck and UI on "stopping…".
    const result: AgentRunResult =
      raced.kind === "done"
        ? raced.r
        : await settleCancelledRun(waitPromise);
    await noteCliUsage(result);

    for (const m of tab.messages) {
      if (m.streaming) m.streaming = false;
    }
    // Prefer final assistant text from the run when present — always at bottom
    // of the turn (after tools), not stuck above the activity trail.
    const finalText =
      typeof result.result === "string" ? result.result.trim() : "";
    if (finalText) {
      placeFinalAnswerAtBottom(tab, assistantRoleForMode(opts.mode), finalText);
    }
    // Ensure no tool/task bubble is left "running" after a clean finish.
    finalizeInterruptedTools(tab, "cancelled");

    const runStatus = String(result?.status || "").toLowerCase();
    const capStop = capStopReasons.get(key);
    if (capStop) {
      capStopReasons.delete(key);
      const info = classifyAgentError(
        { hbSource: "homebase", hbReason: capStop },
        { ref: runRef },
      );
      const detail = formatAgentError(info);
      outcome = "error";
      outcomeError = detail;
      setLastCursorRunError(key, detail);
      appendChatErrorNote(projectId, opts.chatId, detail);
      broadcast(projectId, {
        type: "error",
        error: detail,
        chatId: opts.chatId,
        recoverable: true,
        ...agentErrorEventFields(info),
      });
      if (!opts.quiet) {
        pushNotification("Cursor worker stopped", detail.slice(0, 160), {
          level: "error",
          category: "cursor",
          meta: { projectId, chatId: opts.chatId },
        });
      }
      jobRunFailure = new Error(detail);
    } else if (firstTokenTimedOut) {
      const info = firstTokenTimeoutInfo(firstTokenMs, runRef);
      const detail = formatAgentError(info);
      outcome = "error";
      outcomeError = detail;
      setLastCursorRunError(key, detail);
      appendChatErrorNote(projectId, opts.chatId, detail);
      broadcast(projectId, {
        type: "error",
        error: detail,
        chatId: opts.chatId,
        recoverable: true,
        firstToken: true,
        ...agentErrorEventFields(info),
      });
      if (!opts.quiet) {
        pushNotification("Bot stalled", detail.slice(0, 120), {
          level: "error",
          category: "cursor",
          meta: { projectId, chatId: opts.chatId },
        });
      }
      jobRunFailure = new Error(detail);
    } else if (stalled) {
      const mins = Math.max(1, Math.round(stalledLimitMs / 60_000));
      const info = classifyAgentError(
        {
          hbSource: "timeout",
          hbTimer: isBotProjectId(projectId) ? "bot inactivity timer" : "job inactivity timer",
          hbLimitMs: stalledLimitMs,
          hbReason:
            `Stopped after ${mins} min with no activity so this chat does not hang. ` +
            `Send a message to pick it back up.`,
        },
        { ref: runRef },
      );
      const detail = formatAgentError(info);
      outcome = "error";
      outcomeError = detail;
      setLastCursorRunError(key, detail);
      broadcast(projectId, {
        type: "error",
        error: detail,
        chatId: opts.chatId,
        recoverable: true,
        stalled: true,
        ...agentErrorEventFields(info),
      });
      if (!opts.quiet) {
        pushNotification(isBotProjectId(projectId) ? "Bot stalled" : "Job stalled", detail.slice(0, 120), {
          level: "error",
          category: "cursor",
          meta: { projectId, chatId: opts.chatId },
        });
      }
      jobRunFailure = new Error(detail);
    } else if (runStatus === "error" || runStatus === "failed") {
      const info = withAttemptCount(classifyRunResultError(result, runRef), attempts);
      const detail = formatAgentError(info);
      outcome = "error";
      outcomeError = detail;
      setLastCursorRunError(key, detail);
      appendTrace(
        "error",
        `cursor run ${key} ref=${runRef} ${info.source}: ${trimAgentError(result.error?.message) || runStatus}`,
        "cursor",
      );
      if (info.source !== "provider") appendChatErrorNote(projectId, opts.chatId, detail);
      broadcast(projectId, {
        type: "error",
        error: detail,
        chatId: opts.chatId,
        recoverable: true,
        ...agentErrorEventFields(info),
      });
      if (!opts.quiet) {
        pushNotification(info.label, detail.slice(0, 160), {
          level: "error",
          category: "cursor",
          meta: { projectId, chatId: opts.chatId, ref: runRef, source: info.source },
        });
      }
      jobRunFailure = new Error(detail);
    } else {
      if (raced.kind === "abort" || runStatus === "cancelled") outcome = "cancelled";
      broadcast(projectId, {
        type: "done",
        chatId: opts.chatId,
        status: result?.status || "ok",
      });
      if (!opts.quiet) {
        pushNotification("Cursor done", tab.title || "Chat finished", {
          level: "success",
          category: "cursor",
          meta: { projectId, chatId: opts.chatId },
        });
      }
    }
    // HB-OWN-02 backstop: SDK jobs prefer a setpriv owner child, but still
    // repair any root-owned leftovers so the checkout owner can commit.
    try {
      repairProjectOwnership(cwd);
    } catch {
      /* best-effort */
    }
  } catch (e) {
    await noteCliUsage(null);
    const err = e instanceof Error ? e.message : String(e);
    const busy = isAgentBusyError(e);
    const capStop = capStopReasons.get(key);
    if (capStop) capStopReasons.delete(key);
    const info = capStop
      ? classifyAgentError({ hbSource: "homebase", hbReason: capStop }, { ref: runRef })
      : firstTokenTimedOut
      ? firstTokenTimeoutInfo(firstTokenMs, runRef)
      : busy
        ? classifyAgentError(
            {
              hbSource: "homebase",
              hbReason:
                "the local agent session had a stuck run — cleared locks; press Stop if it persists, then send again",
            },
            { ref: runRef },
          )
        : withAttemptCount(classifyAgentError(e, { ref: runRef }), attempts);
    const publicErr = formatAgentError(info);
    if (!startNotified) notifyStart({ ok: false, error: publicErr });
    else if (firstTokenTimedOut || info.source !== "provider") {
      appendChatErrorNote(projectId, opts.chatId, publicErr);
    }
    outcome = "error";
    outcomeError = publicErr;
    setLastCursorRunError(key, publicErr);
    finalizeInterruptedTools(tab, "error");
    appendTrace("error", `cursor run ${key}: ${publicErr} (raw: ${trimAgentError(err)})`, "cursor");
    broadcast(projectId, {
      type: "error",
      error: publicErr,
      chatId: opts.chatId,
      recoverable: true,
      busy,
      ...(firstTokenTimedOut ? { firstToken: true } : {}),
      ...agentErrorEventFields(info),
    });
    // Auto-clear SDK orphans after locking-protocol / busy failures so the next
    // send does not immediately hit the same lock.
    if (busy) {
      const agentId = tab.agentId || loadAgentIds()[key];
      if (agentId) {
        try {
          await clearStuckAgentRuns(agentId, cwd);
        } catch {
          /* ignore */
        }
      }
    }
    jobRunFailure = e instanceof Error ? e : new Error(publicErr);
  } finally {
    clearFirstTokenTimer();
    if (stallTimer) clearInterval(stallTimer);
    // Option (c) (flag on only): put the repo-root hooks.json/mcp.json back, success or failure.
    await releaseGitrootHooksFor(projectId, opts.chatId);
    runActivityAt.delete(key);
    liveRuns.delete(key);
    // Each turn spawns its own SDK worker; let it close its agent and exit
    // in the background (the next turn resumes the same agent id).
    for (const w of workerAgents.splice(0)) {
      void Promise.resolve()
        .then(() => w.close?.())
        .catch(() => undefined);
    }
    running.delete(key);
    runRecursivePhase.delete(key);
    tab.running = false;
    tab.updatedAt = Date.now();
    finalizeInterruptedTools(tab, "cancelled");
    saveWorkspace(projectId);
    broadcast(projectId, { type: "tab", tab });
    const next = promptQueues.get(key)?.shift();
    const remaining = promptQueues.get(key)?.length || 0;
    if (!remaining) promptQueues.delete(key);
    broadcast(projectId, {
      type: "queued",
      chatId: opts.chatId,
      position: remaining,
    });
    dropStreamScrubbers(projectId);
    // Listeners run before the queued prompt starts so they see a settled chat
    // and can tell (hasQueued) that the operator already has a follow-up waiting.
    emitRunSettled({
      projectId,
      chatId: opts.chatId,
      outcome,
      ...(outcomeError ? { error: outcomeError } : {}),
      hasQueued: Boolean(next),
    });
    if (next) {
      void startRun(projectId, {
        chatId: opts.chatId,
        prompt: next.prompt,
        model: next.model,
        modelParams: next.modelParams,
        mode: next.mode,
        cwd: next.cwd,
        images: next.images,
        contextPaths: next.contextPaths,
        source: next.source,
        sourceLabel: next.sourceLabel,
        jobId: next.jobId,
        keepTabMode: next.keepTabMode,
        skipUserMessage: next.skipUserMessage,
        userMeta: next.userMeta,
        quiet: next.quiet,
        queueIfBusy: false,
      });
    }
  }
  if (failJobRun && jobRunFailure) throw jobRunFailure;
}

/** Cancel a live Cursor chat run (agent process / AbortController). */
export async function cancelRun(
  projectId: string,
  chatId: string,
  invalidate = false,
): Promise<boolean> {
  const key = sessionKey(projectId, chatId);
  const ac = running.get(key);
  const live = liveRuns.get(key);
  let ok = false;
  if (ac) {
    ac.abort();
    ok = true;
  }
  if (live?.cancel) {
    try {
      await raceTimeout(Promise.resolve(live.cancel()), CANCEL_SDK_MS, undefined);
      ok = true;
    } catch {
      /* ignore */
    }
  }
  try {
    const n = await killSdkWorkers({ chatKey: key });
    if (n > 0) ok = true;
  } catch {
    /* ignore */
  }
  const ws = loadWorkspace(projectId);
  const tab = ws.tabs.find((t) => t.id === chatId);
  const mapped = loadAgentIds()[key] || loadAgentIds()[`${projectId}:${chatId}`];
  const agentId = tab?.agentId || mapped;
  const cwd = resolveChatCwd(projectId, tab?.cwd);
  if (agentId && !invalidate) {
    const n = await raceTimeout(clearStuckAgentRuns(agentId, cwd), CANCEL_SDK_MS, 0);
    if (n > 0) ok = true;
  }
  if (invalidate) {
    const removedId = unmapAgentId(projectId, chatId) || agentId;
    if (tab) {
      tab.agentId = null;
      tab.running = false;
      finalizeInterruptedTools(tab, "cancelled");
      saveWorkspace(projectId);
      broadcast(projectId, { type: "tab", tab });
      broadcast(projectId, { type: "done", chatId, status: "cancelled" });
    }
    if (removedId) void disposeAgentBackground(String(removedId), cwd);
    ok = true;
  } else if (tab && ac) {
    // Soft stop: seal tool/task chrome immediately so "running" bubbles die
    // even while wait() is still settling.
    finalizeInterruptedTools(tab, "cancelled");
    tab.updatedAt = Date.now();
    scheduleSaveWorkspace(projectId);
    broadcast(projectId, { type: "tab", tab });
  }
  return ok;
}
