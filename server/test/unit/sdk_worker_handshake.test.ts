/**
 * Boot the SDK worker and complete a framed IPC handshake without a Cursor key.
 * Probe mode exits before the SDK is imported; this uses the real read loop
 * (ready → ping → pong → close).
 */
import { describe, expect, test } from "bun:test";
import { spawn } from "bun";
import { join } from "node:path";
import { encodeFrame, readFrame, type ByteReader } from "../../src/ipc_framing";
import { failSdkPumpWaiters } from "../../src/cursor_sdk_host";

describe("sdk worker IPC", () => {
  test("worker boots, answers ping, and closes without an API key", async () => {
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
    try {
      const ready = await readFrame(reader, buf);
      expect(ready.type).toBe("ready");
      expect(typeof ready.pid).toBe("number");
      stdin.write(encodeFrame({ type: "ping" }));
      const pong = await readFrame(reader, buf);
      expect(pong.type).toBe("pong");
      stdin.write(encodeFrame({ type: "close" }));
      const closed = await readFrame(reader, buf);
      expect(closed.type).toBe("closed");
    } finally {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
      try {
        await proc.exited;
      } catch {
        /* ignore */
      }
    }
  }, 20_000);

  test("a pump failure rejects a not-yet-awaited done promise without unhandledRejection", async () => {
    const unhandled: string[] = [];
    const on = (reason: unknown) => {
      unhandled.push(reason instanceof Error ? reason.message : String(reason));
    };
    process.on("unhandledRejection", on);
    try {
      let rejectDone!: (e: Error) => void;
      const done = new Promise<unknown>((_resolve, reject) => {
        rejectDone = reject;
      });
      failSdkPumpWaiters(new Error("ipc bad size 7"), [
        [{ reject: rejectDone, promise: done }],
      ]);
      await new Promise((r) => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
      await expect(done).rejects.toThrow(/ipc bad size 7/);
    } finally {
      process.off("unhandledRejection", on);
    }
  });
});
