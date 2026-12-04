import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Use the bunfig preload RUNTIME_DIR — do not fight config's frozen path by
 * setting HOMEBASE_RUNTIME after preload. Persist messages through the real
 * save path so suite order cannot clobber in-memory-only injections.
 */
const { RUNTIME_DIR, ensureRuntimeDirs } = await import("../../src/config");
ensureRuntimeDirs();

const {
  createChat,
  clearChatHistory,
  getWorkspace,
  saveChatWorkspace,
} = await import("../../src/cursor");
const {
  CLEAR_BOT_MESSAGES_WORD,
  clearBotMessages,
  previewClearBotMessages,
} = await import("../../src/bot_chat_clear");
const bots = await import("../../src/bots");

const BOT_ID = "bot-clear-test";
const PROJECT_ID = "hb-bot-clear-test";

function seedBotStore() {
  ensureRuntimeDirs();
  mkdirSync(join(RUNTIME_DIR, "chats"), { recursive: true });
  const chat = createChat(PROJECT_ID, { title: "Manny", origin: "agent" });
  const ws = getWorkspace(PROJECT_ID);
  const tab = ws.tabs.find((t) => t.id === chat.id)!;
  tab.messages = [
    { id: "m1", role: "user", text: "hi" },
    { id: "m2", role: "assistant", text: "hello" },
  ];
  // Persist via the real save path so disk + memory stay aligned across suites.
  saveChatWorkspace(PROJECT_ID, { now: true });

  writeFileSync(
    join(RUNTIME_DIR, "bots.json"),
    JSON.stringify({
      version: 1,
      defaultModel: "auto",
      levelsMigratedV1252: true,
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
          projectId: PROJECT_ID,
          workspacePath: join(RUNTIME_DIR, "ws-clear-test"),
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
  ensureRuntimeDirs();
  mkdirSync(join(RUNTIME_DIR, "chats"), { recursive: true });
});

afterEach(() => {
  // Leave preload RUNTIME_DIR intact for other suites; only drop our project chat.
  try {
    const { purgeProjectWorkspace } = require("../../src/cursor") as typeof import("../../src/cursor");
    purgeProjectWorkspace(PROJECT_ID);
  } catch {
    /* ignore */
  }
  try {
    bots._resetBotsStoreForTests();
  } catch {
    /* ignore */
  }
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
    saveChatWorkspace("hb-hist-1", { now: true });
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
    // Re-load from disk so we are not relying on a stale in-memory mutation.
    const tab = getWorkspace(PROJECT_ID).tabs.find((t) => t.id === chatId)!;
    expect(tab.messages.length).toBeGreaterThanOrEqual(2);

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
    expect(getWorkspace(PROJECT_ID).tabs.find((t) => t.id === chatId)?.messages).toEqual(
      [],
    );
  });
});
