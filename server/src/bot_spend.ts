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
import { readCursorSdkVersion, reportTokenSpend } from "./cursor_sdk_version";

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
  // 1.27: a NEW token cap must be at least MIN_TOKEN_CAP (a cap already set keeps its value, whatever it is).
  if (maxTokens && maxTokens < MIN_TOKEN_CAP && s.caps[botId]?.maxTokens !== maxTokens) {
    throw new HttpError(
      400,
      `A token cap below ${MIN_TOKEN_CAP.toLocaleString("en-US")} can't be held: one model call is about 17,000 tokens, mostly the bot's own context. ` +
        "Use a turn cap instead (it is exact), or set at least 50,000 tokens.",
    );
  }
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

export function getBotSpend(botId: string, now = Date.now(), sdkVersion?: string | null): {
  cap: BotSpendCap | null;
  usage: BotSpendUsage & { tokensKnown: boolean };
  over: boolean;
  reason: string;
  /** Set when an existing token cap is below the minimum (it keeps working as set). */
  warning?: string;
  /** Set when the token cap is too small for real work (about 2 model calls at 50,000). */
  capLabel?: string;
  /**
   * False on SDK 1.3.x (no model-call-completed). `tokenSpend` is then "unknown",
   * never 0 and never "$0". Omit `sdkVersion` to use the package actually loaded.
   */
  tokensKnown: boolean;
  tokenSpend: number | "unknown";
} {
  const s = readStore();
  const usage = { ...usageFor(s, botId, now) };
  const cap = s.caps[botId] || null;
  const reason = overReason(cap, usage, botId);
  const warning = capWarning(cap);
  const capLabel = spendCapLabel(cap?.maxTokens);
  const version = sdkVersion === undefined ? readCursorSdkVersion() : sdkVersion;
  const reported = reportTokenSpend(usage.tokens, version);
  return {
    cap,
    usage: { ...usage, tokensKnown: reported.tokensKnown },
    over: !!reason,
    reason,
    ...(warning ? { warning } : {}),
    ...(capLabel ? { capLabel } : {}),
    tokensKnown: reported.tokensKnown,
    tokenSpend: reported.tokenSpend,
  };
}

/**
 * 1.27 — token caps are checked before EACH model call. The Cursor SDK has no
 * per-call max-tokens option, so Home Base meters the events it really emits
 * (`token-delta` while a call streams, `model-call-completed` with per-call
 * usage, `turn-ended` with the turn total) and cancels the run when what is
 * left would not cover the next call.
 */
/** Smallest token cap a NEW cap may have: a typical call is ~17k tokens (mostly context). */
export const MIN_TOKEN_CAP = 50_000;
/** Before a bot has any observed call, assume this many tokens per call (context + output). */
export function minPassTokens(): number {
  const n = Math.floor(Number(process.env.HOMEBASE_BOT_MIN_PASS_TOKENS));
  return Number.isFinite(n) && n > 0 ? n : 20_000;
}
const callEstimate = new Map<string, { ema: number; last: number }>();
type RunState = { recorded: number; streamedOut: number; sinceCheck: number; completed: number };
const runs = new Map<string, RunState>();
/** Streamed output tokens between cap checks (keeps the file reads rare). */
const DELTA_CHECK_EVERY = 200;
/** Calls grow as a pass accumulates context. */
const GROWTH = 1.1;

/** Expected size of this bot's next model call: its recent calls (+10% growth), else the cold default. */
export function botCallEstimate(botId: string): number {
  const e = callEstimate.get(botId);
  return e ? Math.max(1, Math.round(Math.max(e.ema, e.last) * GROWTH)) : minPassTokens();
}

/** Warning shown with a token cap that is below the minimum (existing caps are never changed). */
export function capWarning(cap: BotSpendCap | null): string {
  if (!cap?.maxTokens || cap.maxTokens >= MIN_TOKEN_CAP) return "";
  return (
    `This token cap (${cap.maxTokens.toLocaleString("en-US")}) is below the ${MIN_TOKEN_CAP.toLocaleString("en-US")} minimum: ` +
    "one model call is about 17,000 tokens (mostly context), so the bot may stop after a call or two. " +
    "Use a turn cap (exact), or raise it to at least 50,000."
  );
}

/** Token caps below this let a bot do very little (H5). */
export const USEFUL_TOKEN_CAP = 200_000;
/** The label shown wherever a cap is set (UI, API and MCP say the same). */
export const SPEND_CAP_LABEL =
  "A 50,000-token cap allows only about 2 model calls: roughly one short answer, not a multi-tool task. For a tight limit use a turn cap (it is exact); a token cap that lets a bot finish real work needs about 200,000 or more.";
/** The label for a given token cap (empty when the cap is big enough for real work). */
export function spendCapLabel(maxTokens?: number | null): string {
  return maxTokens && maxTokens < USEFUL_TOKEN_CAP ? SPEND_CAP_LABEL : "";
}

/** Plain statement of how exact the cap is (UI, API and MCP say the same). */
export const SPEND_CAP_BOUNDARY_NOTE =
  SPEND_CAP_LABEL + " " +
  "A turn cap is exact. A token cap needs at least 50,000 tokens (a model call is about 17,000, mostly the bot's context); " +
  "smaller caps already set stay as set and show a warning, and new ones are refused — use a turn cap instead. " +
  "Before EVERY model call Home Base checks that what is left covers that call's estimated size (the bot's recent calls, " +
  "or about 20,000 until it has any) and stops the run if not; a call that is streaming is also stopped once its output reaches the cap. " +
  "A call already in flight is not cut inside its prompt, so a cap is passed only when a call is bigger than estimated " +
  "(about 10% or less at 50,000 and up).";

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
 * 1.27 — live metering for one run (`runKey` = project:chat), from the events
 * the SDK really emits: `token-delta {tokens}` (output, while a call streams),
 * `model-call-completed {usage}` (one call's input + output) and `turn-ended
 * {usage}` (the turn total, reconciled at the end). Says when the running pass
 * must be cancelled to hold the token cap.
 */
export function observeBotUsage(
  botId: string,
  runKey: string,
  update: Record<string, unknown>,
  now = Date.now(),
): { cancel: boolean; reason: string } {
  const none = { cancel: false, reason: "" };
  const type = String(update?.type || "");
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : 0);
  const usage = update?.usage as Record<string, unknown> | undefined;
  const total = usage && typeof usage === "object" ? n(usage.inputTokens) + n(usage.outputTokens) : 0;
  const st = runs.get(runKey) || { recorded: 0, streamedOut: 0, sinceCheck: 0, completed: 0 };
  const stop = (used: number, cap: BotSpendCap, why: string) => {
    // What streamed but was never reported by a completed call is still spend.
    if (st.streamedOut > 0) {
      recordBotTokens(botId, st.streamedOut, now);
      st.recorded += st.streamedOut;
      st.streamedOut = 0;
    }
    runs.set(runKey, st);
    return {
      cancel: true,
      reason: `${used.toLocaleString("en-US")} of ${cap.maxTokens!.toLocaleString("en-US")} tokens this ${cap.period}${why}`,
    };
  };

  if (type === "token-delta") {
    const tokens = n(update.tokens);
    if (!tokens) return none;
    st.streamedOut += tokens;
    st.sinceCheck += tokens;
    runs.set(runKey, st);
    if (st.sinceCheck < DELTA_CHECK_EVERY) return none;
    st.sinceCheck = 0;
    const cap = readStore().caps[botId];
    if (!cap?.maxTokens) return none;
    const s = readStore();
    // Until a call has completed in this run, its (unreported) prompt is also in flight.
    const inputGuess = st.completed === 0 ? Math.round(callEstimate.get(botId)?.ema || 0) : 0;
    const used = usageFor(s, botId, now).tokens + st.streamedOut + inputGuess;
    if (used >= cap.maxTokens) return stop(used, cap, "");
    return none;
  }

  if (type === "model-call-completed") {
    if (!total) return none;
    st.recorded += total;
    st.streamedOut = 0;
    st.sinceCheck = 0;
    st.completed += 1;
    runs.set(runKey, st);
    const prev = callEstimate.get(botId);
    callEstimate.set(botId, { ema: prev ? prev.ema * 0.7 + total * 0.3 : total, last: total });
    recordBotTokens(botId, total, now);
    const s = readStore();
    const cap = s.caps[botId];
    if (!cap?.maxTokens) return none;
    const used = usageFor(s, botId, now).tokens;
    if (used >= cap.maxTokens) return stop(used, cap, "");
    const next = botCallEstimate(botId);
    if (used + next > cap.maxTokens) {
      return stop(used, cap, `; the next model call (~${next.toLocaleString("en-US")}) would pass it`);
    }
    return none;
  }

  if (type === "turn-ended") {
    runs.delete(runKey);
    if (total > st.recorded) recordBotTokens(botId, total - st.recorded, now);
  }
  return none;
}

export function _resetBotSpendEstimatesForTests(): void {
  callEstimate.clear();
  runs.clear();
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

/** Test seam: an existing cap as an older version could have stored it (below the new-cap minimum). */
export function _seedLegacyCapForTests(botId: string, cap: Omit<BotSpendCap, "updatedAt">): void {
  const s = readStore();
  s.caps[botId] = { ...cap, updatedAt: Date.now() };
  writeStore(s);
}
