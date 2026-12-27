/**
 * Stop a Cursor SDK worker that pins CPU or grows past a healthy RAM share.
 * Home Base itself stays up. Caps are a setting Dan can change.
 *
 * Memory is proportional (PSS), not a sum of VmRSS. Shared pages are counted
 * once. The Cursor worker, the tools it starts, and Home Base's shared Live
 * Chrome each have their own budget. Crossing a RAM budget drops older
 * screenshot data and stops extra child processes. The worker is killed for
 * RAM only when the machine itself is short on memory.
 *
 * This is separate from the job stall watchdog (silence). A spinning worker
 * can look "alive" for hours while sitting near 100% CPU.
 */
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { appendTrace } from "./trace";

export const SDK_WORKER_CAP_FILE = "sdk_worker_cap.json";

export const DEFAULT_SDK_WORKER_RAM_MB = 2048;
export const DEFAULT_SDK_WORKER_TOOLS_RAM_MB = 2048;
export const DEFAULT_SDK_WORKER_CHROME_RAM_MB = 2048;
export const DEFAULT_SDK_WORKER_HOST_RESERVE_MB = 512;
export const DEFAULT_SDK_WORKER_CPU_PERCENT = 90;
export const DEFAULT_SDK_WORKER_CPU_HOLD_MS = 60 * 60_000;
export const DEFAULT_SDK_WORKER_LEFTOVER_HOLD_MS = 5 * 60_000;
export const DEFAULT_SDK_WORKER_SAMPLE_MS = 5_000;
export const MIN_SDK_WORKER_RAM_MB = 256;
export const MAX_SDK_WORKER_RAM_MB = 16_384;
export const MIN_SDK_WORKER_HOST_RESERVE_MB = 128;
export const MAX_SDK_WORKER_HOST_RESERVE_MB = 16_384;
export const MIN_SDK_WORKER_CPU_PERCENT = 50;
export const MAX_SDK_WORKER_CPU_PERCENT = 1600;
export const MIN_SDK_WORKER_CPU_HOLD_MS = 1_000;
export const MAX_SDK_WORKER_CPU_HOLD_MS = 24 * 60 * 60_000;

const PAGE_SIZE = 4096;
const CLK_TCK = 100;

export type SdkWorkerCapSettings = {
  enabled: boolean;
  ramMb: number;
  toolsRamMb: number;
  chromeRamMb: number;
  hostReserveMb: number;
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
  kind: "ram" | "cpu" | "leftover-cpu" | "leftover-ram" | "host";
  rssMb: number;
  cpuPercent: number;
  projectId?: string;
  chatId?: string;
  cwd?: string;
};

export type JobMemorySample = {
  workerPssMb: number;
  toolsPssMb: number;
  chromePssMb: number;
  accountedMb: number;
  summedRssMb: number;
  workerPids: number[];
  toolPids: number[];
  chromePids: number[];
};

export type HostMemorySample = {
  totalMb: number;
  availableMb: number;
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
  relievedWorker: boolean;
  relievedTools: boolean;
  relievedChrome: boolean;
  relievedHost: boolean;
};

type CapKillHandler = (info: SdkWorkerKillInfo) => void | Promise<void>;
type CapReliefHandler = () => void | Promise<void>;

const binds = new Map<number, WorkerBind>();
const samples = new Map<number, SampleState>();
let killHandler: CapKillHandler | null = null;
let reliefHandler: CapReliefHandler | null = null;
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
    toolsRamMb: DEFAULT_SDK_WORKER_TOOLS_RAM_MB,
    chromeRamMb: DEFAULT_SDK_WORKER_CHROME_RAM_MB,
    hostReserveMb: DEFAULT_SDK_WORKER_HOST_RESERVE_MB,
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

function clampHostReserveMb(n: number): number {
  return Math.max(
    MIN_SDK_WORKER_HOST_RESERVE_MB,
    Math.min(MAX_SDK_WORKER_HOST_RESERVE_MB, Math.floor(n)),
  );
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
    const tools = asInt(raw.toolsRamMb);
    if (tools != null) out.toolsRamMb = tools;
    const chrome = asInt(raw.chromeRamMb);
    if (chrome != null) out.chromeRamMb = chrome;
    const host = asInt(raw.hostReserveMb);
    if (host != null) out.hostReserveMb = host;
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
  const tools = asInt(process.env.HOMEBASE_SDK_WORKER_TOOLS_RAM_MB);
  if (tools != null && tools >= 0) out.toolsRamMb = tools;
  const chrome = asInt(process.env.HOMEBASE_SDK_WORKER_CHROME_RAM_MB);
  if (chrome != null && chrome >= 0) out.chromeRamMb = chrome;
  const host = asInt(process.env.HOMEBASE_SDK_WORKER_HOST_RESERVE_MB);
  if (host != null && host >= 0) out.hostReserveMb = host;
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
    toolsRamMb: env.toolsRamMb ?? saved.toolsRamMb ?? base.toolsRamMb,
    chromeRamMb: env.chromeRamMb ?? saved.chromeRamMb ?? base.chromeRamMb,
    hostReserveMb: env.hostReserveMb ?? saved.hostReserveMb ?? base.hostReserveMb,
    cpuPercent: env.cpuPercent ?? saved.cpuPercent ?? base.cpuPercent,
    cpuHoldMs: env.cpuHoldMs ?? saved.cpuHoldMs ?? base.cpuHoldMs,
    leftoverHoldMs: env.leftoverHoldMs ?? saved.leftoverHoldMs ?? base.leftoverHoldMs,
  };
  if (merged.ramMb > 0) merged.ramMb = clampRamMb(merged.ramMb);
  if (merged.toolsRamMb > 0) merged.toolsRamMb = clampRamMb(merged.toolsRamMb);
  if (merged.chromeRamMb > 0) merged.chromeRamMb = clampRamMb(merged.chromeRamMb);
  if (merged.hostReserveMb > 0) merged.hostReserveMb = clampHostReserveMb(merged.hostReserveMb);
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
    toolsRamMb:
      patch.toolsRamMb != null ? clampRamMb(patch.toolsRamMb) : clampRamMb(current.toolsRamMb),
    chromeRamMb:
      patch.chromeRamMb != null ? clampRamMb(patch.chromeRamMb) : clampRamMb(current.chromeRamMb),
    hostReserveMb:
      patch.hostReserveMb != null
        ? clampHostReserveMb(patch.hostReserveMb)
        : clampHostReserveMb(current.hostReserveMb),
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
  if (opts.kind === "host") {
    return (
      `Stopped: this laptop was short on memory (${Math.round(opts.rssMb)} MB still in use by the job). ` +
      `Home Base is still running. Change the cap in Settings → Job resource cap.`
    );
  }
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

export function setSdkWorkerCapReliefHandler(handler: CapReliefHandler | null): void {
  reliefHandler = handler;
}

export function isSdkWorkerCmdline(cmd: string): boolean {
  const text = String(cmd || "");
  return text.includes("--cursor-sdk-worker") || text.includes("cursor_sdk_worker.ts");
}

function chromeBinaryName(cmd: string): string {
  const first = String(cmd || "")
    .trim()
    .split(/\s+/)[0] || "";
  const base = first.split("/").pop() || first;
  return base.toLowerCase();
}

export function isLiveChromeCmdline(cmd: string): boolean {
  if (isSdkWorkerCmdline(cmd)) return false;
  const text = String(cmd || "").toLowerCase();
  const base = chromeBinaryName(cmd);
  const isChromeBin =
    base === "chrome" ||
    base === "chromium" ||
    base === "chromium-browser" ||
    base === "google-chrome" ||
    base === "google-chrome-stable" ||
    base.startsWith("chrome") ||
    base.startsWith("chromium");
  if (!isChromeBin) return false;
  return (
    text.includes("browser/profile") ||
    text.includes("browser/profiles") ||
    (text.includes("user-data-dir") && text.includes("homebase"))
  );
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

function readPssKbFromSmaps(pid: number): number | null {
  try {
    const text = readFileSync(`/proc/${pid}/smaps`, "utf8");
    let kb = 0;
    let found = false;
    for (const line of text.split("\n")) {
      const m = line.match(/^Pss:\s+(\d+)/);
      if (!m) continue;
      found = true;
      kb += Number(m[1]) || 0;
    }
    return found ? kb : null;
  } catch {
    return null;
  }
}

/** Proportional set size in kB. Shared pages are split across mappers. */
export function readPssKb(pid: number): number {
  try {
    const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    const m = rollup.match(/^Pss:\s+(\d+)/m);
    if (m) return Number(m[1]) || 0;
  } catch {
    /* fall through */
  }
  const fromSmaps = readPssKbFromSmaps(pid);
  if (fromSmaps != null) return fromSmaps;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const anon = status.match(/^RssAnon:\s+(\d+)/m);
    if (anon) return Number(anon[1]) || 0;
  } catch {
    /* fall through */
  }
  return readRssKb(pid);
}

export function readHostMemory(): HostMemorySample {
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const total = text.match(/^MemTotal:\s+(\d+)/m);
    const avail = text.match(/^MemAvailable:\s+(\d+)/m);
    return {
      totalMb: total ? Number(total[1]) / 1024 : 0,
      availableMb: avail ? Number(avail[1]) / 1024 : 0,
    };
  } catch {
    return { totalMb: 0, availableMb: 0 };
  }
}

export function hostIsShortOnMemory(
  host: HostMemorySample,
  reserveMb: number,
): boolean {
  if (!(reserveMb > 0)) return false;
  if (!(host.availableMb > 0) && !(host.totalMb > 0)) return false;
  return host.availableMb < reserveMb;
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

function sumPssMb(pids: number[]): number {
  let kb = 0;
  for (const pid of pids) kb += readPssKb(pid);
  return kb / 1024;
}

function sumRssMb(pids: number[]): number {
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

function listLiveChromePids(kids: Map<number, number[]>): number[] {
  const roots: number[] = [];
  for (const pid of listProcPids()) {
    if (isLiveChromeCmdline(readCmdline(pid))) roots.push(pid);
  }
  const rootSet = new Set(roots);
  const top = roots.filter((pid) => {
    const ppid = readPpid(pid);
    return ppid == null || !rootSet.has(ppid);
  });
  const out = new Set<number>();
  for (const pid of top) {
    for (const p of treePids(pid, kids)) out.add(p);
  }
  return [...out];
}

export function measureSdkWorkerMemory(
  workerPid: number,
  kids = childrenMap(),
): JobMemorySample {
  const chromePids = listLiveChromePids(kids);
  const chromeSet = new Set(chromePids);
  const workerPids = [workerPid];
  const toolPids = descendantsOf(workerPid, kids).filter((pid) => !chromeSet.has(pid));
  const workerPssMb = sumPssMb(workerPids);
  const toolsPssMb = sumPssMb(toolPids);
  const chromePssMb = sumPssMb(chromePids);
  const tree = treePids(workerPid, kids);
  return {
    workerPssMb,
    toolsPssMb,
    chromePssMb,
    accountedMb: workerPssMb + toolsPssMb,
    summedRssMb: sumRssMb(tree),
    workerPids,
    toolPids,
    chromePids,
  };
}

function pruneShotDir(dir: string, keep = 1): number {
  let dropped = 0;
  try {
    const files = readdirSync(dir)
      .filter((f) => f.startsWith("shot-") && f.endsWith(".jpg"))
      .sort()
      .reverse();
    for (const name of files.slice(keep)) {
      try {
        unlinkSync(join(dir, name));
        dropped += 1;
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return dropped;
}

function dropChatScreenshotData(): number {
  const dir = join(RUNTIME_DIR, "chats");
  let dropped = 0;
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return 0;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      const ws = JSON.parse(readFileSync(path, "utf8")) as {
        tabs?: Array<{ messages?: Array<{ images?: Array<{ data?: string }> }> }>;
      };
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
          if (!msg.images?.length) continue;
          if (keep.has(i)) continue;
          delete msg.images;
          changed = true;
          dropped += 1;
        }
      }
      if (changed) writeFileSync(path, `${JSON.stringify(ws)}\n`, "utf8");
    } catch {
      /* ignore */
    }
  }
  return dropped;
}

/** Drop older screenshot payloads so a job can continue without a hard stop. */
export function dropOlderScreenshotData(): { chats: number; shots: number } {
  ensureRuntimeDirs();
  const chats = dropChatScreenshotData();
  const shots =
    pruneShotDir(join(RUNTIME_DIR, "browser", "shots")) +
    pruneShotDir(join(RUNTIME_DIR, "vision"));
  return { chats, shots };
}

async function runRelief(): Promise<void> {
  dropOlderScreenshotData();
  try {
    await reliefHandler?.();
  } catch (e) {
    appendTrace(
      "warn",
      `sdk-worker cap relief failed: ${e instanceof Error ? e.message : String(e)}`,
      "cursor",
    );
  }
}

async function stopPids(pids: number[]): Promise<void> {
  const tree = pids.filter((p) => p > 1 && p !== process.pid);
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

export async function stopExtraChildProcesses(
  workerPid: number,
  rootPid = process.pid,
): Promise<number[]> {
  if (!Number.isInteger(workerPid) || workerPid <= 1) return [];
  const kids = childrenMap();
  const chrome = new Set(listLiveChromePids(kids));
  const extras = descendantsOf(workerPid, kids).filter(
    (p) => p !== workerPid && p !== rootPid && p !== process.pid && !chrome.has(p),
  );
  await stopPids(extras);
  return extras;
}

export async function stopSdkWorkerTree(pid: number, rootPid = process.pid): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (pid === rootPid || pid === process.pid) return;
  if (!isSdkWorkerCmdline(readCmdline(pid)) && pidAlive(pid)) return;
  const kids = childrenMap();
  const chrome = new Set(listLiveChromePids(kids));
  const tree = treePids(pid, kids).filter(
    (p) => p !== rootPid && p !== process.pid && p > 1 && !chrome.has(p),
  );
  await stopPids(tree);
}

function isRegisteredLive(pid: number): boolean {
  return binds.get(pid)?.registered === true;
}

function ramBudgetsOver(
  mem: JobMemorySample,
  settings: SdkWorkerCapSettings,
): { worker: boolean; tools: boolean; chrome: boolean } {
  return {
    worker: settings.ramMb > 0 && mem.workerPssMb > settings.ramMb,
    tools: settings.toolsRamMb > 0 && mem.toolsPssMb > settings.toolsRamMb,
    chrome: settings.chromeRamMb > 0 && mem.chromePssMb > settings.chromeRamMb,
  };
}

export type CheckSdkWorkerCapsOpts = {
  now?: number;
  rootPid?: number;
  settings?: SdkWorkerCapSettings;
  kill?: boolean;
  host?: HostMemorySample;
};

export async function checkSdkWorkerCapsOnce(
  opts: CheckSdkWorkerCapsOpts = {},
): Promise<SdkWorkerKillInfo[]> {
  const settings = opts.settings || loadSdkWorkerCapSettings();
  if (!settings.enabled) return [];
  if (
    settings.ramMb <= 0 &&
    settings.toolsRamMb <= 0 &&
    settings.chromeRamMb <= 0 &&
    settings.cpuPercent <= 0 &&
    settings.hostReserveMb <= 0
  ) {
    return [];
  }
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

  const host = opts.host ?? readHostMemory();
  const hostShort = hostIsShortOnMemory(host, settings.hostReserveMb);

  const killed: SdkWorkerKillInfo[] = [];
  for (const pid of workers) {
    if (pid === rootPid || pid === process.pid) continue;
    const mem = measureSdkWorkerMemory(pid, kids);
    const over = ramBudgetsOver(mem, settings);
    const jobRamOver = over.worker || over.tools;
    const ticks = treeCpuTicks(
      treePids(pid, kids).filter((p) => !mem.chromePids.includes(p)),
    );
    let state = samples.get(pid);
    const registered = isRegisteredLive(pid);
    if (!state) {
      state = {
        ticks,
        at: now,
        cpuOverSince: null,
        firstSeenAt: now,
        relievedWorker: false,
        relievedTools: false,
        relievedChrome: false,
        relievedHost: false,
      };
      samples.set(pid, state);
      if (!jobRamOver && !over.chrome && !hostShort) continue;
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

    const rssMb = mem.accountedMb;
    let kind: SdkWorkerKillInfo["kind"] | null = null;
    let ramLimit = settings.ramMb;

    if (!over.worker) state.relievedWorker = false;
    if (!over.tools) state.relievedTools = false;
    if (!over.chrome) state.relievedChrome = false;
    if (!hostShort) state.relievedHost = false;

    const needWorkerRelief = over.worker && !state.relievedWorker;
    const needToolsRelief = over.tools && !state.relievedTools;
    const needChromeRelief = over.chrome && !state.relievedChrome;
    const needHostRelief =
      hostShort && rssMb > 0 && hostShortNeedsRelief(host, settings) && !state.relievedHost;
    if (needWorkerRelief || needToolsRelief || needChromeRelief || needHostRelief) {
      await runRelief();
      // Tools are their own budget: stop extras when that budget is over.
      // A worker-only overage also drops extras as relief before any hard stop.
      // Chrome overage is handled by dropping screenshot data, not by charging
      // Chrome to the worker or stopping the worker's tools.
      if (needWorkerRelief || needToolsRelief) {
        await stopExtraChildProcesses(pid, rootPid);
      }
      if (needWorkerRelief) state.relievedWorker = true;
      if (needToolsRelief) state.relievedTools = true;
      if (needChromeRelief) state.relievedChrome = true;
      if (needHostRelief) state.relievedHost = true;
      appendTrace(
        "warn",
        `sdk-worker cap pid=${pid} ram relief worker=${mem.workerPssMb.toFixed(0)}MB/${settings.ramMb} tools=${mem.toolsPssMb.toFixed(0)}MB/${settings.toolsRamMb} chrome=${mem.chromePssMb.toFixed(0)}MB/${settings.chromeRamMb} hostAvail=${host.availableMb.toFixed(0)}MB`,
        "cursor",
      );
      if (!cpuHeld) continue;
    }

    const after = measureSdkWorkerMemory(pid, childrenMap());
    const afterOver = ramBudgetsOver(after, settings);
    const stillJobRamOver = afterOver.worker || afterOver.tools;
    const jobReliefDone =
      (!afterOver.worker || state.relievedWorker) && (!afterOver.tools || state.relievedTools);

    if (cpuHeld) kind = registered ? "cpu" : "leftover-cpu";
    else if (hostShort && stillJobRamOver && jobReliefDone) {
      kind = registered ? "ram" : "leftover-ram";
      ramLimit = afterOver.worker ? settings.ramMb : settings.toolsRamMb;
    }

    if (!kind) continue;
    // RAM hard-stop only when the laptop itself is short on memory.
    if (kind !== "cpu" && kind !== "leftover-cpu" && !hostShort) continue;

    const bind = binds.get(pid);
    const reason = formatSdkWorkerCapReason({
      kind,
      rssMb: after.accountedMb,
      cpuPercent,
      holdMs: kind === "cpu" || kind === "leftover-cpu" ? holdMs : 0,
      limitCpu: settings.cpuPercent,
      limitRam: ramLimit,
    });
    const info: SdkWorkerKillInfo = {
      pid,
      reason,
      kind,
      rssMb: after.accountedMb,
      cpuPercent,
      projectId: bind?.projectId,
      chatId: bind?.chatId,
      cwd: bind?.cwd,
    };
    killed.push(info);
    appendTrace(
      "warn",
      `sdk-worker cap pid=${pid} ${kind} pss=${after.accountedMb.toFixed(0)}MB cpu=${cpuPercent.toFixed(0)}% — stopping worker`,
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

function hostShortNeedsRelief(host: HostMemorySample, settings: SdkWorkerCapSettings): boolean {
  return hostIsShortOnMemory(host, settings.hostReserveMb);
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
  reliefHandler = null;
  watchRootPid = 0;
}
