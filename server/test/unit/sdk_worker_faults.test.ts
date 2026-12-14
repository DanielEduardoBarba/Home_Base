/**
 * The SDK worker must never die silently. A corrupt frame, a stray rejection,
 * an uncaught exception or text printed to stdout used to end the run with
 * "Agent stream interrupted" and no clue why.
 */
import { describe, expect, test } from "bun:test";
import { spawn } from "bun";
import { join } from "node:path";
import { encodeFrame, IpcFrameError, readFrame, type ByteReader, type Json } from "../../src/ipc_framing";
import { errorFromWorkerFrame, isSdkWorkerHandle, SDK_WORKER_HANDLE } from "../../src/cursor_sdk_host";
import { sdkErrorInfo, sdkRunDoneResult } from "../../src/cursor_sdk_worker";

const SERVER = join(import.meta.dir, "../..");
const WORKER = join(SERVER, "src/cursor_sdk_worker.ts");

function start(argv: string[]) {
  const proc = spawn(argv, {
    cwd: SERVER,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOMEBASE_SDK_WORKER: "1" },
  });
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader() as ByteReader;
  const buf = { cur: new Uint8Array(0) };
  const stdin = proc.stdin as { write: (b: Uint8Array) => unknown; end?: () => void; flush?: () => unknown };
  return { proc, stdin, next: () => readFrame(reader, buf) };
}

async function framesUntilEof(next: () => Promise<Json>): Promise<Json[]> {
  const out: Json[] = [];
  for (;;) {
    try {
      out.push(await next());
    } catch (e) {
      if (e instanceof IpcFrameError && e.code === "ipc_eof") return out;
      throw e;
    }
  }
}

describe("sdk worker faults are reported, not silent", () => {
  test("a corrupt frame from Home Base → fatal ipc_read frame and exit code 66", async () => {
    const w = start([process.execPath, "run", WORKER]);
    try {
      const ready = await w.next();
      expect(ready.type).toBe("ready");
      expect(ready.bun).toBe(Bun.version);
      // 'AAAA' as a length prefix is 1094795585 bytes: what byte duplication produced.
      w.stdin.write(Buffer.from("AAAA{}", "utf8"));
      await w.stdin.flush?.();
      const frames = await framesUntilEof(w.next);
      expect(frames).toEqual([
        {
          type: "fatal",
          kind: "ipc_read",
          error: { message: "ipc bad size 1094795585", name: "IpcFrameError", code: "ipc_bad_size" },
        },
      ]);
      expect(await w.proc.exited).toBe(66);
    } finally {
      w.proc.kill();
    }
  }, 20_000);

  test("closing stdin is a normal shutdown (exit 0, no fatal frame)", async () => {
    const w = start([process.execPath, "run", WORKER]);
    expect((await w.next()).type).toBe("ready");
    w.stdin.end?.();
    expect(await framesUntilEof(w.next)).toEqual([]);
    expect(await w.proc.exited).toBe(0);
  }, 20_000);

  test("a stray rejection is reported and the worker keeps serving; an uncaught exception exits 70", async () => {
    const script = `
      const { installWorkerFaultHandlers } = await import(${JSON.stringify(WORKER)});
      const { FramedWriter } = await import(${JSON.stringify(join(SERVER, "src/ipc_framing.ts"))});
      installWorkerFaultHandlers();
      const out = new FramedWriter(Bun.stdout);
      Promise.reject(new Error("stray socket rejection"));
      setTimeout(async () => {
        await out.send({ type: "still-alive" });
        setTimeout(() => { throw new Error("boom in a timer"); }, 20);
      }, 50);
      setInterval(() => {}, 1000);
    `;
    const w = start([process.execPath, "-e", script]);
    try {
      const frames = await framesUntilEof(w.next);
      expect(frames.map((f) => `${f.type}:${f.kind ?? ""}`)).toEqual([
        "fault:unhandled_rejection",
        "still-alive:",
        "fatal:uncaught_exception",
      ]);
      expect((frames[0]!.error as Json).message).toBe("stray socket rejection");
      expect((frames[2]!.error as Json).message).toBe("boom in a timer");
      expect(await w.proc.exited).toBe(70);
    } finally {
      w.proc.kill();
    }
  }, 20_000);

  test("console output and process.stdout writes cannot corrupt the frame stream", async () => {
    const script = `
      const { reserveStdoutForFrames } = await import(${JSON.stringify(WORKER)});
      reserveStdoutForFrames();
      console.log("Warning, gif stream longer than expected.");
      console.info("  INFO ", "sdk logger");
      console.debug("====", 1, 2);
      process.stdout.write("raw write\\n");
    `;
    const proc = spawn([process.execPath, "-e", script], { cwd: SERVER, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout as ReadableStream).arrayBuffer(),
      new Response(proc.stderr as ReadableStream).text(),
    ]);
    expect(await proc.exited).toBe(0);
    expect(stdout.byteLength).toBe(0);
    for (const s of ["gif stream longer", "sdk logger", "====", "raw write"]) {
      expect(stderr).toContain(s);
    }
  }, 20_000);
});

describe("worker → host error details survive the pipe", () => {
  test("SDK error class, HTTP status and code are forwarded", () => {
    const sdkErr = Object.assign(new Error("Rate limit exceeded"), {
      name: "RateLimitError",
      status: 429,
      code: "resource_exhausted",
      isRetryable: true,
      requestId: "req-9",
    });
    const info = sdkErrorInfo(sdkErr);
    expect(info).toEqual({
      message: "Rate limit exceeded",
      name: "RateLimitError",
      code: "resource_exhausted",
      status: 429,
      isRetryable: true,
      requestId: "req-9",
    });
    const rebuilt = errorFromWorkerFrame({ type: "error", reqId: "r1", error: "Rate limit exceeded", errorInfo: info });
    expect(rebuilt).toMatchObject({ name: "RateLimitError", status: 429, code: "resource_exhausted", requestId: "req-9" });
    expect(sdkErrorInfo("plain")).toEqual({ message: "plain" });
  });

  test("run results keep the provider request id", () => {
    expect(sdkRunDoneResult({ status: "error", error: { message: "x" }, requestId: "req-2" })).toEqual({
      status: "error",
      result: undefined,
      error: { message: "x" },
      requestId: "req-2",
    });
  });

  test("worker agent handles are recognisable so each turn can close its process", () => {
    expect(isSdkWorkerHandle({ [SDK_WORKER_HANDLE]: true })).toBe(true);
    expect(isSdkWorkerHandle({ send: () => undefined })).toBe(false);
    expect(isSdkWorkerHandle(null)).toBe(false);
  });

  test("the probe/handshake frame is still a single encodeFrame buffer", () => {
    const frame = encodeFrame({ type: "ping" });
    expect(frame.readUInt32BE(0)).toBe(frame.length - 4);
  });
});
