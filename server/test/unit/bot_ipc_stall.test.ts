/**
 * Bot chats must not hang when the agent stream never produces a token, or
 * when framed IPC fails. Both leave a visible system error and no
 * unhandledRejection.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  _setAgentFactoryForTests,
  botFirstTokenMs,
  getWorkspace,
  purgeProjectWorkspace,
  startCursorRun,
} from "../../src/cursor";

const PROJECT = "hb-bot-ipc-stall";
const CHAT = "c-stall";
const savedKey = process.env.CURSOR_API_KEY;
const savedFirst = process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
const savedStall = process.env.HOMEBASE_BOT_STALL_MS;
const savedRetryBase = process.env.HOMEBASE_CHAT_RETRY_BASE_MS;
process.env.HOMEBASE_CHAT_RETRY_BASE_MS = "1";

function restoreEnv(): void {
  if (savedKey === undefined) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = savedKey;
  if (savedFirst === undefined) delete process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
  else process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = savedFirst;
  if (savedStall === undefined) delete process.env.HOMEBASE_BOT_STALL_MS;
  else process.env.HOMEBASE_BOT_STALL_MS = savedStall;
  _setAgentFactoryForTests(null);
  try {
    purgeProjectWorkspace(PROJECT);
  } catch {
    /* none */
  }
}

afterEach(restoreEnv);
afterAll(() => {
  if (savedRetryBase === undefined) delete process.env.HOMEBASE_CHAT_RETRY_BASE_MS;
  else process.env.HOMEBASE_CHAT_RETRY_BASE_MS = savedRetryBase;
});

const ATTRIBUTED_IPC = /^Home Base error: the link between Home Base and its local Cursor SDK worker process broke/;

function hangRun() {
  let release: () => void = () => undefined;
  const done = new Promise<{ status: string }>((resolve) => {
    release = () => resolve({ status: "cancelled" });
  });
  return {
    id: "run-hang",
    stream: async function* () {},
    wait: () => done,
    cancel: async () => release(),
  };
}

async function trackUnhandled<T>(fn: () => Promise<T>): Promise<{ result: T; unhandled: string[] }> {
  const unhandled: string[] = [];
  const on = (reason: unknown) => {
    unhandled.push(reason instanceof Error ? reason.message : String(reason));
  };
  process.on("unhandledRejection", on);
  try {
    const result = await fn();
    await new Promise((r) => setTimeout(r, 30));
    return { result, unhandled };
  } finally {
    process.off("unhandledRejection", on);
  }
}

describe("bot first-token timeout and IPC errors", () => {
  test("botFirstTokenMs is ~60s for bots and off for other chats", () => {
    delete process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
    expect(botFirstTokenMs("hb-bot-x")).toBe(60_000);
    expect(botFirstTokenMs("homebase")).toBe(0);
    process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "0";
    expect(botFirstTokenMs("hb-bot-x")).toBe(0);
  });

  test("no tokens within the window leaves a visible error and does not hang", async () => {
    process.env.CURSOR_API_KEY = "test-key-not-sent";
    process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "80";
    process.env.HOMEBASE_BOT_STALL_MS = "600000";
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-hang",
        send: async () => hangRun(),
      },
    }));
    const { unhandled } = await trackUnhandled(() =>
      startCursorRun(PROJECT, {
        chatId: CHAT,
        prompt: "hello",
        model: "composer-2.5",
        modelParams: [{ id: "effort", value: "low" }],
        mode: "agent",
        quiet: true,
      }),
    );
    const tab = getWorkspace(PROJECT).tabs.find((t) => t.id === CHAT)!;
    expect(tab.running).toBe(false);
    const note = tab.messages.find((m) => m.role === "system" && m.note === "error");
    expect(note?.text).toContain("No reply arrived");
    expect(note?.text).toMatch(/token/i);
    expect(unhandled).toEqual([]);
  });

  test("an IPC error on send is a visible chat error and not an unhandledRejection", async () => {
    process.env.CURSOR_API_KEY = "test-key-not-sent";
    process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "60000";
    process.env.HOMEBASE_BOT_STALL_MS = "600000";
    let sends = 0;
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-ipc",
        send: async () => {
          sends++;
          throw new Error("ipc bad size 99");
        },
      },
    }));
    const { unhandled } = await trackUnhandled(() =>
      startCursorRun(PROJECT, {
        chatId: CHAT,
        prompt: "hello",
        model: "composer-2.5",
        modelParams: [{ id: "effort", value: "low" }],
        mode: "agent",
        quiet: true,
      }),
    );
    const tab = getWorkspace(PROJECT).tabs.find((t) => t.id === CHAT)!;
    expect(tab.running).toBe(false);
    const note = tab.messages.find((m) => m.role === "system" && m.note === "error");
    // Nothing streamed, so the turn was retried on a fresh worker before giving up.
    expect(sends).toBe(3);
    expect(note?.text).toMatch(ATTRIBUTED_IPC);
    expect(note?.text).toContain("ipc bad size 99");
    expect(note?.text).toContain("gave up after 3 attempts");
    expect(note?.text).toMatch(/\[ref hb-[0-9a-f]{6}\]$/);
    expect(unhandled).toEqual([]);
  });

  test("an IPC error from run.wait is a visible chat error and not an unhandledRejection", async () => {
    process.env.CURSOR_API_KEY = "test-key-not-sent";
    process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "60000";
    process.env.HOMEBASE_BOT_STALL_MS = "600000";
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-wait",
        send: async (_message, opts) => {
          await opts?.onDelta?.({ update: { type: "token-delta", tokens: 1 } });
          return {
            id: "run-wait",
            stream: async function* () {},
            wait: async () => {
              throw new Error("ipc bad size 12");
            },
            cancel: async () => undefined,
          };
        },
      },
    }));
    const { unhandled } = await trackUnhandled(() =>
      startCursorRun(PROJECT, {
        chatId: CHAT,
        prompt: "hello",
        model: "composer-2.5",
        modelParams: [{ id: "effort", value: "low" }],
        mode: "agent",
        quiet: true,
      }),
    );
    const tab = getWorkspace(PROJECT).tabs.find((t) => t.id === CHAT)!;
    expect(tab.running).toBe(false);
    const note = tab.messages.find((m) => m.role === "system" && m.note === "error");
    // A delta already streamed, so the turn is not retried.
    expect(note?.text).toMatch(ATTRIBUTED_IPC);
    expect(note?.text).toContain("ipc bad size 12");
    expect(note?.text).not.toContain("gave up after");
    expect(unhandled).toEqual([]);
  });
});
