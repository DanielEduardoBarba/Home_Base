/**
 * Chat turns survive a dying SDK worker, retry transient failures only when
 * that cannot repeat side effects, close their worker processes, and report
 * every failure with its source, concrete reason and a ref id.
 *
 * Reproduces the reported phone case: "Can you see this image" + screenshot,
 * the worker pipe breaks within seconds, and the chat used to show
 * "Agent stream interrupted (connection error)" titled "Cursor error".
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _setAgentFactoryForTests,
  cancelRun,
  getLastCursorRunError,
  getWorkspace,
  purgeProjectWorkspace,
  startCursorRun,
  subscribeCursor,
} from "../../src/cursor";
import { describeSdkWorkerFailure, SDK_WORKER_HANDLE, SdkWorkerError } from "../../src/cursor_sdk_host";

const PROJECT = "chat-reliability-test";
const CHAT = "c-reliability";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").toString("base64");

const saved = {
  key: process.env.CURSOR_API_KEY,
  base: process.env.HOMEBASE_CHAT_RETRY_BASE_MS,
  max: process.env.HOMEBASE_CHAT_RETRY_MAX,
};

type Ev = Record<string, unknown>;
type SendOpts = { onDelta?: (a: { update: Record<string, unknown> }) => unknown };
type Attempt = (n: number, opts: SendOpts | undefined) => Promise<Record<string, unknown>>;

let events: Ev[] = [];
let stop: () => void = () => undefined;
let agentsMade = 0;
let sends: unknown[] = [];
let closed = 0;

/** Fake worker-backed agent factory: `attempt(n)` decides what send #n does. */
function wire(attempt: Attempt): void {
  _setAgentFactoryForTests(async () => {
    agentsMade++;
    return {
      agent: {
        [SDK_WORKER_HANDLE]: true,
        agentId: "agent-reliability",
        close: async () => {
          closed++;
        },
        send: async (message: unknown, opts?: SendOpts) => {
          sends.push(message);
          const n = sends.length;
          return {
            id: `run-${n}`,
            stream: async function* () {},
            wait: () => attempt(n, opts),
            cancel: async () => undefined,
          };
        },
      } as never,
    };
  });
}

function workerDied(log: string): SdkWorkerError {
  return new SdkWorkerError(
    describeSdkWorkerFailure({ exit: { exitCode: 1, signal: null }, stderrTail: [log] }),
  );
}

async function run(prompt = "Can you see this image"): Promise<void> {
  await startCursorRun(PROJECT, {
    chatId: CHAT,
    prompt,
    images: [{ mimeType: "image/png", data: PNG }],
    model: "composer-2.5",
    mode: "agent",
    quiet: true,
    recursive: false,
  });
  // Worker handles close in the background once the turn settles.
  await new Promise((r) => setTimeout(r, 20));
}

const of = (type: string) => events.filter((e) => e.type === type);

beforeEach(() => {
  process.env.CURSOR_API_KEY = "test-key-not-sent";
  process.env.HOMEBASE_CHAT_RETRY_BASE_MS = "1";
  delete process.env.HOMEBASE_CHAT_RETRY_MAX;
  events = [];
  sends = [];
  agentsMade = 0;
  closed = 0;
  stop = subscribeCursor(PROJECT, (e) => events.push(JSON.parse(JSON.stringify(e)) as Ev));
});

afterEach(() => {
  stop();
  _setAgentFactoryForTests(null);
  try {
    purgeProjectWorkspace(PROJECT);
  } catch {
    /* none */
  }
});

afterAll(() => {
  for (const [k, v] of [
    ["CURSOR_API_KEY", saved.key],
    ["HOMEBASE_CHAT_RETRY_BASE_MS", saved.base],
    ["HOMEBASE_CHAT_RETRY_MAX", saved.max],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("stream interruption", () => {
  test("an image turn whose SDK worker dies before replying is retried on a fresh worker and completes", async () => {
    wire(async (n, opts) => {
      if (n === 1) throw workerDied("error: write EPIPE");
      await opts?.onDelta?.({ update: { type: "text-delta", text: "Yes, I can see the screenshot." } });
      return { status: "finished", result: "Yes, I can see the screenshot." };
    });
    await run();

    expect(sends).toHaveLength(2);
    expect(agentsMade).toBe(2);
    for (const m of sends) expect((m as { images?: unknown[] }).images).toHaveLength(1);
    expect(of("error")).toEqual([]);
    expect(of("status-delta").map((e) => e.text)).toContain("Home Base error — retrying (attempt 2 of 3)…");
    expect(of("done").at(-1)?.status).toBe("finished");
    const tab = getWorkspace(PROJECT).tabs.find((t) => t.id === CHAT)!;
    expect(tab.running).toBe(false);
    expect(tab.messages.some((m) => m.role === "assistant" && /can see the screenshot/.test(m.text || ""))).toBe(true);
    expect(closed).toBe(2);
    expect(of("queued").at(-1)?.position).toBe(0);
  });

  test("a worker that keeps dying ends with an attributed Home Base error, never 'Cursor error'", async () => {
    wire(async () => {
      throw workerDied("TypeError: undefined is not an object (evaluating 'img.data')");
    });
    await run();

    expect(sends).toHaveLength(3);
    const errs = of("error");
    expect(errs.length).toBeGreaterThan(0);
    const last = errs.at(-1)!;
    expect(last).toMatchObject({ source: "homebase", label: "Home Base error", recoverable: true });
    expect(String(last.ref)).toMatch(/^hb-[0-9a-f]{6}$/);
    expect(last.error).toBe(
      `Home Base error: the Cursor SDK worker process exited with code 1; last worker log: ` +
        `"TypeError: undefined is not an object (evaluating 'img.data')"; gave up after 3 attempts. [ref ${last.ref}]`,
    );
    expect(getLastCursorRunError(PROJECT, CHAT)).toBe(String(last.error));
    const all = JSON.stringify(events);
    expect(all).not.toContain("Cursor error");
    expect(all).not.toContain("Agent stream interrupted");
    expect(closed).toBe(3);
    expect(getWorkspace(PROJECT).tabs.find((t) => t.id === CHAT)!.running).toBe(false);
  });

  test("a network drop after output streamed is not retried and names the hop", async () => {
    wire(async (_n, opts) => {
      await opts?.onDelta?.({ update: { type: "text-delta", text: "Looking at it" } });
      throw new Error("read ECONNRESET");
    });
    await run();

    expect(sends).toHaveLength(1);
    const last = of("error").at(-1)!;
    expect(last).toMatchObject({ source: "network", hop: "Home Base → Cursor API" });
    expect(last.error).toBe(`Network error (Home Base → Cursor API): read ECONNRESET. [ref ${last.ref}]`);
  });

  test("Stop during the retry backoff ends the turn without another attempt", async () => {
    process.env.HOMEBASE_CHAT_RETRY_BASE_MS = "5000";
    wire(async () => {
      throw workerDied("error: socket closed");
    });
    const unsub = subscribeCursor(PROJECT, (e) => {
      const ev = e as Ev;
      if (ev.type === "status-delta" && /retrying/.test(String(ev.text))) void cancelRun(PROJECT, CHAT);
    });
    const t0 = Date.now();
    try {
      await run();
    } finally {
      unsub();
    }
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(sends).toHaveLength(1);
    expect(of("done").at(-1)?.status).toBe("cancelled");
    expect(of("error")).toEqual([]);
  });
});

describe("Cursor/model provider failures", () => {
  test("a rate limit before any output is retried with backoff, then succeeds", async () => {
    wire(async (n, opts) => {
      if (n === 1) {
        return { status: "error", error: { message: "Rate limit exceeded", code: "resource_exhausted" } };
      }
      await opts?.onDelta?.({ update: { type: "text-delta", text: "ok" } });
      return { status: "finished" };
    });
    await run("hello");

    expect(sends).toHaveLength(2);
    // A reported run error leaves the worker usable, so it is reused.
    expect(agentsMade).toBe(1);
    expect(of("status-delta").map((e) => e.text)).toContain(
      "Cursor/model provider error — retrying (attempt 2 of 3)…",
    );
    expect(of("error")).toEqual([]);
  });

  test("an auth failure is not retried and carries the HTTP status", async () => {
    wire(async () => {
      throw Object.assign(new Error("Invalid API key"), { name: "AuthenticationError", status: 401 });
    });
    await run("hello");

    expect(sends).toHaveLength(1);
    const last = of("error").at(-1)!;
    expect(last).toMatchObject({ source: "provider", label: "Cursor/model provider error", status: 401 });
    expect(last.error).toBe(
      `Cursor/model provider error: HTTP 401 (API key rejected): Invalid API key. [ref ${last.ref}]`,
    );
  });

  test("HOMEBASE_CHAT_RETRY_MAX=0 turns automatic retries off", async () => {
    process.env.HOMEBASE_CHAT_RETRY_MAX = "0";
    wire(async () => {
      throw workerDied("error: boom");
    });
    await run("hello");
    expect(sends).toHaveLength(1);
    expect(String(of("error").at(-1)?.error)).not.toContain("gave up after");
  });
});
