import { describe, expect, test } from "bun:test";
import {
  FramedWriter,
  IpcFrameError,
  encodeFrame,
  readFrame,
  safeJsonStringify,
  type ByteReader,
} from "../../src/ipc_framing";

function bufferReader(chunks: Uint8Array[]): ByteReader {
  let i = 0;
  return {
    read: async () => {
      if (i >= chunks.length) return { done: true };
      return { done: false, value: chunks[i++] };
    },
  };
}

describe("ipc_framing", () => {
  test("encodeFrame is a single buffer with BE length prefix", () => {
    const frame = encodeFrame({ type: "ping", n: 1 });
    expect(frame.readUInt32BE(0)).toBe(frame.length - 4);
    const body = JSON.parse(frame.subarray(4).toString("utf8"));
    expect(body).toEqual({ type: "ping", n: 1 });
  });

  test("safeJsonStringify handles circular + bigint", () => {
    const a: Record<string, unknown> = { n: 1n };
    a.self = a;
    const s = safeJsonStringify(a);
    expect(s).toContain("[Circular]");
    expect(s).toContain('"1"');
  });

  test("readFrame round-trips multiple messages", async () => {
    const a = encodeFrame({ type: "a", i: 1 });
    const b = encodeFrame({ type: "b", i: 2 });
    const buf = { cur: new Uint8Array(0) };
    const reader = bufferReader([a, b]);
    expect(await readFrame(reader, buf)).toEqual({ type: "a", i: 1 });
    expect(await readFrame(reader, buf)).toEqual({ type: "b", i: 2 });
  });

  test("FramedWriter serializes concurrent sends (no interleaved frames)", async () => {
    const written: Buffer[] = [];
    let releaseGate: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });

    let writing = 0;
    let maxConcurrent = 0;
    // Slow first write so the second send queues behind it.
    const slowSink = {
      write: async (data: Uint8Array) => {
        writing++;
        maxConcurrent = Math.max(maxConcurrent, writing);
        await gate;
        written.push(Buffer.from(data));
        writing--;
        return data.length;
      },
    };

    const writer = new FramedWriter(slowSink);
    const p1 = writer.send({ type: "one", payload: "x".repeat(200) });
    const p2 = writer.send({ type: "two", payload: "y".repeat(200) });
    // Let both enqueue before releasing the first write.
    await Promise.resolve();
    releaseGate?.();
    await Promise.all([p1, p2]);

    expect(maxConcurrent).toBe(1);
    expect(written.length).toBe(2);

    const buf = { cur: new Uint8Array(0) };
    const concat = Buffer.concat(written);
    let offset = 0;
    const reader: ByteReader = {
      read: async () => {
        if (offset >= concat.length) return { done: true };
        const value = concat.subarray(offset);
        offset = concat.length;
        return { done: false, value };
      },
    };
    expect(await readFrame(reader, buf)).toMatchObject({ type: "one" });
    expect(await readFrame(reader, buf)).toMatchObject({ type: "two" });
  });

  test("split hdr/body writes would corrupt — encodeFrame prevents that shape", () => {
    // Historical bug: worker did out.write(hdr); out.write(data) while
    // concurrent onDelta raced. Document the safe shape: one buffer only.
    const frame = encodeFrame({ type: "delta", update: { text: "{" } });
    expect(frame.length).toBe(4 + frame.readUInt32BE(0));
  });

  // Bun's FileSink (subprocess stdin) always takes the whole chunk and buffers
  // what the pipe cannot take yet. On Bun < 1.4 the Promise for a large write
  // resolves with only the bytes flushed so far (64 KiB pipe). Re-writing the
  // "rest" duplicated bytes and broke every later frame ("ipc bad size …"),
  // which is what a phone screenshot in chat triggered.
  function fileSinkLike(flushReport: (len: number) => number | Promise<number>) {
    const chunks: Buffer[] = [];
    let calls = 0;
    return {
      chunks,
      calls: () => calls,
      sink: {
        write: (data: Uint8Array) => {
          calls++;
          chunks.push(Buffer.from(data));
          return flushReport(data.length);
        },
      },
    };
  }

  async function decodeAll(bytes: Buffer): Promise<Record<string, unknown>[]> {
    const buf = { cur: new Uint8Array(0) };
    const reader = bufferReader([bytes]);
    const out: Record<string, unknown>[] = [];
    for (;;) {
      try {
        out.push(await readFrame(reader, buf));
      } catch (e) {
        if (e instanceof IpcFrameError && e.code === "ipc_eof" && buf.cur.length === 0) return out;
        throw e;
      }
    }
  }

  test("a large frame is written once when the sink reports a partial flush (Promise)", async () => {
    const pipe = fileSinkLike((len) => Promise.resolve(Math.min(len, 65_536)));
    const writer = new FramedWriter(pipe.sink);
    const image = "A".repeat(300_000);
    await writer.send({ type: "send", message: { text: "Can you see this image", images: [{ data: image }] } });
    await writer.send({ type: "ping" });
    expect(pipe.calls()).toBe(2);
    const frames = await decodeAll(Buffer.concat(pipe.chunks));
    expect(frames.map((f) => f.type)).toEqual(["send", "ping"]);
    expect((frames[0]!.message as { images: Array<{ data: string }> }).images[0]!.data.length).toBe(300_000);
  });

  test("a frame is written once when the sink returns a small sync count", async () => {
    const pipe = fileSinkLike(() => 0);
    const writer = new FramedWriter(pipe.sink);
    await writer.send({ type: "delta", update: { text: "x".repeat(10_000) } });
    await writer.send({ type: "delta", update: { text: "y" } });
    expect(pipe.calls()).toBe(2);
    const frames = await decodeAll(Buffer.concat(pipe.chunks));
    expect(frames).toHaveLength(2);
  });

  test("readFrame errors say whether the pipe closed or the bytes were corrupt", async () => {
    const eof = readFrame(bufferReader([]), { cur: new Uint8Array(0) });
    await expect(eof).rejects.toMatchObject({ code: "ipc_eof", message: "ipc EOF" });

    const garbage = Buffer.from("AAAA{}", "utf8"); // 0x41414141 length prefix
    await expect(readFrame(bufferReader([garbage]), { cur: new Uint8Array(0) })).rejects.toMatchObject({
      code: "ipc_bad_size",
      message: "ipc bad size 1094795585",
    });

    const body = Buffer.from("{not json", "utf8");
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32BE(body.length, 0);
    await expect(
      readFrame(bufferReader([Buffer.concat([hdr, body])]), { cur: new Uint8Array(0) }),
    ).rejects.toMatchObject({ code: "ipc_bad_json" });
  });

  test("multi-megabyte frames survive a real subprocess pipe in both directions", async () => {
    const child = `
      const { FramedWriter, readFrame } = await import(${JSON.stringify(
        new URL("../../src/ipc_framing.ts", import.meta.url).pathname,
      )});
      const out = new FramedWriter(Bun.stdout);
      const reader = Bun.stdin.stream().getReader();
      const buf = { cur: new Uint8Array(0) };
      for (;;) {
        let msg;
        try { msg = await readFrame(reader, buf); } catch (e) { console.error(String(e)); process.exit(3); }
        if (msg.type === "close") break;
        await out.send({ type: "echo", len: String(msg.data || "").length, data: msg.data });
      }
      process.exit(0);
    `;
    const proc = Bun.spawn([process.execPath, "-e", child], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const writer = new FramedWriter(proc.stdin as never);
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader() as ByteReader;
    const buf = { cur: new Uint8Array(0) };
    const sizes = [100_000, 70_000, 3_000_000, 1];
    for (const n of sizes) void writer.send({ type: "data", data: "z".repeat(n) });
    for (const n of sizes) {
      const echo = await readFrame(reader, buf);
      expect(echo.len).toBe(n);
      expect(String(echo.data).length).toBe(n);
    }
    await writer.send({ type: "close" });
    (proc.stdin as { end?: () => void }).end?.();
    expect(await proc.exited).toBe(0);
  }, 30_000);
});
