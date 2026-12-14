/**
 * Length-prefixed JSON IPC framing (4-byte BE size + UTF-8 body).
 *
 * Critical: hdr+body must be written as one buffer, and writers must be
 * serialized. Split/racy writes corrupt the stream and surface as Bun's
 * "JSON Parse error: Expected '}'" on the reader (seen during rapid
 * Cursor onDelta + tool_req traffic).
 */

export type Json = Record<string, unknown>;

export type ByteReader = {
  read: () => Promise<{ done: boolean; value?: Uint8Array }>;
};

/** JSON.stringify that survives BigInt / circular / Error values. */
export function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "function" || typeof v === "symbol") return undefined;
    if (v instanceof Error) {
      return { name: v.name, message: v.message };
    }
    if (v && typeof v === "object") {
      if (seen.has(v as object)) return "[Circular]";
      seen.add(v as object);
    }
    return v;
  });
}

/** Encode one IPC frame (header + body) as a single buffer. */
export function encodeFrame(obj: unknown): Buffer {
  let body: Buffer;
  try {
    body = Buffer.from(safeJsonStringify(obj), "utf8");
  } catch (e) {
    body = Buffer.from(
      JSON.stringify({
        type: "error",
        error: `ipc encode failed: ${e instanceof Error ? e.message : String(e)}`,
      }),
      "utf8",
    );
  }
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export type IpcFrameErrorCode = "ipc_eof" | "ipc_bad_size" | "ipc_bad_json";

/** A frame could not be read. `code` says whether the pipe closed or the bytes were corrupt. */
export class IpcFrameError extends Error {
  readonly code: IpcFrameErrorCode;
  constructor(code: IpcFrameErrorCode, message: string) {
    super(message);
    this.name = "IpcFrameError";
    this.code = code;
  }
}

export const IPC_MAX_FRAME_BYTES = 64 * 1024 * 1024;

export async function readExact(
  reader: ByteReader,
  n: number,
  buf: { cur: Uint8Array },
): Promise<Uint8Array> {
  while (buf.cur.length < n) {
    const { done, value } = await reader.read();
    if (done || !value) throw new IpcFrameError("ipc_eof", "ipc EOF");
    const next = new Uint8Array(buf.cur.length + value.length);
    next.set(buf.cur);
    next.set(value, buf.cur.length);
    buf.cur = next;
  }
  const out = buf.cur.slice(0, n);
  buf.cur = buf.cur.slice(n);
  return out;
}

export async function readFrame(
  reader: ByteReader,
  buf: { cur: Uint8Array },
): Promise<Json> {
  const hdr = await readExact(reader, 4, buf);
  const n = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength).getUint32(
    0,
    false,
  );
  if (n <= 0 || n > IPC_MAX_FRAME_BYTES) throw new IpcFrameError("ipc_bad_size", `ipc bad size ${n}`);
  const data = await readExact(reader, n, buf);
  const text = Buffer.from(data).toString("utf8");
  try {
    return JSON.parse(text) as Json;
  } catch (e) {
    const tip = text.slice(0, 120).replace(/\s+/g, " ");
    const why = e instanceof Error ? e.message : String(e);
    throw new IpcFrameError("ipc_bad_json", `ipc JSON parse failed (${why}) near: ${tip}`);
  }
}

/** Sink for framed IPC. Only ever receives whole Buffer frames (never string). */
type WritableSink = {
  write: (data: Uint8Array) => number | boolean | Promise<number | void> | void;
};

/**
 * Hand one whole frame to the sink exactly once.
 *
 * Bun's FileSink (subprocess stdin) and BunFile (Bun.stdout) always take
 * ownership of the entire chunk and buffer what the pipe cannot take yet.
 * Their return value is a progress count, not "bytes of this chunk accepted":
 * Bun < 1.4 resolves the Promise for a large pending write with only the bytes
 * flushed so far, and sync writes may report a cumulative total. Re-writing
 * the "rest" duplicates bytes and corrupts every later frame, so never retry
 * a slice — just wait for backpressure.
 */
async function writeFrameOnce(sink: WritableSink, frame: Buffer): Promise<void> {
  const result = sink.write(frame);
  if (result && typeof (result as Promise<unknown>).then === "function") {
    await (result as Promise<number | void>);
  }
}

/**
 * Serializes framed writes so concurrent send() callers cannot interleave
 * bytes on a pipe (which breaks length-prefix framing).
 */
export class FramedWriter {
  private chain: Promise<void> = Promise.resolve();
  private readonly sink: WritableSink;

  constructor(sink: WritableSink) {
    this.sink = sink;
  }

  /** Enqueue a frame; returns a promise that settles when that frame is written. */
  send(obj: unknown): Promise<void> {
    const frame = encodeFrame(obj);
    const done = this.chain.then(() => writeFrameOnce(this.sink, frame));
    // Keep the chain alive after failures so later messages still flow.
    this.chain = done.catch(() => undefined);
    return done;
  }

  /** Fire-and-forget (errors swallowed into the chain). */
  sendFire(obj: unknown): void {
    void this.send(obj).catch(() => undefined);
  }
}
