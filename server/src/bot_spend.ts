/**
 * Per-bot spending cap (1.26).
 *
 * What we can meter: the Cursor SDK reports token usage on some stream
 * updates (usage / token-delta events) but never a price, so the cap is in
 * TOKENS when the SDK reports them and in TURNS (one per started run) as a
 * proxy that always works. The operator sets either or both per bot for a
 * day / week / month window. When a bot is at its cap, new runs for it are
 * not started (chat, routines, triggers, workers alike) and its chat gets one
 * visible notice per window. A run already in progress is not cut off.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";

const STORE_PATH = join(RUNTIME_DIR, "bot_spend.json");


export type SpendPeriod = "day" | "week" | "month";
export type BotSpendCap = { period: SpendPeriod; maxTokens?: number; maxTurns?: number; updatedAt: number };
export type BotSpendUsage = { window: string; tokens: number; turns: number; noticeChats?: string[] };
type Store = { version: 1; caps: Record<string, BotSpendCap>; usage: Record<string, BotSpendUsage> };

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return { version: 1, caps: {}, usage: {} };
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (raw?.version === 1 && raw.caps && raw.usage) return raw;
  } catch {
    /* fallthrough */
  }
  return { version: 1, caps: {}, usage: {} };
}

function writeStore(s: Store): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

/**
 * 1.27 — day / week / month caps reset at local midnight in the spend time
 * zone: HOMEBASE_SPEND_TZ (IANA name), default America/New_York. An invalid
 * zone falls back to the default.
 */
export const DEFAULT_SPEND_TZ = "America/New_York";
export function spendTimeZone(): string {
  const tz = (process.env.HOMEBASE_SPEND_TZ || "").trim();
  if (tz) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    } catch {
      /* fall back */
    }
  }
  return DEFAULT_SPEND_TZ;
}

function zonedYmd(now: number, tz: string): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(now));
  const get = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  return { y: get("year"), m: get("month"), d: get("day") };
}

/** Window key in the spend time zone: 2026-12-04 / 2026-W49 / 2026-12. */
export function spendWindow(period: SpendPeriod, now = Date.now()): string {
  const { y, m: mon, d: day0 } = zonedYmd(now, spendTimeZone());
  const m = String(mon).padStart(2, "0");
  if (period === "month") return `${y}-${m}`;
  if (period === "day") return `${y}-${m}-${String(day0).padStart(2, "0")}`;
  // ISO week of the local calendar date
  const t = new Date(Date.UTC(y, mon - 1, day0));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const wk = Math.ceil(((t.getTime() - y0.getTime()) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(wk).padStart(2, "0")}`;
}

function posInt(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, "caps must be positive whole numbers");
  return n;
}

export function getBotSpendCap(botId: string): BotSpendCap | null {
  return readStore().caps[botId] || null;
}

export function setBotSpendCap(botId: string, input: Record<string, unknown>): BotSpendCap {
  if (!botId) throw new HttpError(400, "botId required");
  const period = String(input.period || "day") as SpendPeriod;
  if (!["day", "week", "month"].includes(period)) throw new HttpError(400, "period must be day, week or month");
  const maxTokens = posInt(input.maxTokens);
  const maxTurns = posInt(input.maxTurns);
  const s = readStore();
  if (!maxTokens && !maxTurns) {
    delete s.caps[botId];
    writeStore(s);
    return { period, updatedAt: Date.now() };
  }
  s.caps[botId] = { period, ...(maxTokens ? { maxTokens } : {}), ...(maxTurns ? { maxTurns } : {}), updatedAt: Date.now() };
  writeStore(s);
  return s.caps[botId]!;
}

function usageFor(s: Store, botId: string, now: number): BotSpendUsage {
  const cap = s.caps[botId];
  const window = spendWindow(cap?.period || "day", now);
  const u = s.usage[botId];
  if (!u || u.window !== window) {
    s.usage[botId] = { window, tokens: 0, turns: 0 };
  }
  return s.usage[botId]!;
}

export function getBotSpend(botId: string, now = Date.now()): {
  cap: BotSpendCap | null;
  usage: BotSpendUsage;
  over: boolean;
  reason: string;
} {
  const s = readStore();
  const usage = { ...usageFor(s, botId, now) };
  const cap = s.caps[botId] || null;
  const reason = overReason(cap, usage, botId);
  return { cap, usage, over: !!reason, reason };
}

/**
 * 1.27 — token caps are enforced per model call, not per pass. The Cursor SDK
 * has no max-tokens option, so instead: (1) a pass is refused before it starts
 * when the allowance left is below one model call (MIN or the bot's observed
 * average call); (2) every model call's usage is counted as it completes, and
 * the running pass is cancelled when the cap is reached or the next call
 * would pass it. Overshoot is then bounded by a single model call.
 */
export function minPassTokens(): number {
  const n = Math.floor(Number(process.env.HOMEBASE_BOT_MIN_PASS_TOKENS));
  return Number.isFinite(n) && n > 0 ? n : 8_000;
}
const callEstimate = new Map<string, number>();
const runCounted = new Map<string, number>();

/** Expected size of this bot's next model call (EMA of observed calls; MIN until seen). */
export function botCallEstimate(botId: string): number {
  return Math.max(minPassTokens(), Math.round(callEstimate.get(botId) || 0));
}

/** Plain statement of how exact the cap is (UI, API and MCP say the same). */
export const SPEND_CAP_BOUNDARY_NOTE =
  "The cap is checked before each pass (each run, double-check, worker, reviewer). A turn cap is exact. " +
  "Token caps are counted per model call: a pass does not start when less than about one model call is left " +
  "(a single call can be tens of thousands of tokens, mostly the prompt), and a running pass is stopped as soon " +
  "as the cap is reached or its next call would pass it — so a token cap is exceeded by at most part of one model call.";

function overReason(cap: BotSpendCap | null, u: BotSpendUsage, botId?: string): string {
  if (!cap) return "";
  if (cap.maxTokens && botId && u.tokens < cap.maxTokens) {
    const left = cap.maxTokens - u.tokens;
    const need = botCallEstimate(botId);
    if (left < need) {
      return `${u.tokens.toLocaleString("en-US")} of ${cap.maxTokens.toLocaleString("en-US")} tokens this ${cap.period} — ${left.toLocaleString("en-US")} left, less than one model call (~${need.toLocaleString("en-US")})`;
    }
  }
  if (cap.maxTokens && u.tokens >= cap.maxTokens) {
    return `${u.tokens.toLocaleString("en-US")} of ${cap.maxTokens.toLocaleString("en-US")} tokens this ${cap.period}`;
  }
  if (cap.maxTurns && u.turns >= cap.maxTurns) return `${u.turns} of ${cap.maxTurns} turns this ${cap.period}`;
  return "";
}

/**
 * Called when a bot run is about to start. Over the cap → {allowed:false} and
 * whether this chat should get the (once per window) notice. Otherwise the
 * turn is counted.
 */
export function beginBotTurn(
  botId: string,
  chatId: string,
  now = Date.now(),
): { allowed: true } | { allowed: false; reason: string; notify: boolean } {
  const s = readStore();
  const u = usageFor(s, botId, now);
  const reason = overReason(s.caps[botId] || null, u, botId);
  if (reason) {
    const notified = (u.noticeChats ||= []);
    const notify = !notified.includes(chatId);
    if (notify) notified.push(chatId);
    writeStore(s);
    return { allowed: false, reason, notify };
  }
  u.turns += 1;
  writeStore(s);
  return { allowed: true };
}

/**
 * 1.26 — gate for one pass of a multi-pass run (recursive checklist /
 * worker / reviewer, room double-check). Checked before EACH pass, not only
 * at run start. `count: true` is for passes that do not go through the chat
 * run path (which counts its own turn): it counts the pass when allowed.
 * Returns the cap reason when the pass must not start, else "".
 */
export function botPassGate(botId: string, opts: { count?: boolean } = {}, now = Date.now()): string {
  const s = readStore();
  const u = usageFor(s, botId, now);
  const reason = overReason(s.caps[botId] || null, u, botId);
  if (reason) return reason;
  if (opts.count) {
    u.turns += 1;
    writeStore(s);
  }
  return "";
}

/**
 * Token usage from an SDK stream update (0 when it carries none). Only the
 * `turn-ended` usage is counted: it is the turn's total, so also counting
 * `token-delta` / `model-call-completed` would double-count. Per the SDK,
 * `inputTokens` already includes cache reads/writes, so total = input + output.
 */
export function tokensFromUpdate(update: Record<string, unknown>): number {
  if (String(update?.type || "") !== "turn-ended") return 0;
  const u = update.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== "object") return 0;
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  return n(u.inputTokens) + n(u.outputTokens);
}

/**
 * 1.27 — live metering for one run (`runKey` = project:chat). Counts each
 * model call as it completes, reconciles with the turn total at turn end, and
 * says when the running pass must be cancelled to hold the token cap.
 */
export function observeBotUsage(
  botId: string,
  runKey: string,
  update: Record<string, unknown>,
  now = Date.now(),
): { cancel: boolean; reason: string } {
  const type = String(update?.type || "");
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  const usage = update?.usage as Record<string, unknown> | undefined;
  const total = usage && typeof usage === "object" ? n(usage.inputTokens) + n(usage.outputTokens) : 0;
  if (type === "model-call-completed") {
    if (!total) return { cancel: false, reason: "" };
    runCounted.set(runKey, (runCounted.get(runKey) || 0) + total);
    const prev = callEstimate.get(botId);
    callEstimate.set(botId, prev ? prev * 0.7 + total * 0.3 : total);
    recordBotTokens(botId, total, now);
    const s = readStore();
    const cap = s.caps[botId];
    if (!cap?.maxTokens) return { cancel: false, reason: "" };
    const used = usageFor(s, botId, now).tokens;
    if (used >= cap.maxTokens) {
      return { cancel: true, reason: `${used.toLocaleString("en-US")} of ${cap.maxTokens.toLocaleString("en-US")} tokens this ${cap.period}` };
    }
    const next = botCallEstimate(botId);
    if (used + next > cap.maxTokens) {
      return {
        cancel: true,
        reason: `${used.toLocaleString("en-US")} of ${cap.maxTokens.toLocaleString("en-US")} tokens this ${cap.period}; the next model call (~${next.toLocaleString("en-US")}) would pass it`,
      };
    }
    return { cancel: false, reason: "" };
  }
  if (type === "turn-ended") {
    const counted = runCounted.get(runKey) || 0;
    runCounted.delete(runKey);
    if (total > counted) recordBotTokens(botId, total - counted, now);
  }
  return { cancel: false, reason: "" };
}

export function _resetBotSpendEstimatesForTests(): void {
  callEstimate.clear();
  runCounted.clear();
}

export function recordBotTokens(botId: string, tokens: number, now = Date.now()): void {
  if (!(tokens > 0)) return;
  const s = readStore();
  usageFor(s, botId, now).tokens += Math.floor(tokens);
  writeStore(s);
}

/** Operator "resume": clear this window's counters (the cap itself stays). */
export function resetBotSpendWindow(botId: string, now = Date.now()): BotSpendUsage {
  const s = readStore();
  const cap = s.caps[botId];
  s.usage[botId] = { window: spendWindow(cap?.period || "day", now), tokens: 0, turns: 0 };
  writeStore(s);
  return s.usage[botId]!;
}

export function deleteBotSpend(botId: string): void {
  const s = readStore();
  delete s.caps[botId];
  delete s.usage[botId];
  writeStore(s);
}

export function spendNoticeText(reason: string): string {
  return `Paused: this bot reached its spending cap (${reason}). New work for it won't start until the operator raises the cap or resumes it in the bot's settings.`;
}

export function _resetBotSpendForTests(): void {
  writeStore({ version: 1, caps: {}, usage: {} });
}
