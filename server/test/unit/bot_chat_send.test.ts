/**
 * botChatSend must surface start failures (no model, no key, spawn, hook refused)
 * instead of returning "started", and record a scrubbed reason in the chat
 * so bot_chat_read can see it.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _resetBotsStoreForTests,
  _setStartCursorRunForTests,
  botChatSend,
  createBot,
} from "../../src/bots";
import { _resetOperatorReadGrantsForTests, readBotChatForOperator } from "../../src/bot_chat_read";

const LEAK = "sk-abcdefghijklmnopqrstuvwx";

afterEach(() => {
  _setStartCursorRunForTests(null);
});

beforeEach(() => {
  _resetBotsStoreForTests();
  _resetOperatorReadGrantsForTests();
  _setStartCursorRunForTests(null);
});

async function qaBot() {
  return createBot({ name: "qa-chat-send", isTest: true });
}

describe("botChatSend start failures", () => {
  test.each([
    ["no key", "Cursor API key not set — add it in Settings or onboarding"],
    ["no model", "No model is configured"],
    ["worker spawn", "worker spawn failed: cannot exec cursor-agent"],
    ["BOT_HOOK_REFUSED", `BOT_HOOK_REFUSED: bot run not started, the approval hook is not registered (${LEAK})`],
  ])("%s is returned as status error, recorded in the chat, and secrets are scrubbed", async (_label, raw) => {
    const bot = await qaBot();
    _setStartCursorRunForTests(async (_projectId, opts) => {
      const cb = opts.onStartResult as ((r: { ok: boolean; error?: string }) => void) | undefined;
      cb?.({ ok: false, error: raw });
    });
    const res = await botChatSend({ botId: bot.id, prompt: "hello" });
    expect(res.ok).toBe(false);
    expect(res.status).toBe("error");
    expect(res.error).toBeTruthy();
    expect(res.error).not.toContain(LEAK);
    if (raw.includes(LEAK)) expect(res.error).toContain("[redacted]");
    else expect(res.error).toContain(raw.slice(0, 20));

    const chat = readBotChatForOperator({ botId: bot.id, limit: 20 });
    const hit = chat.messages.find((m) => m.role === "system" && m.note === "error");
    expect(hit).toBeDefined();
    expect(hit!.text).not.toContain(LEAK);
    expect(hit!.text).toBe(res.error!);
  });

  test("a successful start still returns started and does not wait for the turn to finish", async () => {
    const bot = await qaBot();
    let finished = false;
    _setStartCursorRunForTests(async (_projectId, opts) => {
      const cb = opts.onStartResult as ((r: { ok: boolean }) => void) | undefined;
      cb?.({ ok: true });
      await new Promise((r) => setTimeout(r, 200));
      finished = true;
    });
    const res = await botChatSend({ botId: bot.id, prompt: "hello" });
    expect(res.status).toBe("started");
    expect(res.ok).toBe(true);
    expect(finished).toBe(false);
  });
});
