/**
 * 1.27 — one bot delete path (MCP and web both clean up spend, tasks, grants…)
 * and day/week caps that reset at midnight America/New_York (configurable).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { _resetBotsStoreForTests, createBot, getBot } from "../../src/bots";
import * as spend from "../../src/bot_spend";
import { _resetBotTasksForTests, addBotTask, listBotTasks } from "../../src/bot_tasks";
import { _resetOperatorReadGrantsForTests, grantOperatorChatRead, listOperatorReadGrants } from "../../src/bot_chat_read";
import { deleteBotFully } from "../../src/bot_delete";
import { buildHomebaseTools } from "../../src/homebase_tools";

const SRC = join(import.meta.dir, "../../src");

beforeEach(() => {
  _resetBotsStoreForTests();
  _resetBotTasksForTests();
  _resetOperatorReadGrantsForTests();
  spend._resetBotSpendForTests();
  delete process.env.HOMEBASE_SPEND_TZ;
});
afterEach(() => {
  delete process.env.HOMEBASE_SPEND_TZ;
});

describe("shared bot delete", () => {
  test("deleteBotFully removes the spend record, tasks and operator read grant", async () => {
    const bot = await createBot({ name: "qa-cleanup" });
    spend.setBotSpendCap(bot.id, { period: "day", maxTurns: 5 });
    spend.beginBotTurn(bot.id, "c1");
    addBotTask(bot.id, { title: "x" });
    grantOperatorChatRead(bot.id);
    await deleteBotFully(bot.id);
    expect(getBot(bot.id)).toBeFalsy();
    expect(spend.getBotSpendCap(bot.id)).toBeNull();
    expect(spend.getBotSpend(bot.id).usage).toMatchObject({ tokens: 0, turns: 0 });
    expect(listBotTasks(bot.id, { includeClosed: true })).toEqual([]);
    expect(listOperatorReadGrants().some((g) => g.botId === bot.id)).toBe(false);
  });

  test("the MCP tool and the web route both use the shared path", async () => {
    const tools = readFileSync(join(SRC, "homebase_tools.ts"), "utf8");
    const app = readFileSync(join(SRC, "app.ts"), "utf8");
    expect(tools).toContain("return jsonBot(await deleteBotFully(String(args.botId");
    expect(app).toContain('return c.json(await deleteBotFully(c.req.param("botId")))');
    const bot = await createBot({ name: "Mcpdel" });
    spend.setBotSpendCap(bot.id, { period: "day", maxTokens: 50_000 });
    const t = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp") as unknown as Record<string, { execute: (a: unknown) => Promise<unknown> }>;
    expect(t.homebase_bot_delete).toBeDefined();
    await t.homebase_bot_delete!.execute({ botId: bot.id });
    expect(getBot(bot.id)).toBeFalsy();
    expect(spend.getBotSpendCap(bot.id)).toBeNull();
  });
});

describe("spend windows in America/New_York", () => {
  test("default zone is ET: 11:30 PM ET is still the same day, 12:30 AM ET is the next", () => {
    expect(spend.spendTimeZone()).toBe("America/New_York");
    // 2026-12-05 04:30 UTC = Dec 4, 11:30 PM EST
    expect(spend.spendWindow("day", Date.UTC(2026, 11, 5, 4, 30))).toBe("2026-12-04");
    // 2026-12-05 05:30 UTC = Dec 5, 12:30 AM EST
    expect(spend.spendWindow("day", Date.UTC(2026, 11, 5, 5, 30))).toBe("2026-12-05");
  });

  test("week resets Monday 12 AM ET, not UTC", () => {
    // Mon Dec 7 2026 02:00 UTC = Sun Dec 6, 9 PM EST → still week 49
    expect(spend.spendWindow("week", Date.UTC(2026, 11, 7, 2))).toBe("2026-W49");
    expect(spend.spendWindow("week", Date.UTC(2026, 11, 7, 6))).toBe("2026-W50");
  });

  test("daylight saving time is handled (EDT, UTC-4)", () => {
    // 2026-07-01 03:30 UTC = June 30, 11:30 PM EDT
    expect(spend.spendWindow("day", Date.UTC(2026, 6, 1, 3, 30))).toBe("2026-06-30");
    expect(spend.spendWindow("month", Date.UTC(2026, 6, 1, 3, 30))).toBe("2026-06");
  });

  test("configurable with HOMEBASE_SPEND_TZ; an invalid zone falls back to ET", () => {
    process.env.HOMEBASE_SPEND_TZ = "UTC";
    expect(spend.spendWindow("day", Date.UTC(2026, 11, 5, 4, 30))).toBe("2026-12-05");
    process.env.HOMEBASE_SPEND_TZ = "Not/AZone";
    expect(spend.spendTimeZone()).toBe("America/New_York");
  });

  test("usage carries over until ET midnight", () => {
    spend.setBotSpendCap("b1", { period: "day", maxTurns: 1 });
    const lateEt = Date.UTC(2026, 11, 5, 4, 0); // Dec 4, 11 PM EST
    expect(spend.beginBotTurn("b1", "c1", lateEt).allowed).toBe(true);
    expect(spend.beginBotTurn("b1", "c1", lateEt + 30 * 60_000).allowed).toBe(false); // 11:30 PM ET, same day
    expect(spend.beginBotTurn("b1", "c1", lateEt + 90 * 60_000).allowed).toBe(true); // 12:30 AM ET, new day
  });
});
