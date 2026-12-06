/**
 * Bot background workers (1.26).
 *
 * A bot can hand a long task to a background worker: its own chat + agent run
 * in the bot's own workspace (same connectors / injected env as the bot),
 * capped per bot and globally. When the run settles, a short report wakes the
 * bot's primary chat. Bots manage only their own workers (seatmate tools are
 * scoped to the calling bot); the operator can see and stop all of them.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";
import { appendTrace } from "./trace";

const STORE_PATH = join(RUNTIME_DIR, "bot_workers.json");
const KEEP_FINISHED_PER_BOT = 30;
const MAX_PROMPT = 8_000;
const MAX_SUMMARY = 2_000;

export type BotWorkerStatus = "running" | "done" | "error" | "cancelled" | "waiting_approval";

export type BotWorker = {
  id: string;
  botId: string;
  projectId: string;
  chatId: string;
  title: string;
  prompt: string;
  status: BotWorkerStatus;
  createdBy: "bot" | "operator";
  startedAt: number;
  endedAt?: number;
  error?: string;
  summary?: string;
  woke?: boolean;
  /** 1.27: a steer interjected into the running turn (its cancel is not the end). */
  steerPending?: boolean;
  steers?: number;
  resumes?: number;
  /** 1.27: parked while an unattended approval card waits (does not hold a running slot). */
  waitingApprovalId?: string;
};

type Store = { version: 1; workers: BotWorker[] };

export type BotWorkerRuntime = {
  getBot: (botId: string) => { id: string; name?: string; projectId: string; workspacePath?: string } | null;
  createChat: (projectId: string, opts: { title: string; cwd?: string }) => { id: string };
  startRun: (w: BotWorker, prompt: string) => Promise<void>;
  /** 1.27: send a message into the worker's running chat (stops the current turn so it runs next). */
  steerRun?: (w: BotWorker, prompt: string) => Promise<void>;
  cancelRun: (projectId: string, chatId: string) => Promise<boolean>;
  lastAssistantText: (projectId: string, chatId: string) => string;
  onSettled: (
    cb: (info: { projectId: string; chatId: string; outcome: "done" | "error" | "cancelled"; error?: string }) => void,
  ) => () => void;
  wake: (botId: string, prompt: string) => Promise<unknown>;
  scrub: (botId: string, text: string) => string;
};

let runtime: BotWorkerRuntime | null = null;
let unsubscribe: (() => void) | null = null;

async function defaultRuntime(): Promise<BotWorkerRuntime> {
  const cursor = await import("./cursor");
  const bots = await import("./bots");
  const { scrubBotSecretValues } = await import("./bot_secrets");
  return {
    getBot: (id) => bots.getBot(id),
    createChat: (projectId, opts) => cursor.createChat(projectId, { title: opts.title, cwd: opts.cwd, origin: "work" }),
    startRun: async (w, prompt) => {
      const bot = bots.getBot(w.botId);
      const model = bot ? bots.resolveBotModel(bot) : "auto";
      const { resolveBotModelParams } = await import("./bot_team");
      await cursor.startCursorRun(w.projectId, {
        chatId: w.chatId,
        prompt,
        model,
        modelParams: await resolveBotModelParams(model),
        mode: "agent",
        cwd: bot?.workspacePath,
        source: "mcp",
        sourceLabel: "Background worker",
        queueIfBusy: true,
        interject: false,
        quiet: true,
      });
    },
    steerRun: async (w, prompt) => {
      const bot = bots.getBot(w.botId);
      const model = bot ? bots.resolveBotModel(bot) : "auto";
      const { resolveBotModelParams } = await import("./bot_team");
      await cursor.startCursorRun(w.projectId, {
        chatId: w.chatId,
        prompt,
        model,
        modelParams: await resolveBotModelParams(model),
        mode: "agent",
        cwd: bot?.workspacePath,
        source: "mcp",
        sourceLabel: "Background worker (steer)",
        queueIfBusy: true,
        interject: true,
        quiet: true,
      });
    },
    cancelRun: (projectId, chatId) => cursor.cancelRun(projectId, chatId),
    lastAssistantText: (projectId, chatId) => {
      const tab = cursor.getWorkspace(projectId).tabs.find((t) => t.id === chatId);
      const msgs = tab?.messages || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i]!;
        if (m.role === "assistant" && String(m.text || "").trim()) return String(m.text);
      }
      return "";
    },
    onSettled: (cb) => cursor.onCursorRunSettled(cb),
    wake: (botId, prompt) =>
      bots.botChatSend({ botId, prompt, sourceLabel: "Background worker" }),
    scrub: scrubBotSecretValues,
  };
}

async function rt(): Promise<BotWorkerRuntime> {
  if (!runtime) runtime = await defaultRuntime();
  if (!unsubscribe) unsubscribe = runtime.onSettled((info) => void settleWorkerRun(info));
  return runtime;
}

export function _setBotWorkerRuntimeForTests(r: BotWorkerRuntime | null): void {
  unsubscribe?.();
  unsubscribe = null;
  runtime = r;
}

// ---- caps ------------------------------------------------------------------

function envInt(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

/**
 * Worker limits follow the Settings → Bots dials (lower dials spend less AI
 * usage). Reasoning depth sets how many workers one bot may run at once;
 * collaboration sets the whole team's total. The env vars are a hard upper
 * limit the dials can never exceed.
 *
 *   depth  1..5 → per bot  1, 1, 2, 2, 3
 *   collab 1..5 → total    1, 2, 3, 4, 6
 */
export const PER_BOT_BY_DEPTH = [1, 1, 2, 2, 3] as const;
export const TOTAL_BY_COLLAB = [1, 2, 3, 4, 6] as const;

export function botWorkerHardCaps(): { perBot: number; total: number } {
  return {
    perBot: envInt("HOMEBASE_BOT_WORKERS_PER_BOT", 3, 1, 10),
    total: envInt("HOMEBASE_BOT_WORKERS_TOTAL", 6, 1, 40),
  };
}

export function workerCapsForDials(
  dials: { collabLevel: number; reasoningDepth: number },
  hard: { perBot: number; total: number },
): { perBot: number; total: number } {
  const lvl = (n: number) => Math.min(5, Math.max(1, Math.round(Number(n) || 3)));
  const total = Math.min(hard.total, TOTAL_BY_COLLAB[lvl(dials.collabLevel) - 1]!);
  const perBot = Math.min(hard.perBot, PER_BOT_BY_DEPTH[lvl(dials.reasoningDepth) - 1]!, total);
  return { perBot, total };
}

let capOverride: { perBot: number; total: number } | null = null;
let dialsImpl: (() => { collabLevel: number; reasoningDepth: number }) | null = null;
export function _setBotWorkerDialsForTests(fn: typeof dialsImpl): void {
  dialsImpl = fn;
}

export async function botWorkerCaps(): Promise<{ perBot: number; total: number }> {
  if (capOverride) return capOverride;
  let dials = { collabLevel: 3, reasoningDepth: 3 };
  try {
    dials = dialsImpl ? dialsImpl() : (await import("./bots")).getBotsSettings();
  } catch {
    /* defaults */
  }
  return workerCapsForDials(dials, botWorkerHardCaps());
}
export function _setBotWorkerCapsForTests(c: { perBot: number; total: number } | null): void {
  capOverride = c;
}

// ---- store -----------------------------------------------------------------

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return { version: 1, workers: [] };
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (raw?.version === 1 && Array.isArray(raw.workers)) return raw;
  } catch {
    /* fallthrough */
  }
  return { version: 1, workers: [] };
}

function writeStore(store: Store): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  // Trim finished history per bot (running rows are always kept).
  const byBot = new Map<string, number>();
  const kept: BotWorker[] = [];
  for (const w of [...store.workers].sort((a, b) => b.startedAt - a.startedAt)) {
    if (w.status !== "running") {
      const n = (byBot.get(w.botId) || 0) + 1;
      byBot.set(w.botId, n);
      if (n > KEEP_FINISHED_PER_BOT) continue;
    }
    kept.push(w);
  }
  store.workers = kept.sort((a, b) => a.startedAt - b.startedAt);
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

function patchWorker(id: string, patch: Partial<BotWorker>): BotWorker | null {
  const store = readStore();
  const w = store.workers.find((x) => x.id === id);
  if (!w) return null;
  Object.assign(w, patch);
  writeStore(store);
  return w;
}

export function listBotWorkers(botId?: string): BotWorker[] {
  const all = readStore().workers;
  return (botId ? all.filter((w) => w.botId === botId) : all).sort((a, b) => b.startedAt - a.startedAt);
}

export function getBotWorker(id: string, scopeBotId?: string): BotWorker | null {
  const w = readStore().workers.find((x) => x.id === id) || null;
  if (w && scopeBotId && w.botId !== scopeBotId) return null;
  return w;
}

/** True when `chatId` is a background worker's own chat (no nested workers). */
export function isBotWorkerChat(projectId: string, chatId: string): boolean {
  return readStore().workers.some((w) => w.projectId === projectId && w.chatId === chatId);
}

/** Public shape (prompt trimmed). */
export function toPublicWorker(w: BotWorker): BotWorker {
  return { ...w, prompt: w.prompt.length > 400 ? `${w.prompt.slice(0, 400)}…` : w.prompt };
}

// ---- lifecycle -------------------------------------------------------------

export function buildWorkerPrompt(botName: string, title: string, task: string): string {
  return [
    `You are running as a background worker for ${botName || "this bot"}: "${title}".`,
    "Work only inside this bot's own workspace. Nobody is watching this chat live.",
    "Do the task below, then finish with a short plain summary of what you did, what you found,",
    "and anything left undone. That summary is sent back to the bot's main chat.",
    "",
    "Task:",
    task,
  ].join("\n");
}

export async function startBotWorker(input: {
  botId: string;
  title?: unknown;
  prompt?: unknown;
  createdBy: "bot" | "operator";
  /** The calling chat (refuses nesting from inside a worker). */
  fromChatId?: string;
}): Promise<BotWorker> {
  const r = await rt();
  const bot = r.getBot(input.botId);
  if (!bot) throw new HttpError(404, "bot not found");
  const prompt = String(input.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, "prompt required");
  if (prompt.length > MAX_PROMPT) throw new HttpError(400, `prompt too long (max ${MAX_PROMPT})`);
  const title = String(input.title ?? "").trim().slice(0, 80) || prompt.split("\n")[0]!.slice(0, 60);
  if (input.fromChatId && isBotWorkerChat(bot.projectId, input.fromChatId)) {
    throw new HttpError(400, "background workers cannot start more workers");
  }
  const caps = await botWorkerCaps();
  const running = readStore().workers.filter((w) => w.status === "running");
  if (running.filter((w) => w.botId === bot.id).length >= caps.perBot) {
    throw new HttpError(429, `this bot already has ${caps.perBot} background worker(s) running`);
  }
  if (running.length >= caps.total) {
    throw new HttpError(429, `Home Base is at its limit of ${caps.total} background workers`);
  }
  const chat = r.createChat(bot.projectId, { title: `Worker: ${title}`, cwd: bot.workspacePath });
  const w: BotWorker = {
    id: `bw_${randomBytes(6).toString("hex")}`,
    botId: bot.id,
    projectId: bot.projectId,
    chatId: chat.id,
    title,
    prompt,
    status: "running",
    createdBy: input.createdBy,
    startedAt: Date.now(),
  };
  const store = readStore();
  store.workers.push(w);
  writeStore(store);
  appendTrace("info", `bot ${bot.id} started background worker ${w.id} (${input.createdBy})`, "bots");
  void r.startRun(w, buildWorkerPrompt(bot.name || "", title, prompt)).catch((e) =>
    settleWorkerRun({
      projectId: w.projectId,
      chatId: w.chatId,
      outcome: "error",
      error: e instanceof Error ? e.message : String(e),
    }),
  );
  return w;
}

export function buildWorkerWakePrompt(w: BotWorker): string {
  const head =
    w.status === "done"
      ? `Your background worker "${w.title}" (${w.id}) finished.`
      : `Your background worker "${w.title}" (${w.id}) stopped with an error${w.error ? `: ${w.error}` : ""}.`;
  return [
    head,
    "Its report is below. Review it and continue the work or tell the operator what matters.",
    "<<<worker_report",
    w.summary || "(no summary)",
    "worker_report>>>",
  ].join("\n");
}

export async function settleWorkerRun(info: {
  projectId: string;
  chatId: string;
  outcome: "done" | "error" | "cancelled";
  error?: string;
}): Promise<BotWorker | null> {
  const found = readStore().workers.find(
    (x) => x.projectId === info.projectId && x.chatId === info.chatId && x.status === "running",
  );
  if (!found) return null;
  // 1.27: a steer stops the current turn on purpose; the steer message runs next.
  if (info.outcome === "cancelled" && found.steerPending) {
    patchWorker(found.id, { steerPending: false });
    return getBotWorker(found.id);
  }
  const r = await rt();
  let summary = "";
  try {
    summary = r.scrub(found.botId, r.lastAssistantText(found.projectId, found.chatId)).trim();
  } catch {
    /* ignore */
  }
  if (summary.length > MAX_SUMMARY) summary = `${summary.slice(0, MAX_SUMMARY)}…`;
  const w = patchWorker(found.id, {
    status: info.outcome,
    endedAt: Date.now(),
    summary: summary || undefined,
    error: info.error ? String(info.error).slice(0, 300) : undefined,
  });
  if (!w) return null;
  // Cancelled workers were stopped on purpose — don't wake the bot about it.
  if (w.status !== "cancelled") {
    try {
      await r.wake(w.botId, buildWorkerWakePrompt(w));
      patchWorker(w.id, { woke: true });
      w.woke = true;
    } catch (e) {
      appendTrace("warn", `worker ${w.id} wake failed: ${e instanceof Error ? e.message : e}`, "bots");
    }
  }
  return w;
}

export async function cancelBotWorker(id: string, scopeBotId?: string): Promise<BotWorker> {
  const w = getBotWorker(id, scopeBotId);
  if (!w) throw new HttpError(404, "worker not found");
  if (w.status === "waiting_approval") {
    patchWorker(w.id, { status: "cancelled", endedAt: Date.now(), waitingApprovalId: undefined });
    return getBotWorker(w.id)!;
  }
  if (w.status !== "running") return w;
  const r = await rt();
  patchWorker(w.id, { status: "cancelled", endedAt: Date.now() });
  try {
    await r.cancelRun(w.projectId, w.chatId);
  } catch {
    /* already marked cancelled */
  }
  return getBotWorker(w.id)!;
}

// ---- 1.27: steer + resume ---------------------------------------------------

export const MAX_STEERS_PER_WORKER = 10;
export const MAX_RESUMES_PER_WORKER = 5;
const MAX_STEER = 4_000;

export function buildWorkerSteerPrompt(from: "bot" | "operator", text: string): string {
  return [
    `New direction from ${from === "operator" ? "the operator" : "the bot that started you"} (applies from now on):`,
    text,
    "",
    "Adjust the task accordingly and keep going. Finish with the usual short summary.",
  ].join("\n");
}

export function buildWorkerResumePrompt(w: BotWorker, note: string): string {
  return [
    `Resume this background task: "${w.title}". It ${w.status === "done" ? "finished" : w.status === "cancelled" ? "was stopped" : w.status === "waiting_approval" ? "was paused waiting for the operator's approval" : `stopped with an error${w.error ? ` (${w.error})` : ""}`}.`,
    "Your earlier work and messages are above in this chat — pick up where it left off; don't redo finished steps.",
    ...(note ? ["", "Extra direction:", note] : []),
    "",
    "Finish with a short plain summary of what you did, what you found, and anything left undone.",
  ].join("\n");
}

/**
 * Idempotency guard: steer / resume claim a worker synchronously (before any await) and hold
 * the claim until they finish, so two concurrent calls cannot both pass the status and cap
 * checks, start the same work twice, or overwrite each other's counters.
 */
const inFlight = new Set<string>();
function claim(id: string, what: string): () => void {
  if (inFlight.has(id)) throw new HttpError(409, `worker is already being ${what} — wait for that to finish`);
  inFlight.add(id);
  return () => inFlight.delete(id);
}
export function _resetBotWorkerClaimsForTests(): void {
  inFlight.clear();
}

/** Interject a message into a running worker (it stops the current turn and continues with it). */
export async function steerBotWorker(
  id: string,
  text: unknown,
  opts: { scopeBotId?: string; from: "bot" | "operator" },
): Promise<BotWorker> {
  const w0 = getBotWorker(id, opts.scopeBotId);
  if (!w0) throw new HttpError(404, "worker not found");
  if (w0.status !== "running") throw new HttpError(409, `worker is ${w0.status} — use resume to restart it`);
  const msg = String(text ?? "").trim();
  if (!msg) throw new HttpError(400, "message required");
  if (msg.length > MAX_STEER) throw new HttpError(400, `message too long (max ${MAX_STEER})`);
  const release = claim(w0.id, "steered");
  try {
    const r = await rt();
    if (!r.steerRun) throw new HttpError(501, "steering is not available");
    // Re-read after the await: status and the counter may have changed.
    const w = getBotWorker(id, opts.scopeBotId);
    if (!w) throw new HttpError(404, "worker not found");
    if (w.status !== "running") throw new HttpError(409, `worker is ${w.status} — use resume to restart it`);
    if ((w.steers || 0) >= MAX_STEERS_PER_WORKER) {
      throw new HttpError(429, `this worker was already steered ${MAX_STEERS_PER_WORKER} times — cancel and start a new one`);
    }
    patchWorker(w.id, { steerPending: true, steers: (w.steers || 0) + 1 });
    try {
      await r.steerRun(w, buildWorkerSteerPrompt(opts.from, msg));
    } catch (e) {
      patchWorker(w.id, { steerPending: false });
      throw e;
    }
    appendTrace("info", `worker ${w.id} steered (${opts.from})`, "bots");
    return getBotWorker(w.id)!;
  } finally {
    release();
  }
}

/** Restart a finished / stopped / failed worker in the same chat (same caps as a new worker). */
export async function resumeBotWorker(
  id: string,
  note: unknown,
  opts: { scopeBotId?: string; from: "bot" | "operator"; fromChatId?: string },
): Promise<BotWorker> {
  const w0 = getBotWorker(id, opts.scopeBotId);
  if (!w0) throw new HttpError(404, "worker not found");
  if (w0.status === "running") throw new HttpError(409, "worker is still running — steer it instead");
  if (opts.fromChatId && isBotWorkerChat(w0.projectId, opts.fromChatId)) {
    throw new HttpError(400, "background workers cannot resume workers");
  }
  const extra = String(note ?? "").trim();
  if (extra.length > MAX_STEER) throw new HttpError(400, `note too long (max ${MAX_STEER})`);
  const release = claim(w0.id, "resumed");
  try {
    const r = await rt();
    const caps = await botWorkerCaps();
    // Everything from here to the status patch is synchronous: re-read and decide on fresh state.
    const w = getBotWorker(id, opts.scopeBotId);
    if (!w) throw new HttpError(404, "worker not found");
    if (w.status === "running") throw new HttpError(409, "worker is still running — steer it instead");
    if ((w.resumes || 0) >= MAX_RESUMES_PER_WORKER) {
      throw new HttpError(429, `this worker was already resumed ${MAX_RESUMES_PER_WORKER} times — start a new one`);
    }
    if (!r.getBot(w.botId)) throw new HttpError(404, "bot not found");
    const running = readStore().workers.filter((x) => x.status === "running");
    if (running.filter((x) => x.botId === w.botId).length >= caps.perBot) {
      throw new HttpError(429, `this bot already has ${caps.perBot} background worker(s) running`);
    }
    if (running.length >= caps.total) {
      throw new HttpError(429, `Home Base is at its limit of ${caps.total} background workers`);
    }
    const prompt = buildWorkerResumePrompt(w, extra);
    patchWorker(w.id, {
      status: "running",
      endedAt: undefined,
      error: undefined,
      woke: undefined,
      steerPending: false,
      waitingApprovalId: undefined,
      resumes: (w.resumes || 0) + 1,
    });
    appendTrace("info", `worker ${w.id} resumed (${opts.from})`, "bots");
    void r.startRun(getBotWorker(w.id)!, prompt).catch((e) =>
      settleWorkerRun({ projectId: w.projectId, chatId: w.chatId, outcome: "error", error: e instanceof Error ? e.message : String(e) }),
    );
    return getBotWorker(w.id)!;
  } finally {
    release();
  }
}

export async function cancelAllBotWorkers(botId?: string): Promise<number> {
  let n = 0;
  for (const w of listBotWorkers(botId)) {
    if (w.status !== "running") continue;
    await cancelBotWorker(w.id);
    n++;
  }
  return n;
}


/**
 * Free a running worker's slot without parking it on an approval card (used when a
 * duplicate ask is folded into an already-pending card for a different chat/run).
 */
export function releaseRunningWorker(projectId: string, chatId: string): BotWorker | null {
  const found = readStore().workers.find(
    (x) => x.projectId === projectId && x.chatId === chatId && x.status === "running",
  );
  if (!found) return null;
  return patchWorker(found.id, { status: "cancelled", endedAt: Date.now() });
}

/** Park a running worker so an unattended approval can wait (24h, survives a restart) without holding a slot. */
export function parkBotWorkerForApproval(projectId: string, chatId: string, approvalId: string): BotWorker | null {
  const found = readStore().workers.find(
    (x) => x.projectId === projectId && x.chatId === chatId && x.status === "running",
  );
  if (!found) return null;
  return patchWorker(found.id, {
    status: "waiting_approval",
    waitingApprovalId: approvalId,
    endedAt: Date.now(),
    steerPending: false,
  });
}

/** Boot: runs don't survive a restart, so mark leftovers as interrupted. */
export function recoverBotWorkersOnBoot(): number {
  const store = readStore();
  let n = 0;
  for (const w of store.workers) {
    if (w.status === "running") {
      w.status = "error";
      w.error = "interrupted by a Home Base restart";
      w.endedAt = Date.now();
      n++;
    }
    // waiting_approval is on disk and must survive a restart (the card does too).
  }
  if (n) writeStore(store);
  return n;
}

/** Subscribe to run-settled events at boot so finished workers report back. */
export async function startBotWorkerWatcher(): Promise<void> {
  recoverBotWorkersOnBoot();
  try {
    const { hydrateUnattendedApprovals } = await import("./approvals");
    hydrateUnattendedApprovals();
  } catch {
    /* ignore */
  }
  await rt();
}

export function _resetBotWorkersForTests(): void {
  writeStore({ version: 1, workers: [] });
}
