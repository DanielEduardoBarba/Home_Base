/**
 * 1.27 — operator-only QA tools: bot_chat_read and models_list (read-only),
 * room_post (one write, only into an allowlisted QA room).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests, createBot, createBotGroup, getBot, updateBot } from "../../src/bots";
import { buildHomebaseTools, SEATMATE_DENIED_BOT_TOOLS } from "../../src/homebase_tools";
import { _resetOperatorReadGrantsForTests, grantOperatorChatRead, readBotChatForOperator, revokeOperatorChatRead } from "../../src/bot_chat_read";
import { qaRoomAllowlist, roomOperatorPost } from "../../src/bot_team";
import { getWorkspace } from "../../src/cursor";

const saved = process.env.HOMEBASE_QA_ROOM_IDS;
beforeEach(() => {
  _resetBotsStoreForTests();
  _resetOperatorReadGrantsForTests();
});
afterEach(() => {
  if (saved === undefined) delete process.env.HOMEBASE_QA_ROOM_IDS;
  else process.env.HOMEBASE_QA_ROOM_IDS = saved;
});

describe("operator QA tools", () => {
  test("operator MCP has all three; seats get none of the write/read-anyone ones", async () => {
    const op = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    expect(op.homebase_bot_chat_read).toBeDefined();
    expect(op.homebase_models_list).toBeDefined();
    expect(op.homebase_room_post).toBeDefined();
    const ro = buildHomebaseTools("operator", true, { chatId: "c" }, "mcp");
    expect(ro.homebase_room_post).toBeUndefined(); // the write is not in read-only mode
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_chat_read");
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_room_post");
    const bot = await createBot({ name: "Seat" });
    const seat = buildHomebaseTools(bot.projectId, false, { chatId: "c" }, "cursor");
    expect(seat.homebase_bot_chat_read).toBeUndefined();
    expect(seat.homebase_room_post).toBeUndefined();
  });

  test("bot_chat_read returns the newest messages, clipped to the limit, for a bot or a room", async () => {
    const bot = await createBot({ name: "qa-reader", isTest: true });
    const tab = getWorkspace(bot.projectId).tabs.find((t) => t.id === bot.primaryChatId)!;
    for (let i = 0; i < 5; i++) tab.messages.push({ id: `m${i}`, role: i % 2 ? "assistant" : "user", text: `msg ${i}`, at: i } as never);
    const r = readBotChatForOperator({ botId: bot.id, limit: 2 });
    expect(r.total).toBeGreaterThanOrEqual(5);
    expect(r.messages.map((m) => m.text)).toEqual(["msg 3", "msg 4"]);
    expect(() => readBotChatForOperator({ botId: "nope" })).toThrow(/bot not found/);
    const other = await createBot({ name: "QA Tester Two", isTest: true });
    const g = await createBotGroup({ name: "QA room", botIds: [bot.id, other.id] });
    expect(readBotChatForOperator({ groupId: g.id }).chatId).toBe(g.chatId);
    const tools = buildHomebaseTools("operator", true, { chatId: "c" }, "mcp");
    const out = JSON.parse(String(await tools.homebase_bot_chat_read!.execute({ botId: bot.id, limit: 1 })));
    expect(out.messages[0].text).toBe("msg 4");
  });

  test("models_list is read-only and reports the Bots default model", async () => {
    const tools = buildHomebaseTools("operator", true, { chatId: "c" }, "mcp");
    const out = JSON.parse(String(await tools.homebase_models_list!.execute({})));
    expect(out.botsDefaultModel).toBe("auto");
    expect(Array.isArray(out.models)).toBe(true);
  });

  test("room_post refuses every room unless it is the allowlisted QA room", async () => {
    const a = await createBot({ name: "Ann" });
    const b = await createBot({ name: "Ben" });
    const qa = await createBotGroup({ name: "QA test room", botIds: [a.id, b.id] });
    const real = await createBotGroup({ name: "Development Team", botIds: [a.id, b.id] });
    delete process.env.HOMEBASE_QA_ROOM_IDS;
    expect(qaRoomAllowlist()).toEqual([]);
    await expect(roomOperatorPost(qa.id, "hi")).rejects.toThrow(/room_post is off/);
    process.env.HOMEBASE_QA_ROOM_IDS = ` ${qa.id} , other `;
    expect(qaRoomAllowlist()).toEqual([qa.id, "other"]);
    await expect(roomOperatorPost(real.id, "hi")).rejects.toThrow(/not one of them/);
    await expect(roomOperatorPost(qa.id, "   ")).rejects.toThrow(/text required/);
    const tools = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    const refused = JSON.parse(String(await tools.homebase_room_post!.execute({ groupId: real.id, text: "hello" })));
    expect(refused.ok).toBe(false);
  });
});

describe("bot_chat_read scope (isTest flag or one-at-a-time grants, cross-side block)", () => {
  test("refuses a normal bot until granted; revoke refuses again", async () => {
    const dev = await createBot({ name: "DevCon1 Developer" });
    expect(() => readBotChatForOperator({ botId: dev.id })).toThrow(/not a test bot/);
    grantOperatorChatRead(dev.id);
    expect(readBotChatForOperator({ botId: dev.id }).chatId).toBe(dev.primaryChatId);
    revokeOperatorChatRead(dev.id);
    expect(() => readBotChatForOperator({ botId: dev.id })).toThrow(/no operator read grant/);
  });

  test("personal-side bots: never by name, grant needs the cross-side confirm", async () => {
    const home = await createBot({ name: "qa-Home Finance", side: "personal" } as never);
    expect(() => readBotChatForOperator({ botId: home.id })).toThrow(/personal bot/);
    expect(() => grantOperatorChatRead(home.id)).toThrow(/confirmCrossSide/);
    grantOperatorChatRead(home.id, { confirmCrossSide: true });
    expect(readBotChatForOperator({ botId: home.id }).chatId).toBe(home.primaryChatId);
  });

  test("a room is readable only when every member is", async () => {
    const qa = await createBot({ name: "qa-alpha", isTest: true });
    const dev = await createBot({ name: "Manny" });
    const g = await createBotGroup({ name: "Mixed", botIds: [qa.id, dev.id] });
    expect(() => readBotChatForOperator({ groupId: g.id })).toThrow(/room not readable/);
    grantOperatorChatRead(dev.id);
    expect(readBotChatForOperator({ groupId: g.id }).chatId).toBe(g.chatId);
  });

  test("the MCP tool reports the refusal, and there is no MCP grant tool", async () => {
    const dev = await createBot({ name: "Ops Bot" });
    const tools = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    const out = JSON.parse(String(await tools.homebase_bot_chat_read!.execute({ botId: dev.id })));
    expect(out.ok).toBe(false);
    expect(out.error).toContain("no operator read grant");
    expect(Object.keys(tools).some((n) => /operator_read|chat_read_grant/.test(n))).toBe(false);
  });
});

describe("test-bot flag is not the name and can't be set after creation", () => {
  test("a qa-* name alone gives no read access", async () => {
    const fake = await createBot({ name: "qa-looks-official" });
    expect(() => readBotChatForOperator({ botId: fake.id })).toThrow(/not a test bot/);
    const mgr = await createBot({ name: "QA Manager" });
    expect(() => readBotChatForOperator({ botId: mgr.id })).toThrow(/not a test bot/);
  });

  test("renaming (even via the operator MCP) can't make a real bot readable", async () => {
    const real = await createBot({ name: "Real Bot" });
    const tools = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    await tools.homebase_bot_update!.execute({ botId: real.id, name: "qa-real" });
    expect(getBot(real.id)!.name).toBe("qa-real");
    expect(() => readBotChatForOperator({ botId: real.id })).toThrow(/not a test bot/);
  });

  test("no update path sets or clears isTest; only creation does", async () => {
    const real = await createBot({ name: "Plain" });
    const tools = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    await tools.homebase_bot_update!.execute({ botId: real.id, isTest: true });
    expect(getBot(real.id)!.isTest).toBeUndefined();
    updateBot(real.id, { isTest: true } as never);
    expect(getBot(real.id)!.isTest).toBeUndefined();
    const qa = await createBot({ name: "Probe", isTest: true });
    updateBot(qa.id, { name: "Renamed", isTest: false } as never);
    expect(getBot(qa.id)!.isTest).toBe(true);
    expect(readBotChatForOperator({ botId: qa.id }).chatId).toBe(qa.primaryChatId);
  });

  test("isTest is only offered on the operator create tool; a seat can't create bots", async () => {
    const tools = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    const out = JSON.parse(String(await tools.homebase_bot_create!.execute({ name: "Made-by-MCP", isTest: true })));
    expect(out.bot.isTest).toBe(true);
    const plain = JSON.parse(String(await tools.homebase_bot_create!.execute({ name: "Made-plain" })));
    expect(plain.bot.isTest).toBeUndefined();
    const seatBot = await createBot({ name: "Seatie" });
    const seat = buildHomebaseTools(seatBot.projectId, false, { chatId: "c" }, "cursor");
    expect(seat.homebase_bot_create).toBeUndefined();
  });

  test("a test bot can't be personal-side, and flipping a test bot to personal needs the cross-side grant", async () => {
    await expect(createBot({ name: "Bad", isTest: true, side: "personal" } as never)).rejects.toThrow(/personal/);
    const qa = await createBot({ name: "Flip", isTest: true });
    updateBot(qa.id, { side: "personal" });
    expect(() => readBotChatForOperator({ botId: qa.id })).toThrow(/personal bot/);
  });
});
