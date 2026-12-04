import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const runtime = join(import.meta.dir, "..", "..", "..", ".runtime-test-bot-clear");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_HOME = runtime;

mkdirSync(join(runtime, "chats"), { recursive: true });

const { createChat, clearChatHistory, getWorkspace } = await import("../../src/cursor");
const {
  CLEAR_BOT_MESSAGES_WORD,
  clearBotMessages,
  previewClearBotMessages,
} = await import("../../src/bot_chat_clear");
const bots = await import("../../src/bots");

const BOT_ID = "bot-clear-test";

function seedBotStore() {
  const chat = createChat("hb-bot-clear-test", { title: "Manny", origin: "agent" });
  // Put a couple messages on the tab.
  const ws = getWorkspace("hb-bot-clear-test");
  const tab = ws.tabs.find((t) => t.id === chat.id)!;
  tab.messages = [
    { id: "m1", role: "user", text: "hi" },
    { id: "m2", role: "assistant", text: "hello" },
  ];
  // Persist via another create + clearHistory path: rewrite workspace by clearing then re-adding is hard;
  // clearChatHistory / getWorkspace use loadWorkspace which already has messages if we save.
  // Use clearChatHistory's sibling: write bots.json pointing at this chat, then save via clearChatHistory reverse.
  // Easiest: call clearChatHistory after manually mutating — but need saveWorkspace.
  // createChat already saved empty; mutate through clearChatHistory after injecting via reset pattern.
  writeFileSync(
    join(runtime, "bots.json"),
    JSON.stringify({
      version: 1,
      defaultModel: "auto",
      sections: [],
      bots: [
        {
          id: BOT_ID,
          name: "Manny",
          slug: "clear-test",
          color: "#2F6FED",
          avatar: "M",
          instructions: "",
          pinned: false,
          hidden: false,
          projectId: "hb-bot-clear-test",
          workspacePath: join(runtime, "ws"),
          primaryChatId: chat.id,
          skills: {},
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      groups: [],
      sharedMemory: [],
      memoryByBotId: {},
    }),
  );
  return chat.id;
}

beforeEach(() => {
  mkdirSync(join(runtime, "chats"), { recursive: true });
});

afterEach(() => {
  try {
    rmSync(runtime, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  mkdirSync(join(runtime, "chats"), { recursive: true });
});

describe("clearChatHistory", () => {
  test("keeps the tab and wipes messages", () => {
    const chat = createChat("hb-hist-1", { title: "t", origin: "agent" });
    const ws = getWorkspace("hb-hist-1");
    const tab = ws.tabs.find((t) => t.id === chat.id)!;
    tab.messages.push(
      { id: "a", role: "user", text: "one" },
      { id: "b", role: "assistant", text: "two" },
    );
    // Persist by clearing with 0 then... clearChatHistory reads loadWorkspace which is in-memory.
    const r = clearChatHistory("hb-hist-1", chat.id);
    expect(r.found).toBe(true);
    expect(r.messagesCleared).toBe(2);
    const after = getWorkspace("hb-hist-1");
    expect(after.tabs).toHaveLength(1);
    expect(after.tabs[0]!.id).toBe(chat.id);
    expect(after.tabs[0]!.messages).toEqual([]);
  });
});

describe("clearBotMessages", () => {
  test("requires the confirm word and keeps bots.json", async () => {
    const chatId = seedBotStore();
    // Inject messages into the in-memory workspace.
    const tab = getWorkspace("hb-bot-clear-test").tabs.find((t) => t.id === chatId)!;
    tab.messages = [
      { id: "m1", role: "user", text: "hi" },
      { id: "m2", role: "assistant", text: "yo" },
    ];

    const pv = previewClearBotMessages();
    expect(pv.willClear).toBeGreaterThanOrEqual(1);
    expect(pv.messages).toBeGreaterThanOrEqual(2);

    expect(() =>
      clearBotMessages({ expectedCount: pv.willClear, confirm: "nope" }),
    ).toThrow(CLEAR_BOT_MESSAGES_WORD);

    const r = clearBotMessages({
      expectedCount: pv.willClear,
      confirm: CLEAR_BOT_MESSAGES_WORD,
    });
    expect(r.ok).toBe(true);
    expect(r.botsKept).toBe(true);
    expect(r.groupsKept).toBe(true);
    expect(r.cleared).toBeGreaterThanOrEqual(1);

    const roster = bots.listBotRoster({ includeHidden: true });
    expect(roster.bots.some((b) => b.id === BOT_ID)).toBe(true);
    expect(getWorkspace("hb-bot-clear-test").tabs.find((t) => t.id === chatId)?.messages).toEqual(
      [],
    );
  });
});
