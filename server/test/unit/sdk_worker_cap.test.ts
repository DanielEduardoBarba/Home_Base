/**
 * A runaway Cursor SDK worker is stopped. A quiet worker, a restart of the
 * watchdog, and this process itself are left alone. RAM is proportional (PSS),
 * with separate budgets for the worker, its tools, and shared Live Chrome.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../../src/config";
import * as sdkWorkerCap from "../../src/sdk_worker_cap";
import type {
  HostMemorySample,
  JobMemorySample,
  SdkWorkerCapSettings,
} from "../../src/sdk_worker_cap";

const {
  _resetSdkWorkerCapForTests,
  checkSdkWorkerCapsOnce,
  defaultSdkWorkerCapSettings,
  dropOlderScreenshotData,
  formatSdkWorkerCapReason,
  hostIsShortOnMemory,
  loadSdkWorkerCapSettings,
  measureSdkWorkerMemory,
  readHostMemory,
  registerSdkWorker,
  saveSdkWorkerCapSettings,
  startSdkWorkerCapWatchdog,
  stopSdkWorkerCapWatchdog,
} = sdkWorkerCap;

function rssMb(pid: number): number {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^VmRSS:\s+(\d+)/m);
    return m ? Number(m[1]) / 1024 : 0;
  } catch {
    return 0;
  }
}

function childPids(root: number): number[] {
  const kids = new Map<number, number[]>();
  for (const name of readdirSync("/proc")) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const ppid = Number(stat.slice(close + 2).split(" ")[1]);
      const list = kids.get(ppid);
      if (list) list.push(pid);
      else kids.set(ppid, [pid]);
    } catch {
      /* gone */
    }
  }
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

/** Old summed-RSS fallback so the same tests still exercise 4bb78218 behavior. */
function measureForTest(workerPid: number): JobMemorySample {
  if (typeof measureSdkWorkerMemory === "function") return measureSdkWorkerMemory(workerPid);
  const descendants = childPids(workerPid);
  const chromePids: number[] = [];
  const toolPids: number[] = [];
  for (const pid of descendants) {
    let cmd = "";
    try {
      cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      continue;
    }
    if (cmd.includes("hb-job-mem-bin-") || cmd.includes("hb-job-mem-fake-chrome")) chromePids.push(pid);
    else toolPids.push(pid);
  }
  const workerPssMb = rssMb(workerPid);
  const toolsPssMb = toolPids.reduce((n, pid) => n + rssMb(pid), 0);
  const chromePssMb = chromePids.reduce((n, pid) => n + rssMb(pid), 0);
  const tree = [workerPid, ...descendants];
  return {
    workerPssMb,
    toolsPssMb,
    chromePssMb,
    accountedMb: workerPssMb + toolsPssMb + chromePssMb,
    summedRssMb: tree.reduce((n, pid) => n + rssMb(pid), 0),
    workerPids: [workerPid],
    toolPids,
    chromePids,
  };
}

const spawned: Subprocess[] = [];
const shmFiles: string[] = [];
const HOST_OK: HostMemorySample = { totalMb: 16_384, availableMb: 8_192 };
const HOST_SHORT: HostMemorySample = { totalMb: 16_384, availableMb: 64 };

function alive(pid: number | undefined): boolean {
  return Boolean(pid && existsSync(`/proc/${pid}`));
}

function spawnWorker(script: string): Subprocess {
  const proc = spawn(["bun", "-e", script, "--", "--cursor-sdk-worker"], {
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  spawned.push(proc);
  return proc;
}

function spawnPlain(script: string): Subprocess {
  const proc = spawn(["bun", "-e", script], {
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  spawned.push(proc);
  return proc;
}

async function waitAlive(pid: number, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (alive(pid)) return;
    await Bun.sleep(20);
  }
  throw new Error(`pid ${pid} did not start`);
}

async function waitDead(pid: number, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    await Bun.sleep(30);
  }
  throw new Error(`pid ${pid} still alive`);
}

function testSettings(over: Partial<SdkWorkerCapSettings> = {}): SdkWorkerCapSettings {
  return {
    enabled: true,
    ramMb: 2048,
    toolsRamMb: 2048,
    chromeRamMb: 2048,
    hostReserveMb: 512,
    cpuPercent: 80,
    cpuHoldMs: 60_000,
    leftoverHoldMs: 400,
    ...over,
  };
}

function writeSharedMapFile(bytes: number): string {
  const path = join("/dev/shm", `hb-job-mem-${process.pid}-${Date.now()}-${Math.random()}`);
  const buf = Buffer.alloc(bytes, 1);
  writeFileSync(path, buf);
  shmFiles.push(path);
  return path;
}

const MAP_PY = `
import mmap, os, sys, time
path = sys.argv[1]
size = os.path.getsize(path)
f = open(path, "r+b")
mm = mmap.mmap(f.fileno(), size, access=mmap.ACCESS_WRITE)
for i in range(0, size, 4096):
    mm[i] = 1
print("ready", flush=True)
time.sleep(60)
`;

const HOG_PY = `
chunks = []
for i in range(12):
    buf = bytearray(4 * 1024 * 1024)
    for j in range(0, len(buf), 4096):
        buf[j] = 1
    chunks.append(buf)
print("ready", flush=True)
import time
time.sleep(60)
`;

const WORKER_HOG =
  "globalThis.chunks=[]; for(let i=0;i<20;i++){ const u=new Uint8Array(8*1024*1024); for(let j=0;j<u.length;j+=4096) u[j]=1; globalThis.chunks.push(u);} await Bun.sleep(30_000)";

function fakeChromeBin(): string {
  const dir = join("/tmp", `hb-job-mem-bin-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "chromium");
  if (!existsSync(bin)) {
    copyFileSync(realpathSync("/usr/bin/python3"), bin);
    chmodSync(bin, 0o755);
  }
  return bin;
}

function killJobMemHelpers(): void {
  try {
    for (const name of readdirSync("/proc")) {
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
        if (cmd.includes(`hb-job-mem-bin-${process.pid}`) || cmd.includes("hb-job-mem-fake-chrome")) {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        /* gone */
      }
    }
  } catch {
    /* ignore */
  }
}

const FAKE_CHROME_PROFILE = "/tmp/hb-job-mem-fake-chrome/browser/profile";

function plantScreenshotData(tag: string): { chatPath: string; oldShot: string; newShot: string } {
  ensureRuntimeDirs();
  mkdirSync(join(RUNTIME_DIR, "chats"), { recursive: true });
  const shotsDir = join(RUNTIME_DIR, "browser", "shots");
  mkdirSync(shotsDir, { recursive: true });
  for (const name of readdirSync(shotsDir)) {
    if (name.startsWith("shot-") && name.endsWith(".jpg")) {
      try {
        unlinkSync(join(shotsDir, name));
      } catch {
        /* ignore */
      }
    }
  }
  const chatPath = join(RUNTIME_DIR, "chats", `relief-${tag}.json`);
  const stamp = Date.now();
  const oldShot = join(shotsDir, `shot-${stamp}-1.jpg`);
  const newShot = join(shotsDir, `shot-${stamp}-2.jpg`);
  writeFileSync(
    chatPath,
    JSON.stringify({
      tabs: [
        {
          messages: [
            { id: "1", role: "assistant", images: [{ data: `old-shot-${tag}-aaa` }] },
            { id: "2", role: "assistant", images: [{ data: `old-shot-${tag}-bbb` }] },
            { id: "3", role: "assistant", images: [{ data: `keep-shot-${tag}-ccc` }] },
          ],
        },
      ],
    }),
  );
  writeFileSync(oldShot, "old");
  writeFileSync(newShot, "new");
  return { chatPath, oldShot, newShot };
}

function expectOlderScreenshotsDropped(planted: {
  chatPath: string;
  oldShot: string;
  newShot: string;
}): void {
  const chat = JSON.parse(readFileSync(planted.chatPath, "utf8")) as {
    tabs: Array<{ messages: Array<{ images?: unknown }> }>;
  };
  const withImages = chat.tabs[0]!.messages.filter((m) => m.images);
  expect(withImages.length).toBe(1);
  expect(existsSync(planted.oldShot)).toBe(false);
  expect(existsSync(planted.newShot)).toBe(true);
}

function fakeChromePid(mem: JobMemorySample): number | null {
  for (const pid of mem.chromePids) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (cmd.includes("hb-job-mem-fake-chrome") || cmd.includes("hb-job-mem-bin-")) return pid;
    } catch {
      /* gone */
    }
  }
  return null;
}

async function waitForMemory(
  workerPid: number,
  ready: (mem: JobMemorySample) => boolean,
  ms = 5000,
): Promise<JobMemorySample> {
  const deadline = Date.now() + ms;
  let mem = measureForTest(workerPid);
  while (Date.now() < deadline) {
    mem = measureForTest(workerPid);
    if (ready(mem)) return mem;
    await Bun.sleep(80);
  }
  return mem;
}

afterEach(() => {
  _resetSdkWorkerCapForTests();
  for (const proc of spawned.splice(0)) {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
  killJobMemHelpers();
  for (const path of shmFiles.splice(0)) {
    try {
      unlinkSync(path);
    } catch {
      /* ignore */
    }
  }
});

describe("sdk worker resource cap", () => {
  test("default cap is a setting, not an unbounded systemd limit", () => {
    const d = defaultSdkWorkerCapSettings();
    expect(d.enabled).toBe(true);
    expect(d.ramMb).toBeGreaterThanOrEqual(256);
    expect(d.ramMb).toBeLessThanOrEqual(2048);
    expect(d.toolsRamMb).toBe(2048);
    expect(d.chromeRamMb).toBe(2048);
    expect(d.hostReserveMb).toBe(512);
    expect(d.cpuPercent).toBe(90);
    expect(d.cpuHoldMs).toBe(60 * 60_000);
    expect(d.leftoverHoldMs).toBe(5 * 60_000);
    const reason = formatSdkWorkerCapReason({
      kind: "cpu",
      rssMb: 220,
      cpuPercent: 99,
      holdMs: 60 * 60_000,
      limitCpu: 90,
      limitRam: 2048,
    });
    expect(reason).toContain("Stopped:");
    expect(reason).toContain("Home Base is still running");
    expect(reason).toContain("Settings → Job resource cap");
  });

  test("Dan can change the cap and it reloads from disk", () => {
    const saved = saveSdkWorkerCapSettings({
      enabled: true,
      ramMb: 1536,
      toolsRamMb: 1024,
      chromeRamMb: 1280,
      hostReserveMb: 640,
      cpuPercent: 85,
      cpuHoldMs: 45 * 60_000,
      leftoverHoldMs: 4 * 60_000,
    });
    expect(saved.ramMb).toBe(1536);
    expect(saved.toolsRamMb).toBe(1024);
    expect(saved.chromeRamMb).toBe(1280);
    expect(saved.hostReserveMb).toBe(640);
    expect(saved.cpuPercent).toBe(85);
    const loaded = loadSdkWorkerCapSettings();
    expect(loaded.ramMb).toBe(1536);
    expect(loaded.cpuHoldMs).toBe(45 * 60_000);
    saveSdkWorkerCapSettings(defaultSdkWorkerCapSettings());
  });

  test("a quiet worker and a normal restart path are not killed", async () => {
    const quiet = spawnWorker("await Bun.sleep(30_000)");
    await waitAlive(quiet.pid!);
    registerSdkWorker(quiet.pid!, { cwd: "/tmp" });
    const settings = testSettings({ cpuHoldMs: 800, leftoverHoldMs: 800 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(250);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    expect(alive(quiet.pid)).toBe(true);

    startSdkWorkerCapWatchdog({ rootPid: process.pid, sampleMs: 200 });
    await Bun.sleep(450);
    stopSdkWorkerCapWatchdog();
    startSdkWorkerCapWatchdog({ rootPid: process.pid, sampleMs: 200 });
    await Bun.sleep(450);
    stopSdkWorkerCapWatchdog();
    expect(alive(quiet.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  });

  test("a leftover worker that pins CPU is stopped", async () => {
    const spin = spawnWorker("for(;;){}");
    await waitAlive(spin.pid!);
    const settings = testSettings({ leftoverHoldMs: 350, cpuHoldMs: 30_000, cpuPercent: 50 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(200);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(400);
    const killed = await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    expect(killed.some((k) => k.pid === spin.pid)).toBe(true);
    expect(killed[0]?.reason).toContain("Stopped:");
    await waitDead(spin.pid!);
    expect(alive(process.pid)).toBe(true);
  });

  test("a registered live worker is not killed before the live CPU hold", async () => {
    const spin = spawnWorker("for(;;){}");
    await waitAlive(spin.pid!);
    registerSdkWorker(spin.pid!, { cwd: "/tmp/live-job" });
    const settings = testSettings({ leftoverHoldMs: 300, cpuHoldMs: 8_000, cpuPercent: 50 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(200);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(500);
    const killed = await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    expect(killed.some((k) => k.pid === spin.pid)).toBe(false);
    expect(alive(spin.pid)).toBe(true);
  });

  test("shared pages are not double-counted the way summed VmRSS does", async () => {
    const bytes = 64 * 1024 * 1024;
    const path = writeSharedMapFile(bytes);
    const worker = spawnWorker(`
      const path = ${JSON.stringify(path)};
      const py = ${JSON.stringify(MAP_PY)};
      Bun.spawn(["python3", "-c", py, path], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      Bun.spawn(["python3", "-c", py, path], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/share" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.toolPids.length >= 2 && m.summedRssMb > 80,
    );
    expect(mem.toolPids.length).toBeGreaterThanOrEqual(2);
    expect(mem.summedRssMb).toBeGreaterThan(mem.accountedMb + 20);
    const cap = Math.floor((mem.summedRssMb + mem.accountedMb) / 2);
    expect(mem.summedRssMb).toBeGreaterThan(cap);
    expect(mem.accountedMb).toBeLessThan(cap);
    expect(mem.workerPssMb).toBeLessThan(cap);
    expect(mem.toolsPssMb).toBeLessThan(cap);
    const settings = testSettings({
      ramMb: cap,
      toolsRamMb: cap,
      chromeRamMb: 4096,
      cpuHoldMs: 60_000,
    });
    const first = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    const second = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(first.some((k) => k.pid === worker.pid)).toBe(false);
    expect(second.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);

    const shortHost = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    expect(shortHost.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
  });

  test("the same worker tree with private memory over the cap is still stopped", async () => {
    const worker = spawnWorker(`
      const py = ${JSON.stringify(HOG_PY)};
      Bun.spawn(["python3", "-c", py], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      Bun.spawn(["python3", "-c", py], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      ${WORKER_HOG}
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/private-tree" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.toolPids.length >= 2 && m.workerPssMb > 80 && m.accountedMb > 120,
    );
    expect(mem.toolPids.length).toBeGreaterThanOrEqual(2);
    expect(mem.workerPssMb).toBeGreaterThan(80);
    expect(mem.accountedMb).toBeGreaterThan(120);
    const settings = testSettings({
      ramMb: 80,
      toolsRamMb: 80,
      chromeRamMb: 4096,
      cpuHoldMs: 60_000,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    expect(killed.some((k) => k.pid === worker.pid && (k.kind === "ram" || k.kind === "host"))).toBe(
      true,
    );
    await waitDead(worker.pid!);
    expect(alive(process.pid)).toBe(true);
  });

  test("the host not being short on memory does not kill a worker for the old summed-RSS number", async () => {
    const hog = spawnWorker(WORKER_HOG);
    await waitAlive(hog.pid!);
    registerSdkWorker(hog.pid!, { cwd: "/tmp/ram" });
    const mem = await waitForMemory(hog.pid!, (m) => m.workerPssMb > 80, 4000);
    expect(mem.workerPssMb).toBeGreaterThan(80);
    const settings = testSettings({ ramMb: 80, cpuHoldMs: 60_000 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(killed.some((k) => k.pid === hog.pid)).toBe(false);
    expect(alive(hog.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  });

  test("Cursor worker, its tools, and shared Live Chrome have separate budgets", async () => {
    const chromeBin = fakeChromeBin();
    const worker = spawnWorker(`
      const hog = ${JSON.stringify(HOG_PY)};
      Bun.spawn(["python3", "-c", hog], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      Bun.spawn([${JSON.stringify(chromeBin)}, "-c", hog, "--user-data-dir=${FAKE_CHROME_PROFILE}"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/budgets" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.toolPids.length >= 1 && m.toolsPssMb > 20 && m.chromePssMb > 20 && fakeChromePid(m) != null,
    );
    const fakeChrome = fakeChromePid(mem);
    expect(mem.workerPids).toEqual([worker.pid!]);
    expect(mem.toolPids.length).toBeGreaterThanOrEqual(1);
    expect(fakeChrome).toBeGreaterThan(1);
    expect(mem.chromePids).toContain(fakeChrome!);
    expect(mem.toolPids).not.toContain(fakeChrome);
    expect(mem.workerPids).not.toContain(fakeChrome);
    expect(mem.workerPssMb).toBeGreaterThan(0);
    expect(mem.toolsPssMb).toBeGreaterThan(20);
    expect(mem.chromePssMb).toBeGreaterThan(20);
    expect(Math.abs(mem.accountedMb - (mem.workerPssMb + mem.toolsPssMb))).toBeLessThan(0.05);
    expect(mem.accountedMb + 1).toBeLessThan(mem.workerPssMb + mem.toolsPssMb + mem.chromePssMb);

    const ramIfChromeCharged = Math.ceil(mem.workerPssMb + 8);
    expect(mem.workerPssMb).toBeLessThan(ramIfChromeCharged);
    expect(mem.workerPssMb + mem.chromePssMb).toBeGreaterThan(ramIfChromeCharged);
    const planted = plantScreenshotData("chrome-not-charged");
    const notCharged = testSettings({
      ramMb: ramIfChromeCharged,
      toolsRamMb: 4096,
      chromeRamMb: 4096,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings: notCharged,
      host: HOST_OK,
    });
    const still = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings: notCharged,
      host: HOST_OK,
    });
    expect(still.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    expect(alive(fakeChrome)).toBe(true);
    const after = measureForTest(worker.pid!);
    expect(after.workerPssMb).toBeLessThan(ramIfChromeCharged);
    expect(after.toolPids.length).toBeGreaterThanOrEqual(1);
    const chat = JSON.parse(readFileSync(planted.chatPath, "utf8")) as {
      tabs: Array<{ messages: Array<{ images?: unknown }> }>;
    };
    expect(chat.tabs[0]!.messages.filter((m) => m.images).length).toBe(3);
    expect(existsSync(planted.oldShot)).toBe(true);
    expect(existsSync(planted.newShot)).toBe(true);
  });

  test("a worker RAM budget overage is relieved on its own and does not kill the worker when the host is fine", async () => {
    const planted = plantScreenshotData("worker-budget");
    const worker = spawnWorker(WORKER_HOG);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/worker-budget" });
    const mem = await waitForMemory(worker.pid!, (m) => m.workerPssMb > 80, 4000);
    expect(mem.workerPssMb).toBeGreaterThan(80);
    expect(mem.toolsPssMb).toBeLessThan(4096);
    const settings = testSettings({ ramMb: 80, toolsRamMb: 4096, chromeRamMb: 4096 });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(killed.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    expectOlderScreenshotsDropped(planted);
    const again = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(again.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
  });

  test("a tools RAM budget overage stops extra child processes and does not charge the worker", async () => {
    const planted = plantScreenshotData("tools-budget");
    const chromeBin = fakeChromeBin();
    const worker = spawnWorker(`
      const hog = ${JSON.stringify(HOG_PY)};
      Bun.spawn([${JSON.stringify(chromeBin)}, "-c", hog, "--user-data-dir=${FAKE_CHROME_PROFILE}"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      Bun.spawn(["python3", "-c", hog], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/tools-budget" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.toolPids.length >= 1 && m.toolsPssMb > 20 && fakeChromePid(m) != null,
    );
    const fakeChrome = fakeChromePid(mem);
    expect(mem.workerPssMb).toBeLessThan(80);
    expect(mem.toolsPssMb).toBeGreaterThan(20);
    expect(fakeChrome).toBeGreaterThan(1);
    const extra = mem.toolPids[0]!;
    const settings = testSettings({ ramMb: 80, toolsRamMb: 8, chromeRamMb: 4096 });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(killed.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    expect(alive(fakeChrome)).toBe(true);
    await waitDead(extra);
    expectOlderScreenshotsDropped(planted);
    const after = measureForTest(worker.pid!);
    expect(after.workerPssMb).toBeLessThan(80);
    expect(after.chromePids).toContain(fakeChrome!);
  });

  test("a Live Chrome RAM budget overage drops screenshots and does not stop the worker or its tools", async () => {
    const planted = plantScreenshotData("chrome-budget");
    const chromeBin = fakeChromeBin();
    const worker = spawnWorker(`
      const hog = ${JSON.stringify(HOG_PY)};
      Bun.spawn([${JSON.stringify(chromeBin)}, "-c", hog, "--user-data-dir=${FAKE_CHROME_PROFILE}"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      Bun.spawn(["bun", "-e", "await Bun.sleep(30_000)"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/chrome-budget" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.toolPids.length >= 1 && fakeChromePid(m) != null && m.chromePssMb > 20,
    );
    const fakeChrome = fakeChromePid(mem);
    const extra = mem.toolPids[0]!;
    expect(fakeChrome).toBeGreaterThan(1);
    expect(mem.workerPssMb).toBeLessThan(4096);
    expect(mem.toolsPssMb).toBeLessThan(4096);
    const chromeCap = Math.max(1, Math.floor(mem.chromePssMb / 2) || 1);
    expect(mem.chromePssMb).toBeGreaterThan(chromeCap);
    const settings = testSettings({
      ramMb: 4096,
      toolsRamMb: 4096,
      chromeRamMb: chromeCap,
    });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(killed.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    expect(alive(extra)).toBe(true);
    expect(alive(fakeChrome)).toBe(true);
    expectOlderScreenshotsDropped(planted);
    const after = measureForTest(worker.pid!);
    expect(after.workerPssMb).toBeLessThan(4096);
    expect(after.toolPids).toContain(extra);
    expect(after.chromePids).toContain(fakeChrome!);
  });

  test("before a hard stop, older screenshot data is dropped and extra child processes are stopped", async () => {
    const planted = plantScreenshotData("relief");
    const worker = spawnWorker(`
      Bun.spawn(["bun", "-e", "await Bun.sleep(30_000)"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      ${WORKER_HOG}
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/relief" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.workerPssMb >= 80 && m.toolPids.length >= 1,
      4000,
    );
    expect(mem.toolPids.length).toBeGreaterThanOrEqual(1);
    const extra = mem.toolPids[0]!;
    const settings = testSettings({ ramMb: 80, toolsRamMb: 4096, cpuHoldMs: 60_000 });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_OK,
    });
    expect(killed.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    await waitDead(extra);
    expectOlderScreenshotsDropped(planted);
    expect(typeof dropOlderScreenshotData).toBe("function");
    const dropped = dropOlderScreenshotData();
    expect(dropped.chats + dropped.shots).toBeGreaterThanOrEqual(0);
  });

  test("relief that brings a worker back under the cap keeps it running even if the host is short", async () => {
    const worker = spawnWorker(`
      const hog = ${JSON.stringify(HOG_PY)};
      Bun.spawn(["python3", "-c", hog], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/relief-under" });
    const mem = await waitForMemory(
      worker.pid!,
      (m) => m.toolPids.length >= 1 && m.toolsPssMb > 20 && m.workerPssMb < 80,
    );
    expect(mem.workerPssMb).toBeLessThan(80);
    expect(mem.toolsPssMb).toBeGreaterThan(20);
    const extra = mem.toolPids[0]!;
    const settings = testSettings({
      ramMb: 80,
      toolsRamMb: 8,
      chromeRamMb: 4096,
      cpuHoldMs: 60_000,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    await waitDead(extra);
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    expect(killed.some((k) => k.pid === worker.pid)).toBe(false);
    expect(alive(worker.pid)).toBe(true);
    const after = measureForTest(worker.pid!);
    expect(after.workerPssMb).toBeLessThan(80);
    expect(after.toolsPssMb).toBeLessThan(8);
    expect(alive(process.pid)).toBe(true);
  });

  test("a host-level limit remains so Home Base stays up", async () => {
    const planted = plantScreenshotData("host-limit");
    const defaults = defaultSdkWorkerCapSettings();
    expect(defaults.hostReserveMb).toBeGreaterThanOrEqual(128);
    expect(typeof readHostMemory).toBe("function");
    expect(typeof hostIsShortOnMemory).toBe("function");
    const live = readHostMemory();
    expect(live.totalMb).toBeGreaterThan(0);
    expect(hostIsShortOnMemory({ totalMb: 8192, availableMb: 64 }, 512)).toBe(true);
    expect(hostIsShortOnMemory({ totalMb: 8192, availableMb: 4096 }, 512)).toBe(false);

    const hog = spawnWorker(WORKER_HOG);
    await waitAlive(hog.pid!);
    registerSdkWorker(hog.pid!, { cwd: "/tmp/host" });
    const mem = await waitForMemory(hog.pid!, (m) => m.workerPssMb > 80, 4000);
    expect(mem.workerPssMb).toBeGreaterThan(80);
    const settings = testSettings({ ramMb: 80, hostReserveMb: 512, cpuHoldMs: 60_000 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_SHORT });
    const killed = await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    expect(killed.some((k) => k.pid === hog.pid && (k.kind === "ram" || k.kind === "host"))).toBe(
      true,
    );
    await waitDead(hog.pid!);
    expect(alive(process.pid)).toBe(true);
  });

  test("a busy process that is not a Cursor worker is not killed", async () => {
    const other = spawnPlain("for(;;){}");
    await waitAlive(other.pid!);
    const settings = testSettings({ leftoverHoldMs: 200, cpuPercent: 50, ramMb: 20 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(250);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await Bun.sleep(250);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    expect(alive(other.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  });
});
