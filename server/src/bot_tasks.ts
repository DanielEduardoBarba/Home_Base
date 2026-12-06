/**
 * 1.27 (d) — a lasting task list per bot. Tasks survive restarts and new
 * chats, are listed in the bot's context so it resumes open work, and are
 * closed with a result when done. Store: .runtime/bot_tasks.json (0600).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";

export type BotTaskStatus = "open" | "in_progress" | "blocked" | "done" | "cancelled";
export const BOT_TASK_STATUSES: BotTaskStatus[] = ["open", "in_progress", "blocked", "done", "cancelled"];
export type BotTask = {
  id: string;
  title: string;
  status: BotTaskStatus;
  note?: string;
  result?: string;
  workerId?: string;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
};
type Store = { version: 1; tasks: Record<string, BotTask[]> };

export const MAX_OPEN_TASKS = 50;
export const MAX_KEPT_CLOSED = 50;
const STORE = () => join(RUNTIME_DIR, "bot_tasks.json");

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE())) return { version: 1, tasks: {} };
  try {
    const raw = JSON.parse(readFileSync(STORE(), "utf8")) as Store;
    if (raw?.version === 1 && raw.tasks && typeof raw.tasks === "object") return raw;
  } catch {
    /* fallthrough */
  }
  return { version: 1, tasks: {} };
}

function writeStore(s: Store): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${STORE()}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE());
  try {
    chmodSync(STORE(), 0o600);
  } catch {
    /* ignore */
  }
}

const isOpen = (t: BotTask) => t.status !== "done" && t.status !== "cancelled";
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function listBotTasks(botId: string, opts: { includeClosed?: boolean } = {}): BotTask[] {
  const all = readStore().tasks[botId] || [];
  return (opts.includeClosed ? all : all.filter(isOpen)).slice();
}

export function addBotTask(botId: string, input: { title: unknown; note?: unknown; workerId?: unknown }): BotTask {
  if (!botId) throw new HttpError(400, "botId required");
  const title = clip(input.title, 200);
  if (!title) throw new HttpError(400, "title required");
  const s = readStore();
  const list = (s.tasks[botId] ||= []);
  if (list.filter(isOpen).length >= MAX_OPEN_TASKS) {
    throw new HttpError(409, `too many open tasks (max ${MAX_OPEN_TASKS}); close some first`);
  }
  const now = Date.now();
  const task: BotTask = {
    id: randomBytes(5).toString("hex"),
    title,
    status: "open",
    ...(input.note ? { note: clip(input.note, 1000) } : {}),
    ...(input.workerId ? { workerId: clip(input.workerId, 64) } : {}),
    createdAt: now,
    updatedAt: now,
  };
  list.push(task);
  writeStore(s);
  return task;
}

export function updateBotTask(
  botId: string,
  taskId: string,
  patch: { status?: unknown; note?: unknown; result?: unknown; title?: unknown; workerId?: unknown },
): BotTask {
  const s = readStore();
  const list = s.tasks[botId] || [];
  const t = list.find((x) => x.id === taskId);
  if (!t) throw new HttpError(404, "task not found");
  if (patch.status !== undefined) {
    const st = String(patch.status) as BotTaskStatus;
    if (!BOT_TASK_STATUSES.includes(st)) throw new HttpError(400, `status must be one of ${BOT_TASK_STATUSES.join(", ")}`);
    t.status = st;
    if (!isOpen(t)) t.closedAt = Date.now();
    else delete t.closedAt;
  }
  if (patch.title !== undefined && clip(patch.title, 200)) t.title = clip(patch.title, 200);
  if (patch.note !== undefined) t.note = clip(patch.note, 1000);
  if (patch.result !== undefined) t.result = clip(patch.result, 2000);
  if (patch.workerId !== undefined) t.workerId = clip(patch.workerId, 64);
  t.updatedAt = Date.now();
  // Keep the newest closed tasks only.
  const closed = list.filter((x) => !isOpen(x)).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
  const drop = new Set(closed.slice(MAX_KEPT_CLOSED).map((x) => x.id));
  s.tasks[botId] = list.filter((x) => !drop.has(x.id));
  writeStore(s);
  return t;
}

export function deleteBotTasks(botId: string): void {
  const s = readStore();
  if (s.tasks[botId]) {
    delete s.tasks[botId];
    writeStore(s);
  }
}

/** Context block so the bot resumes open work in any new chat or run. */
export function botTasksPromptBlock(botId: string): string {
  const open = listBotTasks(botId);
  const lines = [
    `=== TASKS ===`,
    `- Track real work with homebase_bot_task_add / homebase_bot_task_update / homebase_bot_task_list: add a task ` +
      `when you take on work that will not finish in this reply, set in_progress or blocked as it moves, and close it ` +
      `with status done (and the result) or cancelled. Link a background worker with workerId.`,
  ];
  if (open.length) {
    lines.push(`- Your open tasks (resume these; report results when done):`);
    for (const t of open.slice(0, 15)) {
      lines.push(`  - [${t.status}] ${t.title} (task ${t.id})${t.note ? ` — ${clip(t.note, 120)}` : ""}${t.workerId ? ` [worker ${t.workerId}]` : ""}`);
    }
    if (open.length > 15) lines.push(`  - …and ${open.length - 15} more (homebase_bot_task_list).`);
  }
  return lines.join("\n");
}

export function _resetBotTasksForTests(): void {
  writeStore({ version: 1, tasks: {} });
}
