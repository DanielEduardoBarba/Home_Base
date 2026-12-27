/**
 * A runaway Cursor SDK worker is stopped. A quiet worker, a restart of the
 * watchdog, and this process itself are left alone. RAM is proportional (PSS),
 * with separate budgets for the worker, its tools, and shared Live Chrome.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../../src/config";
import {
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
  type HostMemorySample,
  type SdkWorkerCapSettings,
} from "../../src/sdk_worker_cap";

const spawned: Subprocess[] = [];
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
  const path = join("/dev/shm", `hb-job-mem-${process.pid}-${Date.now()}`);
  const buf = Buffer.alloc(bytes, 1);
  writeFileSync(path, buf);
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

function spawnMapper(path: string): Subprocess {
  const proc = spawn(["python3", "-c", MAP_PY, path], {
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  spawned.push(proc);
  return proc;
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
    const deadline = Date.now() + 5000;
    let mem = measureSdkWorkerMemory(worker.pid!);
    while (Date.now() < deadline) {
      mem = measureSdkWorkerMemory(worker.pid!);
      if (mem.toolPids.length >= 2 && mem.summedRssMb > 80) break;
      await Bun.sleep(100);
    }
    expect(mem.toolPids.length).toBeGreaterThanOrEqual(2);
    expect(mem.summedRssMb).toBeGreaterThan(mem.accountedMb + 20);
    const cap = Math.floor((mem.summedRssMb + mem.accountedMb) / 2);
    expect(mem.summedRssMb).toBeGreaterThan(cap);
    expect(mem.workerPssMb).toBeLessThan(cap);
    const settings = testSettings({ ramMb: cap, toolsRamMb: 4096, cpuHoldMs: 60_000 });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings,
      host: HOST_SHORT,
    });
    expect(alive(worker.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  });

  test("the host not being short on memory does not kill a worker for the old summed-RSS number", async () => {
    const hog = spawnWorker(
      "globalThis.chunks=[]; for(let i=0;i<20;i++){ const u=new Uint8Array(8*1024*1024); for(let j=0;j<u.length;j+=4096) u[j]=1; globalThis.chunks.push(u);} await Bun.sleep(30_000)",
    );
    await waitAlive(hog.pid!);
    registerSdkWorker(hog.pid!, { cwd: "/tmp/ram" });
    const readyBy = Date.now() + 4000;
    let mem = measureSdkWorkerMemory(hog.pid!);
    while (Date.now() < readyBy && mem.workerPssMb < 80) {
      await Bun.sleep(80);
      mem = measureSdkWorkerMemory(hog.pid!);
    }
    expect(mem.workerPssMb).toBeGreaterThan(80);
    const settings = testSettings({ ramMb: 80, cpuHoldMs: 60_000 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings, host: HOST_OK });
    expect(alive(hog.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  });

  test("Cursor worker, its tools, and shared Live Chrome have separate budgets", async () => {
    const worker = spawnWorker(`
      Bun.spawn(["bun", "-e", "globalThis.chunks=[]; for(let i=0;i<12;i++){ const u=new Uint8Array(4*1024*1024); for(let j=0;j<u.length;j+=4096) u[j]=1; globalThis.chunks.push(u);} await Bun.sleep(30_000)"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/budgets" });
    const chrome = spawn(
      [
        "python3",
        "-c",
        "import time; time.sleep(60)",
        "chromium",
        "--user-data-dir=/tmp/homebase/.runtime/browser/profile",
      ],
      { stdout: "ignore", stderr: "ignore", stdin: "ignore" },
    );
    spawned.push(chrome);
    await waitAlive(chrome.pid!);
    const deadline = Date.now() + 5000;
    let mem = measureSdkWorkerMemory(worker.pid!);
    while (Date.now() < deadline) {
      mem = measureSdkWorkerMemory(worker.pid!);
      if (mem.toolPids.length >= 1 && mem.toolsPssMb > 20 && mem.chromePids.includes(chrome.pid!)) {
        break;
      }
      await Bun.sleep(100);
    }
    expect(mem.workerPids).toEqual([worker.pid!]);
    expect(mem.toolPids.length).toBeGreaterThanOrEqual(1);
    expect(mem.chromePids).toContain(chrome.pid!);
    expect(mem.toolPids).not.toContain(chrome.pid!);
    expect(mem.workerPssMb).toBeGreaterThan(0);
    expect(mem.toolsPssMb).toBeGreaterThan(20);
    expect(mem.chromePssMb).toBeGreaterThan(0);

    const workerOnly = testSettings({
      ramMb: Math.max(8, Math.floor(mem.workerPssMb / 2) || 8),
      toolsRamMb: 4096,
      chromeRamMb: 4096,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings: workerOnly,
      host: HOST_OK,
    });
    expect(alive(worker.pid)).toBe(true);

    const toolsOnly = testSettings({
      ramMb: 4096,
      toolsRamMb: 8,
      chromeRamMb: 4096,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings: toolsOnly,
      host: HOST_OK,
    });
    expect(alive(worker.pid)).toBe(true);
    expect(alive(chrome.pid)).toBe(true);

    const chromeOnly = testSettings({
      ramMb: 4096,
      toolsRamMb: 4096,
      chromeRamMb: 1,
    });
    await checkSdkWorkerCapsOnce({
      rootPid: process.pid,
      settings: chromeOnly,
      host: HOST_OK,
    });
    expect(alive(worker.pid)).toBe(true);
    expect(alive(chrome.pid)).toBe(true);
  });

  test("before a hard stop, older screenshot data is dropped and extra child processes are stopped", async () => {
    ensureRuntimeDirs();
    mkdirSync(join(RUNTIME_DIR, "chats"), { recursive: true });
    mkdirSync(join(RUNTIME_DIR, "browser", "shots"), { recursive: true });
    const chatPath = join(RUNTIME_DIR, "chats", "relief.json");
    writeFileSync(
      chatPath,
      JSON.stringify({
        tabs: [
          {
            messages: [
              { id: "1", role: "assistant", images: [{ data: "old-shot-aaa" }] },
              { id: "2", role: "assistant", images: [{ data: "old-shot-bbb" }] },
              { id: "3", role: "assistant", images: [{ data: "keep-shot-ccc" }] },
            ],
          },
        ],
      }),
    );
    writeFileSync(join(RUNTIME_DIR, "browser", "shots", "shot-1.jpg"), "old");
    writeFileSync(join(RUNTIME_DIR, "browser", "shots", "shot-2.jpg"), "new");

    const worker = spawnWorker(`
      Bun.spawn(["bun", "-e", "await Bun.sleep(30_000)"], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
      globalThis.chunks=[];
      for(let i=0;i<20;i++){ const u=new Uint8Array(8*1024*1024); for(let j=0;j<u.length;j+=4096) u[j]=1; globalThis.chunks.push(u);}
      await Bun.sleep(30_000);
    `);
    await waitAlive(worker.pid!);
    registerSdkWorker(worker.pid!, { cwd: "/tmp/relief" });
    const readyBy = Date.now() + 4000;
    let mem = measureSdkWorkerMemory(worker.pid!);
    while (Date.now() < readyBy && (mem.workerPssMb < 80 || mem.toolPids.length < 1)) {
      await Bun.sleep(80);
      mem = measureSdkWorkerMemory(worker.pid!);
    }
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
    const chat = JSON.parse(readFileSync(chatPath, "utf8")) as {
      tabs: Array<{ messages: Array<{ images?: unknown }> }>;
    };
    const withImages = chat.tabs[0]!.messages.filter((m) => m.images);
    expect(withImages.length).toBe(1);
    expect(existsSync(join(RUNTIME_DIR, "browser", "shots", "shot-1.jpg"))).toBe(false);
    expect(existsSync(join(RUNTIME_DIR, "browser", "shots", "shot-2.jpg"))).toBe(true);
    const dropped = dropOlderScreenshotData();
    expect(dropped.chats + dropped.shots).toBeGreaterThanOrEqual(0);
  });

  test("a host-level limit remains so Home Base stays up", async () => {
    const defaults = defaultSdkWorkerCapSettings();
    expect(defaults.hostReserveMb).toBeGreaterThanOrEqual(128);
    const live = readHostMemory();
    expect(live.totalMb).toBeGreaterThan(0);
    expect(hostIsShortOnMemory({ totalMb: 8192, availableMb: 64 }, 512)).toBe(true);
    expect(hostIsShortOnMemory({ totalMb: 8192, availableMb: 4096 }, 512)).toBe(false);

    const hog = spawnWorker(
      "globalThis.chunks=[]; for(let i=0;i<20;i++){ const u=new Uint8Array(8*1024*1024); for(let j=0;j<u.length;j+=4096) u[j]=1; globalThis.chunks.push(u);} await Bun.sleep(30_000)",
    );
    await waitAlive(hog.pid!);
    registerSdkWorker(hog.pid!, { cwd: "/tmp/host" });
    const readyBy = Date.now() + 4000;
    let mem = measureSdkWorkerMemory(hog.pid!);
    while (Date.now() < readyBy && mem.workerPssMb < 80) {
      await Bun.sleep(80);
      mem = measureSdkWorkerMemory(hog.pid!);
    }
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
