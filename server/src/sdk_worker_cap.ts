/**
 * Stop a Cursor SDK worker that pins CPU or grows past a healthy RAM share.
 * Home Base itself stays up. Caps are a setting Dan can change.
 *
 * This is separate from the job stall watchdog (silence). A spinning worker
 * can look "alive" for hours while sitting near 100% CPU.
 */
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { appendTrace } from "./trace";

export const SDK_WORKER_CAP_FILE = "sdk_worker_cap.json";

export const DEFAULT_SDK_WORKER_RAM_MB = 2048;
export const DEFAULT_SDK_WORKER_CPU_PERCENT = 90;
export const DEFAULT_SDK_WORKER_CPU_HOLD_MS = 60 * 60_000;
export const DEFAULT_SDK_WORKER_LEFTOVER_HOLD_MS = 5 * 60_000;
export const DEFAULT_SDK_WORKER_SAMPLE_MS = 5_000;
export const MIN_SDK_WORKER_RAM_MB = 256;
export const MAX_SDK_WORKER_RAM_MB = 16_384;
export const MIN_SDK_WORKER_CPU_PERCENT = 50;
export const MAX_SDK_WORKER_CPU_PERCENT = 1600;
export const MIN_SDK_WORKER_CPU_HOLD_MS = 1_000;
export const MAX_SDK_WORKER_CPU_HOLD_MS = 24 * 60 * 60_000;

const PAGE_SIZE = 4096;
const CLK_TCK = 100;

export type SdkWorkerCapSettings = {
  enabled: boolean;
  ramMb: number;
  cpuPercent: number;
  cpuHoldMs: number;
  leftoverHoldMs: number;
};

export type SdkWorkerCapPublic = SdkWorkerCapSettings & {
  defaults: SdkWorkerCapSettings;
};

export type SdkWorkerKillInfo = {
  pid: number;
  reason: string;
  kind: "ram" | "cpu" | "leftover-cpu" | "leftover-ram";
  rssMb: number;
  cpuPercent: number;
  projectId?: string;
  chatId?: string;
  cwd?: string;
};

type WorkerBind = {
  pid: number;
  cwd?: string;
  projectId?: string;
  chatId?: string;
  registered: boolean;
};

type SampleState = {
  ticks: number;
  at: number;
  cpuOverSince: number | null;
  firstSeenAt: number;
};

type CapKillHandler = (info: SdkWorkerKillInfo) => void | Promise<void>;

const binds = new Map<number, WorkerBind>();
const samples = new Map<number, SampleState>();
let killHandler: CapKillHandler | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;
let watchRootPid = 0;

function capPath(): string {
  return join(RUNTIME_DIR, SDK_WORKER_CAP_FILE);
}

export function defaultSdkWorkerCapSettings(): SdkWorkerCapSettings {
  return {
    enabled: true,
    ramMb: defaultRamMb(),
    cpuPercent: DEFAULT_SDK_WORKER_CPU_PERCENT,
    cpuHoldMs: DEFAULT_SDK_WORKER_CPU_HOLD_MS,
    leftoverHoldMs: DEFAULT_SDK_WORKER_LEFTOVER_HOLD_MS,
  };
}

function defaultRamMb(): number {
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const m = text.match(/^MemTotal:\s+(\d+)/m);
    const kb = m ? Number(m[1]) : 0;
    if (kb > 0) {
      const share = Math.floor((kb / 1024) * 0.2);
      return clampRamMb(Math.min(DEFAULT_SDK_WORKER_RAM_MB, Math.max(MIN_SDK_WORKER_RAM_MB, share)));
    }
  } catch {
    /* use the fixed default */
  }
  return DEFAULT_SDK_WORKER_RAM_MB;
}

function clampRamMb(n: number): number {
  return Math.max(MIN_SDK_WORKER_RAM_MB, Math.min(MAX_SDK_WORKER_RAM_MB, Math.floor(n)));
}

function clampCpuPercent(n: number): number {
  return Math.max(MIN_SDK_WORKER_CPU_PERCENT, Math.min(MAX_SDK_WORKER_CPU_PERCENT, Math.floor(n)));
}

function clampHoldMs(n: number): number {
  return Math.max(MIN_SDK_WORKER_CPU_HOLD_MS, Math.min(MAX_SDK_WORKER_CPU_HOLD_MS, Math.floor(n)));
}

function asBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (v === 0 || v === "0" || v === "false") return false;
  if (v === 1 || v === "1" || v === "true") return true;
  return fallback;
}

function asInt(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.floor(n);
}

function readSavedSettings(): Partial<SdkWorkerCapSettings> {
  try {
    const raw = JSON.parse(readFileSync(capPath(), "utf8")) as Record<string, unknown>;
    const out: Partial<SdkWorkerCapSettings> = {};
    if ("enabled" in raw) out.enabled = asBool(raw.enabled, true);
    const ram = asInt(raw.ramMb);
    if (ram != null) out.ramMb = ram;
    const cpu = asInt(raw.cpuPercent);
    if (cpu != null) out.cpuPercent = cpu;
    const hold = asInt(raw.cpuHoldMs);
    if (hold != null) out.cpuHoldMs = hold;
    const leftover = asInt(raw.leftoverHoldMs);
    if (leftover != null) out.leftoverHoldMs = leftover;
    return out;
  } catch {
    return {};
  }
}

function envOverride(): Partial<SdkWorkerCapSettings> {
  const out: Partial<SdkWorkerCapSettings> = {};
  const cap = (process.env.HOMEBASE_SDK_WORKER_CAP || "").trim();
  if (cap === "0" || cap.toLowerCase() === "off" || cap.toLowerCase() === "false") {
    out.enabled = false;
  }
  const ram = asInt(process.env.HOMEBASE_SDK_WORKER_RAM_MB);
  if (ram != null && ram >= 0) out.ramMb = ram;
  const cpu = asInt(process.env.HOMEBASE_SDK_WORKER_CPU_PERCENT);
  if (cpu != null && cpu >= 0) out.cpuPercent = cpu;
  const hold = asInt(process.env.HOMEBASE_SDK_WORKER_CPU_HOLD_MS);
  if (hold != null && hold >= 0) out.cpuHoldMs = hold;
  const leftover = asInt(process.env.HOMEBASE_SDK_WORKER_LEFTOVER_HOLD_MS);
  if (leftover != null && leftover >= 0) out.leftoverHoldMs = leftover;
  return out;
}

export function loadSdkWorkerCapSettings(): SdkWorkerCapSettings {
  const base = defaultSdkWorkerCapSettings();
  const saved = readSavedSettings();
  const env = envOverride();
  const merged: SdkWorkerCapSettings = {
    enabled: env.enabled ?? saved.enabled ?? base.enabled,
    ramMb: env.ramMb ?? saved.ramMb ?? base.ramMb,
    cpuPercent: env.cpuPercent ?? saved.cpuPercent ?? base.cpuPercent,
    cpuHoldMs: env.cpuHoldMs ?? saved.cpuHoldMs ?? base.cpuHoldMs,
    leftoverHoldMs: env.leftoverHoldMs ?? saved.leftoverHoldMs ?? base.leftoverHoldMs,
  };
  if (merged.ramMb > 0) merged.ramMb = clampRamMb(merged.ramMb);
  if (merged.cpuPercent > 0) merged.cpuPercent = clampCpuPercent(merged.cpuPercent);
  if (merged.cpuHoldMs > 0) merged.cpuHoldMs = clampHoldMs(merged.cpuHoldMs);
  if (merged.leftoverHoldMs > 0) merged.leftoverHoldMs = clampHoldMs(merged.leftoverHoldMs);
  return merged;
}

export function publicSdkWorkerCapSettings(): SdkWorkerCapPublic {
  return { ...loadSdkWorkerCapSettings(), defaults: defaultSdkWorkerCapSettings() };
}

export function saveSdkWorkerCapSettings(
  patch: Partial<SdkWorkerCapSettings>,
): SdkWorkerCapSettings {
  const current = { ...defaultSdkWorkerCapSettings(), ...readSavedSettings() };
  const next: SdkWorkerCapSettings = {
    enabled: patch.enabled ?? current.enabled,
    ramMb: patch.ramMb != null ? clampRamMb(patch.ramMb) : clampRamMb(current.ramMb),
    cpuPercent:
      patch.cpuPercent != null ? clampCpuPercent(patch.cpuPercent) : clampCpuPercent(current.cpuPercent),
    cpuHoldMs: patch.cpuHoldMs != null ? clampHoldMs(patch.cpuHoldMs) : clampHoldMs(current.cpuHoldMs),
    leftoverHoldMs:
      patch.leftoverHoldMs != null
        ? clampHoldMs(patch.leftoverHoldMs)
        : clampHoldMs(current.leftoverHoldMs),
  };
  ensureRuntimeDirs();
  const path = capPath();
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
  return loadSdkWorkerCapSettings();
}

export function formatSdkWorkerCapReason(opts: {
  kind: SdkWorkerKillInfo["kind"];
  rssMb: number;
  cpuPercent: number;
  holdMs: number;
  limitCpu: number;
  limitRam: number;
}): string {
  if (opts.kind === "ram" || opts.kind === "leftover-ram") {
    return (
      `Stopped: this Cursor worker used ${Math.round(opts.rssMb)} MB of memory, ` +
      `over the ${opts.limitRam} MB cap. Home Base is still running. ` +
      `Change the cap in Settings → Job resource cap.`
    );
  }
  const mins = Math.max(1, Math.round(opts.holdMs / 60_000));
  const hold =
    opts.holdMs < 60_000
      ? `${Math.max(1, Math.round(opts.holdMs / 1000))} seconds`
      : `${mins} min`;
  const leftover = opts.kind === "leftover-cpu" ? " leftover" : "";
  return (
    `Stopped: this${leftover} Cursor worker stayed at ${Math.round(opts.cpuPercent)}% CPU ` +
    `for ${hold}, over the ${opts.limitCpu}% cap. Home Base is still running. ` +
    `Change the cap in Settings → Job resource cap.`
  );
}

export function registerSdkWorker(pid: number, meta: { cwd?: string } = {}): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  const prev = binds.get(pid);
  binds.set(pid, {
    pid,
    cwd: meta.cwd || prev?.cwd,
    projectId: prev?.projectId,
    chatId: prev?.chatId,
    registered: true,
  });
}

export function bindSdkWorkerToChat(
  pid: number,
  meta: { projectId: string; chatId: string; cwd?: string },
): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  const prev = binds.get(pid);
  binds.set(pid, {
    pid,
    cwd: meta.cwd || prev?.cwd,
    projectId: meta.projectId,
    chatId: meta.chatId,
    registered: true,
  });
}

export function unregisterSdkWorker(pid: number): void {
  const prev = binds.get(pid);
  if (!prev) return;
  binds.set(pid, { ...prev, registered: false });
}

export function lookupSdkWorkerBind(pid: number): WorkerBind | null {
  return binds.get(pid) || null;
}

export function setSdkWorkerCapKillHandler(handler: CapKillHandler | null): void {
  killHandler = handler;
}

export function isSdkWorkerCmdline(cmd: string): boolean {
  const text = String(cmd || "");
  return text.includes("--cursor-sdk-worker") || text.includes("cursor_sdk_worker.ts");
}

function readCmdline(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim();
  } catch {
    return "";
  }
}

function readPpid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const rest = stat.slice(close + 2).split(" ");
    const ppid = Number(rest[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

function readCpuTicks(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const rest = stat.slice(close + 2).split(" ");
    const utime = Number(rest[11]);
    const stime = Number(rest[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    return utime + stime;
  } catch {
    return null;
  }
}

function readRssKb(pid: number): number {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^VmRSS:\s+(\d+)/m);
    if (m) return Number(m[1]) || 0;
  } catch {
    /* fall through */
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return 0;
    const rest = stat.slice(close + 2).split(" ");
    const pages = Number(rest[21]);
    return Number.isFinite(pages) ? Math.round((pages * PAGE_SIZE) / 1024) : 0;
  } catch {
    return 0;
  }
}

function listProcPids(): number[] {
  try {
    return readdirSync("/proc")
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 1);
  } catch {
    return [];
  }
}

function childrenMap(): Map<number, number[]> {
  const map = new Map<number, number[]>();
  for (const pid of listProcPids()) {
    const ppid = readPpid(pid);
    if (ppid == null) continue;
    const list = map.get(ppid);
    if (list) list.push(pid);
    else map.set(ppid, [pid]);
  }
  return map;
}

function descendantsOf(root: number, kids: Map<number, number[]>): number[] {
  const out: number[] = [];
  const stack = [...(kids.get(root) || [])];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid) || pid === root) continue;
    seen.add(pid);
    out.push(pid);
    const next = kids.get(pid);
    if (next) stack.push(...next);
  }
  return out;
}

export function listSdkWorkerPids(rootPid: number): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return [];
  const kids = childrenMap();
  return descendantsOf(rootPid, kids).filter((pid) => isSdkWorkerCmdline(readCmdline(pid)));
}

function treePids(root: number, kids: Map<number, number[]>): number[] {
  return [root, ...descendantsOf(root, kids)];
}

function treeRssMb(pids: number[]): number {
  let kb = 0;
  for (const pid of pids) kb += readRssKb(pid);
  return kb / 1024;
}

function treeCpuTicks(pids: number[]): number {
  let ticks = 0;
  for (const pid of pids) {
    const n = readCpuTicks(pid);
    if (n != null) ticks += n;
  }
  return ticks;
}

function pidAlive(pid: number): boolean {
  return existsSync(`/proc/${pid}`);
}

function killPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

export async function stopSdkWorkerTree(pid: number, rootPid = process.pid): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (pid === rootPid || pid === process.pid) return;
  if (!isSdkWorkerCmdline(readCmdline(pid)) && pidAlive(pid)) return;
  const kids = childrenMap();
  const tree = treePids(pid, kids).filter((p) => p !== rootPid && p !== process.pid && p > 1);
  for (const p of tree) killPid(p, "SIGTERM");
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && tree.some(pidAlive)) {
    await Bun.sleep(50);
  }
  for (const p of tree) {
    if (pidAlive(p)) killPid(p, "SIGKILL");
  }
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline && tree.some(pidAlive)) {
    await Bun.sleep(50);
  }
}

function isRegisteredLive(pid: number): boolean {
  return binds.get(pid)?.registered === true;
}

export type CheckSdkWorkerCapsOpts = {
  now?: number;
  rootPid?: number;
  settings?: SdkWorkerCapSettings;
  kill?: boolean;
};

export async function checkSdkWorkerCapsOnce(
  opts: CheckSdkWorkerCapsOpts = {},
): Promise<SdkWorkerKillInfo[]> {
  const settings = opts.settings || loadSdkWorkerCapSettings();
  if (!settings.enabled) return [];
  if (settings.ramMb <= 0 && settings.cpuPercent <= 0) return [];
  const now = opts.now ?? Date.now();
  const rootPid = opts.rootPid ?? (watchRootPid || process.pid);
  const kids = childrenMap();
  const workers = descendantsOf(rootPid, kids).filter((pid) =>
    isSdkWorkerCmdline(readCmdline(pid)),
  );
  const live = new Set(workers);
  for (const pid of [...samples.keys()]) {
    if (!live.has(pid)) samples.delete(pid);
  }
  for (const pid of [...binds.keys()]) {
    if (!live.has(pid) && !pidAlive(pid)) binds.delete(pid);
  }

  const killed: SdkWorkerKillInfo[] = [];
  for (const pid of workers) {
    if (pid === rootPid || pid === process.pid) continue;
    const tree = treePids(pid, kids);
    const rssMb = treeRssMb(tree);
    const ticks = treeCpuTicks(tree);
    let state = samples.get(pid);
    const registered = isRegisteredLive(pid);
    const ramOver = settings.ramMb > 0 && rssMb > settings.ramMb;
    if (!state) {
      state = { ticks, at: now, cpuOverSince: null, firstSeenAt: now };
      samples.set(pid, state);
      if (!ramOver) continue;
    }
    const elapsedMs = Math.max(1, now - state.at);
    const deltaTicks = Math.max(0, ticks - state.ticks);
    const cpuPercent =
      state.at === now ? 0 : (100 * deltaTicks) / CLK_TCK / (elapsedMs / 1000);
    state.ticks = ticks;
    state.at = now;

    const cpuOver = settings.cpuPercent > 0 && cpuPercent >= settings.cpuPercent;
    if (cpuOver) {
      if (state.cpuOverSince == null) state.cpuOverSince = now;
    } else {
      state.cpuOverSince = null;
    }
    const holdMs = registered ? settings.cpuHoldMs : settings.leftoverHoldMs;
    const cpuHeld =
      cpuOver &&
      holdMs > 0 &&
      state.cpuOverSince != null &&
      now - state.cpuOverSince >= holdMs &&
      (registered || now - state.firstSeenAt >= holdMs);

    let kind: SdkWorkerKillInfo["kind"] | null = null;
    if (ramOver) kind = registered ? "ram" : "leftover-ram";
    else if (cpuHeld) kind = registered ? "cpu" : "leftover-cpu";
    if (!kind) continue;

    const bind = binds.get(pid);
    const reason = formatSdkWorkerCapReason({
      kind,
      rssMb,
      cpuPercent,
      holdMs: kind === "cpu" || kind === "leftover-cpu" ? holdMs : 0,
      limitCpu: settings.cpuPercent,
      limitRam: settings.ramMb,
    });
    const info: SdkWorkerKillInfo = {
      pid,
      reason,
      kind,
      rssMb,
      cpuPercent,
      projectId: bind?.projectId,
      chatId: bind?.chatId,
      cwd: bind?.cwd,
    };
    killed.push(info);
    appendTrace(
      "warn",
      `sdk-worker cap pid=${pid} ${kind} rss=${rssMb.toFixed(0)}MB cpu=${cpuPercent.toFixed(0)}% — stopping worker`,
      "cursor",
    );
    if (opts.kill !== false) {
      try {
        await killHandler?.(info);
      } catch (e) {
        appendTrace(
          "warn",
          `sdk-worker cap handler failed: ${e instanceof Error ? e.message : String(e)}`,
          "cursor",
        );
      }
      await stopSdkWorkerTree(pid, rootPid);
      samples.delete(pid);
      unregisterSdkWorker(pid);
    }
  }
  return killed;
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await checkSdkWorkerCapsOnce({ rootPid: watchRootPid || process.pid });
  } catch (e) {
    appendTrace(
      "warn",
      `sdk-worker cap tick failed: ${e instanceof Error ? e.message : String(e)}`,
      "cursor",
    );
  } finally {
    ticking = false;
  }
}

export function startSdkWorkerCapWatchdog(opts: { rootPid?: number; sampleMs?: number } = {}): void {
  stopSdkWorkerCapWatchdog();
  watchRootPid = opts.rootPid ?? process.pid;
  const sampleMs = Math.max(200, opts.sampleMs ?? DEFAULT_SDK_WORKER_SAMPLE_MS);
  timer = setInterval(() => {
    void tick();
  }, sampleMs);
  if (timer && typeof timer === "object" && "unref" in timer) timer.unref();
  void tick();
}

export function stopSdkWorkerCapWatchdog(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  ticking = false;
}

export function _resetSdkWorkerCapForTests(): void {
  stopSdkWorkerCapWatchdog();
  binds.clear();
  samples.clear();
  killHandler = null;
  watchRootPid = 0;
}
