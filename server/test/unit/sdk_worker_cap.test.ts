/**
 * A runaway Cursor SDK worker is stopped. A quiet worker, a restart of the
 * watchdog, and this process itself are left alone.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type Subprocess } from "bun";
import { existsSync } from "node:fs";
import {
  _resetSdkWorkerCapForTests,
  checkSdkWorkerCapsOnce,
  defaultSdkWorkerCapSettings,
  formatSdkWorkerCapReason,
  loadSdkWorkerCapSettings,
  registerSdkWorker,
  saveSdkWorkerCapSettings,
  startSdkWorkerCapWatchdog,
  stopSdkWorkerCapWatchdog,
  type SdkWorkerCapSettings,
} from "../../src/sdk_worker_cap";

const spawned: Subprocess[] = [];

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
    cpuPercent: 80,
    cpuHoldMs: 60_000,
    leftoverHoldMs: 400,
    ...over,
  };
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
      cpuPercent: 85,
      cpuHoldMs: 45 * 60_000,
      leftoverHoldMs: 4 * 60_000,
    });
    expect(saved.ramMb).toBe(1536);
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
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(250);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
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
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(200);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(400);
    const killed = await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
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
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(200);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(500);
    const killed = await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    expect(killed.some((k) => k.pid === spin.pid)).toBe(false);
    expect(alive(spin.pid)).toBe(true);
  });

  test("a worker over the RAM cap is stopped", async () => {
    const hog = spawnWorker(
      "globalThis.chunks=[]; for(let i=0;i<20;i++){ const u=new Uint8Array(8*1024*1024); for(let j=0;j<u.length;j+=4096) u[j]=1; globalThis.chunks.push(u);} await Bun.sleep(30_000)",
    );
    await waitAlive(hog.pid!);
    registerSdkWorker(hog.pid!, { cwd: "/tmp/ram" });
    const settings = testSettings({ ramMb: 80, cpuHoldMs: 60_000 });
    const deadline = Date.now() + 4000;
    let killed: Awaited<ReturnType<typeof checkSdkWorkerCapsOnce>> = [];
    while (Date.now() < deadline) {
      killed = await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
      if (killed.some((k) => k.pid === hog.pid)) break;
      await Bun.sleep(100);
    }
    expect(killed.some((k) => k.pid === hog.pid && k.kind === "ram")).toBe(true);
    expect(killed.find((k) => k.pid === hog.pid)?.reason).toContain("memory");
    await waitDead(hog.pid!);
  });

  test("a busy process that is not a Cursor worker is not killed", async () => {
    const other = spawnPlain("for(;;){}");
    await waitAlive(other.pid!);
    const settings = testSettings({ leftoverHoldMs: 200, cpuPercent: 50, ramMb: 20 });
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(250);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    await Bun.sleep(250);
    await checkSdkWorkerCapsOnce({ rootPid: process.pid, settings });
    expect(alive(other.pid)).toBe(true);
    expect(alive(process.pid)).toBe(true);
  });
});
