/**
 * 1.27 — unattended approval cards (routines, triggers, workers, MCP starts).
 *
 * Live chats still wait 560s in-process. Unattended asks are written to disk
 * and stay pending for 24 hours (they survive a restart). The current run is
 * released immediately so it does not hold a worker slot or a lock; approving
 * the card resumes or reruns that exact action once; decline or expiry is final.
 * A live process is never paused for 24 hours.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { appendTrace } from "./trace";
import { approvalTokenPendingForCard, mintApprovalToken, revokeApprovalTokensForCard } from "./approval_tokens";

const STORE_PATH = join(RUNTIME_DIR, "unattended_approvals.json");
const KEEP_MS = 7 * 86_400_000;
const KEEP_MAX = 200;

export const LIVE_CHAT_WAIT_MS = 560_000;
export const UNATTENDED_HOLD_MS = 24 * 60 * 60 * 1000;

export type UnattendedAction = {
  kind: "shell" | "tool" | "bot_run_prefs" | "resume_run";
  command?: string;
  cwd?: string;
  tool?: string;
  detail?: string;
  projectId?: string;
  chatId?: string;
  botId?: string;
  workerId?: string;
  sourceLabel?: string;
  prefs?: { model?: string; chatMode?: string };
};

export type UnattendedCard = {
  id: string;
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  chatId?: string;
  projectId?: string;
  botId?: string;
  workerId?: string;
  sourceLabel?: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "allowed" | "declined" | "expired" | "replaying" | "ran" | "failed";
  ranAt?: number;
  /** H4: replay started; "ran" is set only once the approved call was made and the run finished. */
  replayStartedAt?: number;
  /** H4: the chat the replay runs in (persisted so a restart can settle the card). */
  replayTarget?: { projectId: string; chatId: string };
  /** H4: when the hook consumed the one-time token (the approved call was allowed). */
  calledAt?: number;
  /** H4: when the "did not run" notice was pushed (re-pushed at boot if missing). */
  notifiedAt?: number;
  /** Why an approved replay did not run (shown to the operator). */
  failure?: string;
  action: UnattendedAction;
};

type Store = { version: 1; cards: UnattendedCard[] };

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return { version: 1, cards: [] };
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (raw?.version === 1 && Array.isArray(raw.cards)) return raw;
  } catch {
    /* fallthrough */
  }
  return { version: 1, cards: [] };
}

function writeStore(s: Store): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const cutoff = Date.now() - KEEP_MS;
  s.cards = s.cards
    .filter((c) => c.createdAt * 1000 >= cutoff || c.status === "pending")
    .slice(-KEEP_MAX);
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

export function getUnattendedCard(id: string): UnattendedCard | null {
  return readStore().cards.find((c) => c.id === id) || null;
}

export function listPendingUnattendedCards(): UnattendedCard[] {
  expireDue(Date.now());
  return readStore().cards.filter((c) => c.status === "pending");
}

/** Cards already stored as expired (does not expire due cards itself). */
export function listExpiredUnattendedCards(): UnattendedCard[] {
  return readStore().cards.filter((c) => c.status === "expired");
}

function expireDue(now: number): void {
  const s = readStore();
  let n = 0;
  for (const c of s.cards) {
    if (c.status === "pending" && c.expiresAt <= now) {
      c.status = "expired";
      n++;
    }
  }
  if (n) writeStore(s);
}

export function patchUnattendedCard(id: string, patch: Partial<UnattendedCard>): UnattendedCard | null {
  const s = readStore();
  const c = s.cards.find((x) => x.id === id);
  if (!c) return null;
  Object.assign(c, patch);
  writeStore(s);
  return c;
}

let holdOverride: number | null = null;
export function _setUnattendedHoldForTests(ms: number | null): void {
  holdOverride = ms;
}
export function unattendedHoldMs(): number {
  if (holdOverride != null) return holdOverride;
  const n = Math.floor(Number(process.env.HOMEBASE_UNATTENDED_APPROVAL_HOLD_MS));
  return Number.isFinite(n) && n > 0 ? n : UNATTENDED_HOLD_MS;
}

/** `watching: true` = a gated replay is in flight; the watcher sets "ran" or "failed" later. */
export type ReplayStarted = { watching: boolean };
export type ActionRunner = (card: UnattendedCard) => Promise<void | ReplayStarted> | void | ReplayStarted;
let actionRunner: ActionRunner | null = null;
const ranInMemory = new Set<string>();
let lastRun: Promise<boolean> | null = null;
export function _awaitLastUnattendedRunForTests(): Promise<boolean> {
  return lastRun ?? Promise.resolve(false);
}

export function _setUnattendedActionRunnerForTests(fn: ActionRunner | null): void {
  actionRunner = fn;
}

/** Things the replay needs from the rest of Home Base (faked in tests). */
export type ReplayDeps = {
  /** Start the replay run for this card; returns the chat it runs in, when known. */
  startRun: (card: UnattendedCard, note: string) => Promise<{ projectId?: string; chatId?: string } | void>;
  /** Subscribe to run-settled events (returns an unsubscribe). */
  onSettled: (
    cb: (info: { projectId: string; chatId: string; outcome: "done" | "error" | "cancelled"; error?: string }) => void,
  ) => () => void;
};

async function defaultReplayStart(card: UnattendedCard, note: string): Promise<{ projectId?: string; chatId?: string } | void> {
  const a = card.action;
  const bots = await import("./bots");
  if (a.botId && !bots.getBot(a.botId)) throw new Error("the bot no longer exists");
  if (a.cwd) {
    // Never replay outside a bot workspace (the saved cwd came from the hook payload).
    if (!bots.isBotWorkspacePath(a.cwd) && !bots.findBotByWorkspacePath(a.cwd)) {
      throw new Error("the saved folder is not inside a bot workspace");
    }
  }
  if (a.workerId) {
    const workers = await import("./bot_workers");
    const w = workers.getBotWorker(a.workerId);
    if (!w) throw new Error("the background worker no longer exists");
    if (w.status === "running") throw new Error("the background worker is already running");
    await workers.resumeBotWorker(a.workerId, note, { from: "operator" });
    return { projectId: w.projectId, chatId: w.chatId };
  }
  if (a.projectId && a.chatId) {
    const cursor = await import("./cursor");
    const bot = a.botId ? bots.getBot(a.botId) : bots.findBotByProjectId(a.projectId);
    if (!bot) throw new Error("no bot owns this chat any more");
    await cursor.startCursorRun(a.projectId, {
      chatId: a.chatId,
      prompt: note,
      model: bots.resolveBotModel(bot),
      mode: "agent",
      cwd: a.cwd,
      source: "system",
      sourceLabel: "Approved action",
      queueIfBusy: true,
      interject: false,
    });
    return { projectId: a.projectId, chatId: a.chatId };
  }
  if (a.botId) {
    await bots.botChatSend({ botId: a.botId, prompt: note, sourceLabel: "Approved action" });
    return;
  }
  throw new Error("nothing saved to replay");
}

const defaultReplayDeps: ReplayDeps = {
  startRun: defaultReplayStart,
  onSettled: (cb) => {
    let off: (() => void) | null = null;
    void import("./cursor").then((c) => {
      off = c.onCursorRunSettled(cb);
    });
    return () => off?.();
  },
};
let replayDepsOverride: ReplayDeps | null = null;
export function _setReplayDepsForTests(d: ReplayDeps | null): void {
  replayDepsOverride = d;
}

/** A visible notice for the operator: the approved action did not run. */
export function markReplayFailed(card: UnattendedCard, reason: string): void {
  // Saved first (on disk), so the outcome survives a restart even if the notice is lost.
  patchUnattendedCard(card.id, { status: "failed", failure: reason.slice(0, 500) });
  revokeApprovalTokensForCard(card.id);
  appendTrace("warn", `unattended approval ${card.id} replay failed: ${reason}`, "bots");
  void pushFailureNotice(card.id).catch(() => undefined);
}

async function pushFailureNotice(id: string): Promise<void> {
  const card = getUnattendedCard(id);
  if (!card || card.status !== "failed" || card.notifiedAt) return;
  const { pushNotification } = await import("./notifications");
  const what = String(card.action.command || card.command || card.action.detail || card.tool || "the action").slice(0, 200);
  pushNotification(
    "Approved action did not run",
    `${what} — ${card.failure || "unknown reason"}. It was not retried; ask the bot again or run it yourself.`,
    { level: "error", category: "approval", meta: { approvalId: card.id, tool: card.tool } },
  );
  patchUnattendedCard(id, { notifiedAt: Date.now() });
}

/** H4: the approved call was made and its run finished. */
function markReplayRan(id: string): void {
  const c = getUnattendedCard(id);
  if (!c || c.status === "failed" || c.status === "ran") return;
  patchUnattendedCard(id, { status: "ran", ranAt: Date.now() });
}

/**
 * H4: called by the approval gate when it consumes a card's one-time token.
 * With no chat to watch (bot chat send), the call being allowed is the last
 * thing Home Base can see, so the card is settled as "ran" there.
 */
export function noteApprovedCallMade(cardId: string): void {
  const c = getUnattendedCard(cardId);
  if (!c) return;
  patchUnattendedCard(cardId, { calledAt: Date.now() });
  if (c.status === "replaying" && !c.replayTarget) markReplayRan(cardId);
}

/**
 * H4 boot step: the in-memory run watcher does not survive a restart, and the
 * replay run does not either. Settle every card left "replaying" as failed
 * (saying whether the call had been allowed), and re-push any failure notice
 * that was saved but not delivered.
 */
export function recoverReplayingCards(now = Date.now()): { failed: string[]; renotified: string[] } {
  const failed: string[] = [];
  const renotified: string[] = [];
  for (const c of readStore().cards) {
    if (c.status === "replaying") {
      const reason = c.calledAt
        ? `Home Base restarted while it was running; the approved call was allowed at ${new Date(c.calledAt).toISOString()} but its result is unknown`
        : "Home Base restarted before the approved call was made";
      markReplayFailed(c, reason);
      failed.push(c.id);
    } else if (c.status === "failed" && !c.notifiedAt && now - c.createdAt * 1000 < UNATTENDED_HOLD_MS * 2) {
      void pushFailureNotice(c.id).catch(() => undefined);
      renotified.push(c.id);
    }
  }
  return { failed, renotified };
}

/**
 * Replay the exact saved action: mint a one-time token for (kind, tool, args
 * hash, bot), start a run that is told to make that one call, and watch it.
 * The approval hook consumes the token the first time that exact action is
 * asked for, so it passes the gate once; anything else is still gated. If the
 * run fails to start, ends in error or cancel, or finishes without making the
 * call, the operator gets a failure notice and the token is revoked.
 */
export async function replayApprovedAction(card: UnattendedCard, deps: ReplayDeps = replayDepsOverride || defaultReplayDeps): Promise<ReplayStarted> {
  const a = card.action;
  const gated = a.kind === "shell" || a.kind === "tool" || card.kind === "shell" || card.kind === "tool";
  const kind = a.kind === "shell" || card.kind === "shell" ? "shell" : "tool";
  if (gated) {
    mintApprovalToken({
      cardId: card.id,
      kind,
      tool: a.tool || card.tool,
      command: a.command || card.command,
      detail: a.detail || card.detail,
      botId: a.botId || card.botId,
    });
  }
  const startedAt = Date.now();
  let target: { projectId?: string; chatId?: string } | void;
  try {
    target = await deps.startRun(card, buildApprovedActionNote(card));
  } catch (e) {
    revokeApprovalTokensForCard(card.id);
    throw e;
  }
  if (!gated) return { watching: false };
  if (!target?.projectId || !target.chatId) {
    // No chat to watch: settled as "ran" when the gate consumes the token (noteApprovedCallMade).
    return { watching: true };
  }
  const { projectId, chatId } = target;
  patchUnattendedCard(card.id, { replayTarget: { projectId, chatId } });
  const off = deps.onSettled((info) => {
    if (info.projectId !== projectId || info.chatId !== chatId) return;
    if (Date.now() < startedAt) return;
    off();
    const called = Boolean(getUnattendedCard(card.id)?.calledAt) || !approvalTokenPendingForCard(card.id);
    if (info.outcome === "error") {
      markReplayFailed(card, `the run failed${info.error ? `: ${info.error}` : ""}${called ? " (after the approved call was allowed)" : ""}`);
    } else if (info.outcome === "cancelled") {
      markReplayFailed(card, called ? "the run was cancelled after the approved call was allowed; its result is unknown" : "the run was cancelled before the approved call was made");
    } else if (!called) {
      markReplayFailed(card, "the run finished without making the approved call");
    } else {
      markReplayRan(card.id);
    }
  });
  return { watching: true };
}

async function defaultRunner(card: UnattendedCard): Promise<ReplayStarted> {
  if (card.kind === "cloud_agent") {
    const { fulfillApprovedCloudAgent } = await import("./cloud_agents");
    await fulfillApprovedCloudAgent(card.command || "");
    return { watching: false };
  }
  const a = card.action;
  if (a.kind === "bot_run_prefs" && a.botId && a.prefs) {
    const { setBotRunPrefs } = await import("./bots");
    setBotRunPrefs(a.botId, a.prefs);
    return { watching: false };
  }
  return await replayApprovedAction(card);
}

export function buildApprovedActionNote(card: UnattendedCard): string {
  const what =
    card.action.command ||
    card.command ||
    [card.action.tool || card.tool, card.action.detail || card.detail].filter(Boolean).join(" — ") ||
    "the waiting action";
  return [
    "The operator approved this exact action that was waiting. Make exactly this one call, once. Do not change it, expand it or retry it; any other call is still blocked:",
    what,
  ].join("\n");
}

export async function runUnattendedActionOnce(id: string): Promise<boolean> {
  const p = runUnattendedActionOnceInner(id);
  lastRun = p;
  return p;
}
async function runUnattendedActionOnceInner(id: string): Promise<boolean> {
  if (ranInMemory.has(id)) return false;
  const card = getUnattendedCard(id);
  if (!card || (card.status !== "allowed" && card.status !== "pending")) return false;
  if (card.ranAt) return false;
  ranInMemory.add(id);
  // Persisted before the run starts: a second approve (or a restart) cannot replay it again.
  patchUnattendedCard(id, { status: "replaying", replayStartedAt: Date.now() });
  let started: void | ReplayStarted;
  try {
    const runner = actionRunner || defaultRunner;
    started = await runner(card);
  } catch (e) {
    ranInMemory.delete(id);
    // Never silent: the card is marked failed (no automatic retry) and the operator is notified.
    markReplayFailed(card, e instanceof Error ? e.message : String(e));
    throw e;
  }
  // H4: a gated replay is "ran" only once the call was made and the run finished (watcher).
  if (!started || !started.watching) markReplayRan(id);
  return true;
}

/** Bot + normalized command, or bot + tool call when there is no command. */
export function parkedAskDedupeKey(input: {
  botId?: string;
  command?: string;
  tool?: string;
  detail?: string;
}): string {
  const bot = String(input.botId || "").trim();
  const cmd = String(input.command || "").trim().replace(/\s+/g, " ");
  if (cmd) return `${bot}\ncmd:${cmd}`;
  const tool = String(input.tool || "tool").trim().replace(/\s+/g, " ");
  const detail = String(input.detail || "").trim().replace(/\s+/g, " ");
  return `${bot}\ntool:${tool}\n${detail}`;
}

/** A still-pending parked card for the same bot and the same normalized ask, if any. */
export function findPendingParkedAsk(input: {
  botId?: string;
  command?: string;
  tool?: string;
  detail?: string;
}): UnattendedCard | undefined {
  const key = parkedAskDedupeKey(input);
  return listPendingUnattendedCards().find((c) => parkedAskDedupeKey(c) === key);
}

export function saveUnattendedCard(input: {
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  chatId?: string;
  projectId?: string;
  botId?: string;
  workerId?: string;
  sourceLabel?: string;
  action?: Partial<UnattendedAction>;
  now?: number;
}): UnattendedCard {
  const now = input.now ?? Date.now();
  const id = randomBytes(8).toString("hex");
  const action: UnattendedAction = {
    kind: input.action?.kind || (input.kind === "shell" ? "shell" : "resume_run"),
    command: input.action?.command || input.command,
    cwd: input.action?.cwd || input.cwd,
    tool: input.action?.tool || input.tool,
    detail: input.action?.detail || input.detail,
    projectId: input.action?.projectId || input.projectId,
    chatId: input.action?.chatId || input.chatId,
    botId: input.action?.botId || input.botId,
    workerId: input.action?.workerId || input.workerId,
    sourceLabel: input.action?.sourceLabel || input.sourceLabel,
    prefs: input.action?.prefs,
  };
  const card: UnattendedCard = {
    id,
    kind: String(input.kind || "tool"),
    tool: String(input.tool || "tool"),
    detail: String(input.detail || ""),
    command: input.command,
    cwd: input.cwd,
    agentId: input.agentId,
    chatId: input.chatId,
    projectId: input.projectId,
    botId: input.botId,
    workerId: action.workerId,
    sourceLabel: input.sourceLabel,
    createdAt: now / 1000,
    expiresAt: now + unattendedHoldMs(),
    status: "pending",
    action,
  };
  const s = readStore();
  s.cards.push(card);
  writeStore(s);
  return card;
}

/** Release the run so it does not hold a worker slot or a lock while the card waits. */
let releaseLog: Array<{ projectId: string; chatId: string }> | null = null;
/** Tests only: record which chats cancelRun is pointed at by a release. */
export function _setReleaseLogForTests(on: boolean): void {
  releaseLog = on ? [] : null;
}
export function _releasedChatsForTests(): Array<{ projectId: string; chatId: string }> {
  return releaseLog ? [...releaseLog] : [];
}
function noteReleasedChat(projectId: string, chatId: string): void {
  releaseLog?.push({ projectId, chatId });
}

/**
 * Release only this caller's run (its project/chat). Does not park a worker on a
 * card, does not patch any card, and does not cancel any other chat.
 */
export async function releaseCurrentRun(opts: { projectId?: string; chatId?: string }): Promise<void> {
  const projectId = opts.projectId;
  const chatId = opts.chatId;
  if (!projectId || !chatId) return;
  try {
    const workers = await import("./bot_workers");
    workers.releaseRunningWorker(projectId, chatId);
    noteReleasedChat(projectId, chatId);
    const { cancelRun } = await import("./cursor");
    await cancelRun(projectId, chatId, false);
  } catch (e) {
    appendTrace(
      "warn",
      `could not release the current run ${projectId}:${chatId}: ${e instanceof Error ? e.message : e}`,
      "bots",
    );
  }
}

export async function releaseParkedRun(card: UnattendedCard): Promise<void> {
  try {
    if (card.projectId && card.chatId) {
      const workers = await import("./bot_workers");
      const parked = workers.parkBotWorkerForApproval(card.projectId, card.chatId, card.id);
      if (parked) {
        patchUnattendedCard(card.id, { workerId: parked.id, action: { ...card.action, workerId: parked.id } });
      }
      noteReleasedChat(card.projectId, card.chatId);
      const { cancelRun } = await import("./cursor");
      await cancelRun(card.projectId, card.chatId, false);
    }
  } catch (e) {
    appendTrace(
      "warn",
      `unattended approval ${card.id} could not release the run: ${e instanceof Error ? e.message : e}`,
      "bots",
    );
  }
}

export function _resetUnattendedApprovalsForTests(): void {
  writeStore({ version: 1, cards: [] });
  ranInMemory.clear();
  holdOverride = null;
  // Keep the in-memory pending map in sync (attached 24h cards would otherwise
  // outlive the emptied store and be found first by listPending()).
  try {
    const { hydrateUnattendedApprovals } = require("./approvals") as { hydrateUnattendedApprovals: () => void };
    hydrateUnattendedApprovals();
  } catch {
    /* approvals may not be loaded yet */
  }
}

/** Drop in-memory action-once guards (the disk store is the source of truth after a restart). */
export function _clearUnattendedActionMemoryForTests(): void {
  ranInMemory.clear();
}
