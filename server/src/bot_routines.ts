/**
 * Home Base Bot routines — cron/scheduled preflight (http/shell) with
 * conditional wake. The scheduler never spends model tokens on a poll;
 * it only calls botChatSend when wakeWhen says so.
 *
 * State: .runtime/bot_routines.json
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";
import { getBot, botChatSend, type BotChatMode, normalizeBotChatMode } from "./bots";
import { appendTrace } from "./trace";
import { pushNotification } from "./notifications";

const STORE_PATH = join(RUNTIME_DIR, "bot_routines.json");
const TICK_MS = 20_000;
const MIN_EVERY_MS = 60_000;
const MAX_SHELL_MS = 60_000;
const MAX_HTTP_MS = 30_000;

export type BotRoutineSchedule =
  | { kind: "cron"; expr: string }
  | { kind: "every"; everyMs: number }
  | { kind: "at"; atIso: string }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "hourly"; minute: number }
  | { kind: "weekly"; days: number[]; hour: number; minute: number };

export type BotRoutinePreflight =
  | { type: "none" }
  | {
      type: "http";
      url: string;
      method?: string;
      expectStatus?: number;
      expectBodyIncludes?: string;
      timeoutMs?: number;
    }
  | {
      type: "shell";
      command: string;
      cwd?: string;
      expectExitCode?: number;
      expectStdoutIncludes?: string;
      timeoutMs?: number;
    };

export type BotRoutineWakeWhen =
  | { mode: "always" }
  | { mode: "preflight_ok" }
  | { mode: "preflight_fail" }
  | { mode: "stdout_includes"; text: string }
  | { mode: "stdout_not_includes"; text: string };

export type BotRoutineLastResult = {
  at: number;
  woke: boolean;
  reason: string;
  preflightOk?: boolean;
  preflightDetail?: string;
  exitCode?: number | null;
  status?: number | null;
};

export type BotRoutine = {
  id: string;
  botId: string;
  name: string;
  enabled: boolean;
  schedule: BotRoutineSchedule;
  /** IANA tz; empty → host local */
  timezone?: string;
  preflight: BotRoutinePreflight;
  wakeWhen: BotRoutineWakeWhen;
  wakePrompt: string;
  mode?: BotChatMode;
  model?: string;
  lastRunAt?: number;
  lastResult?: BotRoutineLastResult;
  nextRunAt?: number | null;
  createdAt: number;
  updatedAt: number;
  createdBy?: "human" | "mcp" | "bot" | "system";
};

type Store = {
  version: 1;
  routines: BotRoutine[];
};

let tickTimer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

function emptyStore(): Store {
  return { version: 1, routines: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.routines)) {
      return emptyStore();
    }
    return raw;
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

function newId(): string {
  return randomBytes(8).toString("hex");
}

function clampInt(n: unknown, lo: number, hi: number, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, Math.floor(v)));
}

/** Parse "m h dom mon dow" — supports *, ranges, lists, steps. */
export function cronMatches(expr: string, d: Date): boolean {
  const parts = String(expr || "").trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hour, dom, mon, dow] = parts;
  const vals = [
    d.getMinutes(),
    d.getHours(),
    d.getDate(),
    d.getMonth() + 1,
    d.getDay(),
  ];
  const fields = [min, hour, dom, mon, dow];
  const limits = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 6],
  ] as const;
  for (let i = 0; i < 5; i++) {
    if (!fieldMatches(fields[i]!, vals[i]!, limits[i]![0], limits[i]![1])) {
      return false;
    }
  }
  return true;
}

function fieldMatches(
  field: string,
  value: number,
  lo: number,
  hi: number,
): boolean {
  if (field === "*") return true;
  for (const piece of field.split(",")) {
    const stepMatch = /^(\*|\d+(?:-\d+)?)\/(\d+)$/.exec(piece);
    if (stepMatch) {
      const base = stepMatch[1]!;
      const step = Math.max(1, parseInt(stepMatch[2]!, 10) || 1);
      let a = lo;
      let b = hi;
      if (base !== "*") {
        const [x, y] = base.split("-").map((n) => parseInt(n, 10));
        a = x!;
        b = y == null || Number.isNaN(y) ? x! : y!;
      }
      for (let n = a; n <= b; n += step) {
        if (n === value) return true;
      }
      continue;
    }
    const range = /^(\d+)-(\d+)$/.exec(piece);
    if (range) {
      const a = parseInt(range[1]!, 10);
      const b = parseInt(range[2]!, 10);
      if (value >= a && value <= b) return true;
      continue;
    }
    if (parseInt(piece, 10) === value) return true;
  }
  return false;
}

export function computeNextRunAt(
  schedule: BotRoutineSchedule,
  fromMs = Date.now(),
): number | null {
  const from = new Date(fromMs);
  if (schedule.kind === "at") {
    const t = Date.parse(schedule.atIso);
    if (!Number.isFinite(t)) return null;
    return t > fromMs ? t : null;
  }
  if (schedule.kind === "every") {
    const every = Math.max(MIN_EVERY_MS, Math.floor(schedule.everyMs || 0));
    return fromMs + every;
  }
  // Scan forward up to 8 days minute-by-minute for cron/daily/hourly/weekly.
  const start = new Date(from);
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  for (let i = 0; i < 60 * 24 * 8; i++) {
    const d = new Date(start.getTime() + i * 60_000);
    if (scheduleMatchesAt(schedule, d)) return d.getTime();
  }
  return null;
}

export function scheduleMatchesAt(
  schedule: BotRoutineSchedule,
  d: Date,
): boolean {
  if (schedule.kind === "cron") return cronMatches(schedule.expr, d);
  if (schedule.kind === "daily") {
    return (
      d.getHours() === clampInt(schedule.hour, 0, 23, 0) &&
      d.getMinutes() === clampInt(schedule.minute, 0, 59, 0)
    );
  }
  if (schedule.kind === "hourly") {
    return d.getMinutes() === clampInt(schedule.minute, 0, 59, 0);
  }
  if (schedule.kind === "weekly") {
    const days = Array.isArray(schedule.days) ? schedule.days : [];
    return (
      days.includes(d.getDay()) &&
      d.getHours() === clampInt(schedule.hour, 0, 23, 0) &&
      d.getMinutes() === clampInt(schedule.minute, 0, 59, 0)
    );
  }
  if (schedule.kind === "at") {
    const t = Date.parse(schedule.atIso);
    return Number.isFinite(t) && Math.abs(t - d.getTime()) < 60_000;
  }
  if (schedule.kind === "every") {
    return false; // driven by nextRunAt only
  }
  return false;
}

function normalizeSchedule(raw: unknown): BotRoutineSchedule {
  const s = (raw || {}) as Record<string, unknown>;
  const kind = String(s.kind || "cron").toLowerCase();
  if (kind === "every") {
    return {
      kind: "every",
      everyMs: Math.max(MIN_EVERY_MS, clampInt(s.everyMs, MIN_EVERY_MS, 7 * 86400_000, 3600_000)),
    };
  }
  if (kind === "at") {
    const atIso = String(s.atIso || "").trim();
    if (!atIso || !Number.isFinite(Date.parse(atIso))) {
      throw new HttpError(400, "schedule.atIso must be a valid ISO datetime");
    }
    return { kind: "at", atIso };
  }
  if (kind === "daily") {
    return {
      kind: "daily",
      hour: clampInt(s.hour, 0, 23, 9),
      minute: clampInt(s.minute, 0, 59, 0),
    };
  }
  if (kind === "hourly") {
    return { kind: "hourly", minute: clampInt(s.minute, 0, 59, 0) };
  }
  if (kind === "weekly") {
    const days = Array.isArray(s.days)
      ? s.days.map((d) => clampInt(d, 0, 6, 1)).filter((d, i, a) => a.indexOf(d) === i)
      : [1];
    if (!days.length) throw new HttpError(400, "schedule.days required for weekly");
    return {
      kind: "weekly",
      days,
      hour: clampInt(s.hour, 0, 23, 9),
      minute: clampInt(s.minute, 0, 59, 0),
    };
  }
  const expr = String(s.expr || "").trim();
  if (!expr || expr.split(/\s+/).length !== 5) {
    throw new HttpError(400, "schedule.expr must be 5-field cron (m h dom mon dow)");
  }
  return { kind: "cron", expr };
}

/** True when `candidate` resolves inside `root` (realpath when the path exists). */
export function pathInsideBotWorkspace(root: string, candidate: string): boolean {
  const rootAbs = resolve(root);
  let rootReal = rootAbs;
  try {
    if (existsSync(rootAbs)) rootReal = realpathSync(rootAbs);
  } catch {
    /* keep rootAbs */
  }
  const candAbs = resolve(candidate);
  let candReal = candAbs;
  try {
    if (existsSync(candAbs)) candReal = realpathSync(candAbs);
  } catch {
    /* keep candAbs */
  }
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  return candReal === rootReal || candReal.startsWith(prefix);
}

/**
 * Scrubbed env for bot routine shell preflights — built from scratch (allowlist).
 * Never inherits host secrets (GH_TOKEN, CURSOR_API_KEY, HOMEBASE_*, etc.).
 */
export function routineShellEnv(opts: {
  botId: string;
  workspacePath: string;
}): Record<string, string> {
  const home = resolve(opts.workspacePath);
  return {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    USER: process.env.USER || "bot",
    LOGNAME: process.env.LOGNAME || process.env.USER || "bot",
    LANG: process.env.LANG || "C.UTF-8",
    LC_ALL: process.env.LC_ALL || process.env.LANG || "C.UTF-8",
    TZ: process.env.TZ || "",
    TERM: process.env.TERM || "dumb",
    SHELL: process.env.SHELL || "/bin/bash",
    HOMEBASE_BOT_ROUTINE: "1",
    HOMEBASE_BOT_ID: String(opts.botId || ""),
  };
}

/**
 * Resolve shell preflight cwd against the bot workspace. Paths that escape are
 * ignored (workspace used instead). Never falls back to $HOME or /tmp.
 */
export function resolveRoutineShellCwd(
  workspacePath: string,
  cwd?: string,
): string {
  const ws = resolve(workspacePath);
  if (!cwd) return ws;
  const resolved = resolve(ws, cwd);
  if (!pathInsideBotWorkspace(ws, resolved)) return ws;
  return resolved;
}

/** Lowercase the first occurrence of each object key so Type/URL aliases work. */
export function lowerKeyedRecord(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (!(lk in out)) out[lk] = v;
  }
  return out;
}

/** Explicit preflight type/kind, lowercased. "" means a payload was given with no type. */
export function preflightTypeOf(raw: unknown): string {
  const p = lowerKeyedRecord(raw);
  if (!p) return "";
  const t = p.type ?? p.kind;
  if (t == null || String(t).trim() === "") return "";
  return String(t).toLowerCase().trim();
}

export function isShellPreflight(raw: unknown): boolean {
  return preflightTypeOf(raw) === "shell";
}

/**
 * Seatmates may only set an explicit http or none preflight. Shell is operator-only.
 * A typeless payload is refused when it would clobber an existing preflight.
 */
export function seatmatePreflightRejected(
  raw: unknown,
  existing?: { type?: string } | null,
): string | null {
  if (raw === undefined) return null;
  const p = lowerKeyedRecord(raw);
  if (!p) return "invalid preflight";
  const type = preflightTypeOf(raw);
  if (type === "shell") {
    return "only the operator (MCP/Web) can add shell preflights";
  }
  if (type === "") {
    if (existing && existing.type && existing.type !== "none") {
      return "preflight type required; existing preflight was not changed";
    }
    return null;
  }
  if (type === "http" || type === "none") return null;
  return `preflight type "${type}" is not allowed`;
}

function normalizePreflight(
  raw: unknown,
  workspacePath?: string,
): BotRoutinePreflight {
  const p = lowerKeyedRecord(raw) || {};
  const type = (preflightTypeOf(raw) || "none");
  if (type === "http") {
    const url = String(p.url || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new HttpError(400, "preflight.url must be http(s)");
    }
    return {
      type: "http",
      url,
      method: String(p.method || "GET").toUpperCase().slice(0, 12),
      expectStatus:
        p.expectStatus == null ? undefined : clampInt(p.expectStatus, 100, 599, 200),
      expectBodyIncludes: p.expectBodyIncludes
        ? String(p.expectBodyIncludes).slice(0, 500)
        : undefined,
      timeoutMs: clampInt(p.timeoutMs, 500, MAX_HTTP_MS, 10_000),
    };
  }
  if (type === "shell") {
    const command = String(p.command || "").trim();
    if (!command) throw new HttpError(400, "preflight.command required");
    if (command.length > 2000) throw new HttpError(400, "preflight.command too long");
    let cwd: string | undefined = p.cwd ? String(p.cwd).slice(0, 500) : undefined;
    if (cwd && workspacePath) {
      // Absolute cwd outside the bot workspace is rejected at create/update time.
      if (cwd.startsWith("/") && !pathInsideBotWorkspace(workspacePath, cwd)) {
        throw new HttpError(
          400,
          "preflight.cwd must be inside the bot workspace",
        );
      }
    }
    return {
      type: "shell",
      command,
      cwd,
      expectExitCode:
        p.expectExitCode == null ? 0 : clampInt(p.expectExitCode, -128, 255, 0),
      expectStdoutIncludes: p.expectStdoutIncludes
        ? String(p.expectStdoutIncludes).slice(0, 500)
        : undefined,
      timeoutMs: clampInt(p.timeoutMs, 500, MAX_SHELL_MS, 15_000),
    };
  }
  return { type: "none" };
}

function normalizeWakeWhen(raw: unknown): BotRoutineWakeWhen {
  const w = (raw || { mode: "preflight_ok" }) as Record<string, unknown>;
  const mode = String(w.mode || "preflight_ok").toLowerCase();
  if (mode === "always") return { mode: "always" };
  if (mode === "preflight_fail") return { mode: "preflight_fail" };
  if (mode === "stdout_includes") {
    const text = String(w.text || "").trim();
    if (!text) throw new HttpError(400, "wakeWhen.text required");
    return { mode: "stdout_includes", text: text.slice(0, 500) };
  }
  if (mode === "stdout_not_includes") {
    const text = String(w.text || "").trim();
    if (!text) throw new HttpError(400, "wakeWhen.text required");
    return { mode: "stdout_not_includes", text: text.slice(0, 500) };
  }
  return { mode: "preflight_ok" };
}

export function listBotRoutines(botId?: string): BotRoutine[] {
  const store = readStore();
  const all = store.routines.slice().sort((a, b) => a.name.localeCompare(b.name));
  if (!botId) return all;
  return all.filter((r) => r.botId === botId);
}

export function getBotRoutine(routineId: string): BotRoutine | null {
  return readStore().routines.find((r) => r.id === routineId) || null;
}

export function createBotRoutine(input: {
  botId: string;
  name: string;
  enabled?: boolean;
  schedule: unknown;
  timezone?: string;
  preflight?: unknown;
  wakeWhen?: unknown;
  wakePrompt: string;
  mode?: string;
  model?: string;
  createdBy?: BotRoutine["createdBy"];
}): BotRoutine {
  const bot = getBot(input.botId);
  if (!bot) throw new HttpError(404, "bot not found");
  const name = String(input.name || "").trim().slice(0, 80);
  if (!name) throw new HttpError(400, "name required");
  const wakePrompt = String(input.wakePrompt || "").trim();
  if (!wakePrompt) throw new HttpError(400, "wakePrompt required");
  const schedule = normalizeSchedule(input.schedule);
  const preflight = normalizePreflight(input.preflight, bot.workspacePath);
  const wakeWhen = normalizeWakeWhen(input.wakeWhen);
  const now = Date.now();
  const routine: BotRoutine = {
    id: newId(),
    botId: input.botId,
    name,
    enabled: input.enabled !== false,
    schedule,
    timezone: input.timezone ? String(input.timezone).slice(0, 64) : undefined,
    preflight,
    wakeWhen,
    wakePrompt: wakePrompt.slice(0, 8000),
    mode: input.mode ? normalizeBotChatMode(input.mode) : undefined,
    model: input.model ? String(input.model).trim().slice(0, 80) : undefined,
    nextRunAt: computeNextRunAt(schedule, now),
    createdAt: now,
    updatedAt: now,
    createdBy: input.createdBy || "human",
  };
  const store = readStore();
  store.routines.push(routine);
  writeStore(store);
  return routine;
}

export function updateBotRoutine(
  routineId: string,
  patch: Partial<{
    name: string;
    enabled: boolean;
    schedule: unknown;
    timezone: string | null;
    preflight: unknown;
    wakeWhen: unknown;
    wakePrompt: string;
    mode: string | null;
    model: string | null;
  }>,
): BotRoutine {
  const store = readStore();
  const idx = store.routines.findIndex((r) => r.id === routineId);
  if (idx < 0) throw new HttpError(404, "routine not found");
  const cur = store.routines[idx]!;
  if (patch.name != null) {
    const name = String(patch.name).trim().slice(0, 80);
    if (!name) throw new HttpError(400, "name required");
    cur.name = name;
  }
  if (patch.enabled != null) cur.enabled = Boolean(patch.enabled);
  if (patch.schedule != null) {
    cur.schedule = normalizeSchedule(patch.schedule);
    cur.nextRunAt = computeNextRunAt(cur.schedule, Date.now());
  }
  if (patch.timezone !== undefined) {
    cur.timezone = patch.timezone ? String(patch.timezone).slice(0, 64) : undefined;
  }
  if (patch.preflight != null) {
    const bot = getBot(cur.botId);
    cur.preflight = normalizePreflight(patch.preflight, bot?.workspacePath);
  }
  if (patch.wakeWhen != null) cur.wakeWhen = normalizeWakeWhen(patch.wakeWhen);
  if (patch.wakePrompt != null) {
    const wp = String(patch.wakePrompt).trim();
    if (!wp) throw new HttpError(400, "wakePrompt required");
    cur.wakePrompt = wp.slice(0, 8000);
  }
  if (patch.mode !== undefined) {
    cur.mode = patch.mode ? normalizeBotChatMode(patch.mode) : undefined;
  }
  if (patch.model !== undefined) {
    cur.model = patch.model ? String(patch.model).trim().slice(0, 80) : undefined;
  }
  cur.updatedAt = Date.now();
  store.routines[idx] = cur;
  writeStore(store);
  return cur;
}

export function deleteBotRoutine(routineId: string): { ok: true } {
  const store = readStore();
  const before = store.routines.length;
  store.routines = store.routines.filter((r) => r.id !== routineId);
  if (store.routines.length === before) throw new HttpError(404, "routine not found");
  writeStore(store);
  return { ok: true };
}

type PreflightOutcome = {
  ok: boolean;
  detail: string;
  stdout: string;
  exitCode: number | null;
  status: number | null;
};

async function runPreflight(
  botId: string,
  preflight: BotRoutinePreflight,
): Promise<PreflightOutcome> {
  if (preflight.type === "none") {
    return { ok: true, detail: "none", stdout: "", exitCode: null, status: null };
  }
  if (preflight.type === "http") {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), preflight.timeoutMs || 10_000);
    try {
      const res = await fetch(preflight.url, {
        method: preflight.method || "GET",
        signal: ctrl.signal,
        redirect: "follow",
      });
      const body = (await res.text()).slice(0, 8000);
      const expect = preflight.expectStatus ?? 200;
      let ok = res.status === expect;
      if (ok && preflight.expectBodyIncludes) {
        ok = body.includes(preflight.expectBodyIncludes);
      }
      return {
        ok,
        detail: `http ${res.status}${ok ? "" : ` (want ${expect})`}`,
        stdout: body,
        exitCode: null,
        status: res.status,
      };
    } catch (e) {
      return {
        ok: false,
        detail: `http error: ${e instanceof Error ? e.message : String(e)}`,
        stdout: "",
        exitCode: null,
        status: null,
      };
    } finally {
      clearTimeout(t);
    }
  }

  const bot = getBot(botId);
  const workspacePath = bot?.workspacePath ? resolve(bot.workspacePath) : "";
  if (!workspacePath || !existsSync(workspacePath)) {
    return {
      ok: false,
      detail: "bot workspace missing — cannot run shell preflight",
      stdout: "",
      exitCode: null,
      status: null,
    };
  }
  const cwd = resolveRoutineShellCwd(workspacePath, preflight.cwd);
  const env = routineShellEnv({
    botId: bot?.id || botId,
    workspacePath,
  });
  const timeoutMs = preflight.timeoutMs || 15_000;
  const expectExit = preflight.expectExitCode ?? 0;

  return await new Promise((resolvePromise) => {
    const child = spawn("bash", ["-lc", preflight.command], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout?.on("data", (b) => {
      stdout += String(b);
      if (stdout.length > 8000) stdout = stdout.slice(0, 8000);
    });
    child.stderr?.on("data", (b) => {
      stderr += String(b);
      if (stderr.length > 4000) stderr = stderr.slice(0, 4000);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const exitCode = code == null ? 1 : code;
      let ok = exitCode === expectExit;
      const combined = `${stdout}${stderr}`;
      if (ok && preflight.expectStdoutIncludes) {
        ok = combined.includes(preflight.expectStdoutIncludes);
      }
      resolvePromise({
        ok,
        detail: `shell exit=${exitCode}${ok ? "" : ` (want ${expectExit})`}`,
        stdout: combined,
        exitCode,
        status: null,
      });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        detail: `shell spawn: ${e.message}`,
        stdout: "",
        exitCode: 127,
        status: null,
      });
    });
  });
}

export function shouldWake(
  wakeWhen: BotRoutineWakeWhen,
  preflight: PreflightOutcome,
): { wake: boolean; reason: string } {
  if (wakeWhen.mode === "always") {
    return { wake: true, reason: "always" };
  }
  if (wakeWhen.mode === "preflight_ok") {
    return {
      wake: preflight.ok,
      reason: preflight.ok ? "preflight_ok" : `skip: ${preflight.detail}`,
    };
  }
  if (wakeWhen.mode === "preflight_fail") {
    return {
      wake: !preflight.ok,
      reason: !preflight.ok ? "preflight_fail" : "skip: preflight ok",
    };
  }
  if (wakeWhen.mode === "stdout_includes") {
    const hit = preflight.stdout.includes(wakeWhen.text);
    return {
      wake: hit,
      reason: hit ? "stdout_includes" : `skip: missing ${JSON.stringify(wakeWhen.text)}`,
    };
  }
  if (wakeWhen.mode === "stdout_not_includes") {
    const hit = !preflight.stdout.includes(wakeWhen.text);
    return {
      wake: hit,
      reason: hit
        ? "stdout_not_includes"
        : `skip: found ${JSON.stringify(wakeWhen.text)}`,
    };
  }
  return { wake: false, reason: "unknown wakeWhen" };
}

export async function runBotRoutineNow(
  routineId: string,
  opts: { forceWake?: boolean; source?: string } = {},
): Promise<{
  ok: boolean;
  woke: boolean;
  reason: string;
  routine: BotRoutine;
  chat?: Awaited<ReturnType<typeof botChatSend>>;
}> {
  const store = readStore();
  const idx = store.routines.findIndex((r) => r.id === routineId);
  if (idx < 0) throw new HttpError(404, "routine not found");
  const routine = store.routines[idx]!;
  if (!getBot(routine.botId)) throw new HttpError(404, "bot not found");

  const preflight = await runPreflight(routine.botId, routine.preflight);
  let decision = shouldWake(routine.wakeWhen, preflight);
  if (opts.forceWake) {
    decision = { wake: true, reason: "forceWake" };
  }

  const lastResult: BotRoutineLastResult = {
    at: Date.now(),
    woke: decision.wake,
    reason: decision.reason,
    preflightOk: preflight.ok,
    preflightDetail: preflight.detail,
    exitCode: preflight.exitCode,
    status: preflight.status,
  };

  let chat: Awaited<ReturnType<typeof botChatSend>> | undefined;
  if (decision.wake) {
    const prompt =
      `[Bot routine: ${routine.name}]\n` +
      `Preflight: ${preflight.detail} (ok=${preflight.ok})\n` +
      `Wake reason: ${decision.reason}\n` +
      (preflight.stdout
        ? `Preflight output (truncated):\n\`\`\`\n${preflight.stdout.slice(0, 3000)}\n\`\`\`\n`
        : "") +
      `\n${routine.wakePrompt}`;
    chat = await botChatSend({
      botId: routine.botId,
      prompt,
      sourceLabel: opts.source || "routine",
      mode: routine.mode,
      model: routine.model,
    });
  }

  routine.lastRunAt = Date.now();
  routine.lastResult = lastResult;
  if (routine.schedule.kind === "at") {
    routine.enabled = false;
    routine.nextRunAt = null;
  } else if (routine.schedule.kind === "every") {
    routine.nextRunAt = computeNextRunAt(routine.schedule, Date.now());
  } else {
    routine.nextRunAt = computeNextRunAt(routine.schedule, Date.now());
  }
  routine.updatedAt = Date.now();
  store.routines[idx] = routine;
  writeStore(store);

  appendTrace(
    "info",
    `bot routine ${routine.id} bot=${routine.botId} woke=${decision.wake} ${decision.reason}`,
    "bot_routines",
  );

  return {
    ok: true,
    woke: decision.wake,
    reason: decision.reason,
    routine,
    chat,
  };
}

function dueForTick(routine: BotRoutine, now: number): boolean {
  if (!routine.enabled) return false;
  if (routine.schedule.kind === "every" || routine.schedule.kind === "at") {
    return (
      typeof routine.nextRunAt === "number" &&
      routine.nextRunAt > 0 &&
      now >= routine.nextRunAt
    );
  }
  // cron/daily/hourly/weekly: fire once in the matching minute; use nextRunAt gate
  if (typeof routine.nextRunAt === "number" && routine.nextRunAt > 0) {
    return now >= routine.nextRunAt;
  }
  const d = new Date(now);
  d.setSeconds(0, 0);
  return scheduleMatchesAt(routine.schedule, d);
}

export async function tickBotRoutines(
  now = Date.now(),
): Promise<{ checked: number; ran: number; woke: number }> {
  if (ticking) return { checked: 0, ran: 0, woke: 0 };
  ticking = true;
  let checked = 0;
  let ran = 0;
  let woke = 0;
  try {
    const store = readStore();
    for (const routine of store.routines) {
      checked++;
      if (!dueForTick(routine, now)) continue;
      // Advance nextRunAt before await so a slow preflight cannot double-fire.
      routine.nextRunAt = computeNextRunAt(routine.schedule, now);
      routine.updatedAt = now;
      writeStore(store);
      try {
        const result = await runBotRoutineNow(routine.id, { source: "cron" });
        ran++;
        if (result.woke) {
          woke++;
          try {
            pushNotification(
              `Bot routine woke ${getBot(routine.botId)?.name || routine.botId}`,
              `${routine.name}: ${result.reason}`,
              { level: "info", category: "bot_routine", meta: { routineId: routine.id } },
            );
          } catch {
            /* ignore */
          }
        }
      } catch (e) {
        appendTrace(
          "error",
          `bot routine tick failed id=${routine.id}: ${e instanceof Error ? e.message : String(e)}`,
          "bot_routines",
        );
      }
    }
  } finally {
    ticking = false;
  }
  return { checked, ran, woke };
}

export function startBotRoutineScheduler(): void {
  if (tickTimer) return;
  // Stagger first tick so boot stays light.
  setTimeout(() => {
    void tickBotRoutines();
  }, 5_000);
  tickTimer = setInterval(() => {
    void tickBotRoutines();
  }, TICK_MS);
  if (typeof tickTimer === "object" && "unref" in tickTimer) {
    tickTimer.unref();
  }
  appendTrace("info", "bot routine scheduler started", "bot_routines");
}

export function stopBotRoutineScheduler(): void {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

/** Test helper — wipe store. */
/** 1.26: a bot's workspace folder moved — rebase absolute preflight cwds under it. */
export function rebaseBotRoutinePaths(botId: string, oldRoot: string, newRoot: string): number {
  const store = readStore();
  let n = 0;
  for (const r of store.routines) {
    if (r.botId !== botId) continue;
    const cwd = (r.preflight as { cwd?: string } | undefined)?.cwd;
    if (typeof cwd === "string" && (cwd === oldRoot || cwd.startsWith(oldRoot + "/"))) {
      (r.preflight as { cwd?: string }).cwd = newRoot + cwd.slice(oldRoot.length);
      r.updatedAt = Date.now();
      n += 1;
    }
  }
  if (n) writeStore(store);
  return n;
}

export function _resetBotRoutinesForTests(): void {
  writeStore(emptyStore());
}
