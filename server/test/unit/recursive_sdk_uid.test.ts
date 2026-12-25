/**
 * Recursive SDK workers must run as the checkout owner, including later
 * checklist/reviewer workers. A worker that reports uid 0 is refused.
 * Cancel of a recursive job must stop its SDK worker.
 */
import { describe, expect, test } from "bun:test";
import { spawn } from "bun";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSdkWorkerUid,
  enterSdkWorkerScope,
  getSdkWorkerScope,
  isBunExecPath,
  killSdkWorkers,
  trackSdkWorker,
} from "../../src/cursor_sdk_host";
import {
  buildWorkerHostArgv,
  egressRelayLaunchArgv,
} from "../../src/recursive/guard";
import { encodeFrame, readFrame, type ByteReader } from "../../src/ipc_framing";

describe("recursive SDK worker uid", () => {
  test("uid 0 is refused when 1000 is expected", () => {
    expect(() => assertSdkWorkerUid(0, 1000)).toThrow(
      "sdk-worker uid mismatch: got 0, expected 1000",
    );
    expect(() => assertSdkWorkerUid(1000, 1000)).not.toThrow();
  });

  test("a later bind without jobId does not keep the earlier jobId", () => {
    enterSdkWorkerScope({ jobId: "job-a", chatKey: "chat-a" });
    expect(getSdkWorkerScope()).toEqual({ jobId: "job-a", chatKey: "chat-a" });
    enterSdkWorkerScope({ chatKey: "chat-b" });
    expect(getSdkWorkerScope()?.jobId).toBeUndefined();
    expect(getSdkWorkerScope()?.chatKey).toBe("chat-b");
  });

  test("bun exec path check is shared by the SDK worker command and the egress relay", () => {
    expect(isBunExecPath("/home/daniel/.bun/bin/bun")).toBe(true);
    expect(isBunExecPath("/tmp/bun.exe")).toBe(true);
    expect(isBunExecPath("/tmp/bun-linux-x64")).toBe(true);
    expect(isBunExecPath("/usr/share/homebased/homebase")).toBe(false);
  });

  test("compiled Home Base binary starts the egress relay, not the SDK worker as root", () => {
    expect(egressRelayLaunchArgv("/home/daniel/.bun/bin/bun", "/tmp/egress_relay.ts")).toEqual([
      "/home/daniel/.bun/bin/bun",
      "run",
      "/tmp/egress_relay.ts",
    ]);
    expect(egressRelayLaunchArgv("/usr/share/homebased/homebase", "/tmp/egress_relay.ts")).toEqual([
      "/usr/share/homebased/homebase",
      "--egress-relay",
    ]);

    const root = mkdtempSync(join(tmpdir(), "hb-sdk-uid-"));
    const project = join(root, "proj");
    const scratch = join(root, "scratch");
    const egress = join(root, "egress");
    mkdirSync(project);
    mkdirSync(scratch);
    mkdirSync(egress);
    try {
      const argv = buildWorkerHostArgv({
        bwrap: "/usr/bin/bwrap",
        inner: ["/usr/share/homebased/homebase", "--cursor-sdk-worker"],
        setpriv: ["/usr/bin/setpriv", "--reuid", "1000", "--regid", "1000", "--init-groups", "--"],
        project,
        scratch,
        egressDir: egress,
        execPath: "/usr/share/homebased/homebase",
      });
      const sep = argv.indexOf("--");
      expect(sep).toBeGreaterThan(0);
      expect(argv[sep + 1]).toBe("/usr/share/homebased/homebase");
      expect(argv[sep + 2]).toBe("--egress-relay");
      expect(argv.includes("run")).toBe(false);
      const setprivAt = argv.indexOf("/usr/bin/setpriv");
      expect(setprivAt).toBeGreaterThan(sep);
      expect(argv.indexOf("--cursor-sdk-worker")).toBeGreaterThan(setprivAt);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("compiled entry starts the egress relay before the SDK worker flag", () => {
    const entry = readFileSync(join(import.meta.dir, "../../src/entry.ts"), "utf8");
    const relayAt = entry.indexOf('process.argv.includes("--egress-relay")');
    const workerAt = entry.indexOf('process.argv.includes("--cursor-sdk-worker")');
    expect(relayAt).toBeGreaterThan(0);
    expect(workerAt).toBeGreaterThan(relayAt);
  });

  test("recursive one-shots isolate the runtime the same way as the worker", () => {
    const roles = readFileSync(join(import.meta.dir, "../../src/recursive/roles_real.ts"), "utf8");
    expect(roles.includes("isolateRuntime: true")).toBe(true);
    const jobs = readFileSync(join(import.meta.dir, "../../src/cursor_jobs.ts"), "utf8");
    expect(jobs.includes("killSdkWorkers({ jobId: job.id })")).toBe(true);
  });

  test("cancel stops a tracked SDK worker", async () => {
    const worker = join(import.meta.dir, "../../src/cursor_sdk_worker.ts");
    const proc = spawn([process.execPath, "run", worker], {
      cwd: join(import.meta.dir, "../.."),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, HOMEBASE_SDK_WORKER: "1" },
    });
    const stdout = proc.stdout as ReadableStream<Uint8Array>;
    const reader = stdout.getReader() as ByteReader;
    const buf = { cur: new Uint8Array(0) };
    const stdin = proc.stdin as { write: (b: Uint8Array) => unknown; end?: () => void };
    const pid = proc.pid ?? -1;
    expect(pid).toBeGreaterThan(0);
    const untrack = trackSdkWorker({
      pid,
      cwd: join(import.meta.dir, "../.."),
      jobId: "job-cancel-sdk",
      kill: async () => {
        try {
          stdin.write(encodeFrame({ type: "close" }));
          stdin.end?.();
        } catch {
          /* ignore */
        }
        const exited = await Promise.race([
          proc.exited.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
        ]);
        if (!exited) {
          try {
            proc.kill();
          } catch {
            /* ignore */
          }
          await proc.exited.catch(() => undefined);
        }
      },
    });
    try {
      const ready = await readFrame(reader, buf);
      expect(ready.type).toBe("ready");
      const n = await killSdkWorkers({ jobId: "job-cancel-sdk" });
      expect(n).toBe(1);
      await proc.exited;
      expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true);
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
      expect(await killSdkWorkers({ jobId: "job-cancel-sdk" })).toBe(0);
    } finally {
      untrack();
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    }
  }, 20_000);
});
