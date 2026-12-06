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
  status: "pending" | "allowed" | "declined" | "expired" | "ran";
  ranAt?: number;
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

export type ActionRunner = (card: UnattendedCard) => Promise<void> | void;
let actionRunner: ActionRunner | null = null;
const ranInMemory = new Set<string>();
let lastRun: Promise<boolean> | null = null;
export function _awaitLastUnattendedRunForTests(): Promise<boolean> {
  return lastRun ?? Promise.resolve(false);
}

export function _setUnattendedActionRunnerForTests(fn: ActionRunner | null): void {
  actionRunner = fn;
}

async function defaultRunner(card: UnattendedCard): Promise<void> {
  const a = card.action;
  if (a.kind === "bot_run_prefs" && a.botId && a.prefs) {
    const { setBotRunPrefs } = await import("./bots");
    setBotRunPrefs(a.botId, a.prefs);
    return;
  }
  if (a.workerId) {
    const workers = await import("./bot_workers");
    const w = workers.getBotWorker(a.workerId);
    if (w && w.status !== "running") {
      await workers.resumeBotWorker(a.workerId, buildApprovedActionNote(card), {
        from: "operator",
      });
    }
    return;
  }
  if (a.projectId && a.chatId) {
    const cursor = await import("./cursor");
    const bots = await import("./bots");
    const bot = a.botId ? bots.getBot(a.botId) : bots.findBotByProjectId(a.projectId);
    const model = bot ? bots.resolveBotModel(bot) : "auto";
    await cursor.startCursorRun(a.projectId, {
      chatId: a.chatId,
      prompt: buildApprovedActionNote(card),
      model,
      mode: "agent",
      cwd: a.cwd,
      source: "system",
      sourceLabel: "Approved action",
      queueIfBusy: true,
      interject: false,
    });
    return;
  }
  if (a.botId) {
    const { botChatSend } = await import("./bots");
    await botChatSend({
      botId: a.botId,
      prompt: buildApprovedActionNote(card),
      sourceLabel: "Approved action",
    });
  }
}

export function buildApprovedActionNote(card: UnattendedCard): string {
  const what =
    card.action.command ||
    card.command ||
    [card.action.tool || card.tool, card.action.detail || card.detail].filter(Boolean).join(" — ") ||
    "the waiting action";
  return [
    "The operator approved this exact action that was waiting (run it once, do not retry, do not expand it):",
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
  try {
    const runner = actionRunner || defaultRunner;
    await runner(card);
  } catch (e) {
    ranInMemory.delete(id);
    appendTrace(
      "warn",
      `unattended approval ${id} action failed: ${e instanceof Error ? e.message : e}`,
      "bots",
    );
    throw e;
  }
  patchUnattendedCard(id, { status: "ran", ranAt: Date.now() });
  return true;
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
export async function releaseParkedRun(card: UnattendedCard): Promise<void> {
  try {
    if (card.projectId && card.chatId) {
      const workers = await import("./bot_workers");
      const parked = workers.parkBotWorkerForApproval(card.projectId, card.chatId, card.id);
      if (parked) {
        patchUnattendedCard(card.id, { workerId: parked.id, action: { ...card.action, workerId: parked.id } });
      }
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
}

/** Drop in-memory action-once guards (the disk store is the source of truth after a restart). */
export function _clearUnattendedActionMemoryForTests(): void {
  ranInMemory.clear();
}
