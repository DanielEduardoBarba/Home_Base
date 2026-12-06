/** 1.27 — the reasoning-depth dial applies outside rooms (solo chats, routines, MCP, workers) with the room mapping. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { _resetBotsStoreForTests, createBot, setBotsSettings } from "../../src/bots";
import { pickDepthModelParams } from "../../src/bot_levels";
import { _setModelCatalogForTests, resolveBotModelParams } from "../../src/bot_team";
import { resolveBotRunModelParams } from "../../src/cursor";

const catalog = [
  { id: "gpt-x", parameters: [{ id: "effort", values: ["low", "medium", "high", "max"].map((value) => ({ value })) }] },
  { id: "plain-model", parameters: [{ id: "context", values: [{ value: "200k" }] }] },
];

describe("effort dial outside rooms", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _setModelCatalogForTests(catalog);
  });
  afterEach(() => _setModelCatalogForTests(null));

  test("a bot's solo run gets the same effort per level as the room mapping (levels 1..5)", async () => {
    const bot = await createBot({ name: "Soloist" });
    const expected: Record<number, string> = { 1: "low", 2: "medium", 3: "high", 4: "high", 5: "max" };
    for (const level of [1, 2, 3, 4, 5]) {
      setBotsSettings({ reasoningDepth: level });
      const solo = await resolveBotRunModelParams(bot.projectId, "gpt-x", undefined);
      expect(solo).toEqual([{ id: "effort", value: expected[level]! }]);
      // identical to what rooms use
      expect(solo).toEqual(await resolveBotModelParams("gpt-x"));
      expect(solo).toEqual(pickDepthModelParams(catalog[0]!.parameters, level));
    }
  });

  test("a parameter the caller already chose wins; the dial never overrides an explicit pick", async () => {
    const bot = await createBot({ name: "Picker" });
    setBotsSettings({ reasoningDepth: 5 });
    const chosen = [{ id: "effort", value: "low" }];
    expect(await resolveBotRunModelParams(bot.projectId, "gpt-x", chosen)).toEqual(chosen);
  });

  test("non-bot projects, auto, unknown models and models without an effort parameter run as they are", async () => {
    const bot = await createBot({ name: "Plain" });
    setBotsSettings({ reasoningDepth: 5 });
    expect(await resolveBotRunModelParams("some-other-project", "gpt-x", undefined)).toBeUndefined();
    expect(await resolveBotRunModelParams(bot.projectId, "auto", undefined)).toBeUndefined();
    expect(await resolveBotRunModelParams(bot.projectId, "not-in-catalog", undefined)).toBeUndefined();
    expect(await resolveBotRunModelParams(bot.projectId, "plain-model", undefined)).toBeUndefined();
  });

  test("wiring: the single run funnel applies it, so solo chats, routines, triggers, MCP starts and workers all get it", () => {
    const src = readFileSync(join(import.meta.dir, "../../src/cursor.ts"), "utf8");
    expect(src).toContain("opts.modelParams = await resolveBotRunModelParams(projectId, opts.model, opts.modelParams);");
    const i = src.indexOf("opts.modelParams = await resolveBotRunModelParams");
    const head = src.slice(src.lastIndexOf("async function startRun(", i), i);
    expect(head).toContain("cursorConfigured()");
    // worker + MCP paths already pass the same resolver explicitly
    const workers = readFileSync(join(import.meta.dir, "../../src/bot_workers.ts"), "utf8");
    expect(workers.match(/resolveBotModelParams\(model\)/g)?.length).toBe(2);
  });
});
