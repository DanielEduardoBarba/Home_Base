import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _resetBotsStoreForTests,
  createBot,
  updateBot,
} from "../../src/bots";
import { buildHomebaseTools } from "../../src/homebase_tools";

function browserToolNames(tools: Record<string, unknown>): string[] {
  return Object.keys(tools)
    .filter((n) => n.startsWith("homebase_browser_"))
    .sort();
}

function visionToolNames(tools: Record<string, unknown>): string[] {
  return Object.keys(tools)
    .filter((n) => n.startsWith("homebase_vision_"))
    .sort();
}

describe("bot skill gates on buildHomebaseTools", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
  });

  afterEach(() => {
    _resetBotsStoreForTests();
  });

  test("skills.browser=false strips every homebase_browser_* tool", async () => {
    const bot = await createBot({
      name: "NoBrowser",
      skills: { browser: false, vision: false },
    });
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    expect(browserToolNames(tools)).toEqual([]);
    expect(tools.homebase_browser_release).toBeUndefined();
    expect(tools.homebase_browser_status).toBeUndefined();
  });

  test("skills.browser=true keeps browser tools; vision absent unless opted in", async () => {
    const bot = await createBot({
      name: "BrowserOnly",
      skills: { browser: true, vision: false },
    });
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    expect(browserToolNames(tools).length).toBeGreaterThan(0);
    expect(tools.homebase_browser_observe).toBeDefined();
    expect(tools.homebase_browser_release).toBeDefined();
    expect(visionToolNames(tools)).toEqual([]);
  });

  test("skills.vision=true keeps vision tools", async () => {
    const bot = await createBot({
      name: "VisionBot",
      skills: { browser: true, vision: true },
    });
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    expect(visionToolNames(tools).length).toBeGreaterThan(0);
    expect(tools.homebase_vision_screenshot).toBeDefined();
    expect(tools.homebase_vision_status).toBeDefined();
  });

  test("non-bot project is unaffected by skill gating", async () => {
    const bot = await createBot({
      name: "Gated",
      skills: { browser: false, vision: false },
    });
    // Confirm the bot itself is gated…
    expect(
      browserToolNames(buildHomebaseTools(bot.projectId, false, {}, "cursor")),
    ).toEqual([]);
    // …but a normal Agent project still gets browser/vision tool defs.
    const normal = buildHomebaseTools("homebase", false, {}, "cursor");
    expect(browserToolNames(normal).length).toBeGreaterThan(0);
    expect(visionToolNames(normal).length).toBeGreaterThan(0);

    // MCP surface also unchanged (not a seatmate project).
    const mcp = buildHomebaseTools("", false, {}, "mcp");
    expect(browserToolNames(mcp).length).toBeGreaterThan(0);

    await updateBot(bot.id, { skills: { browser: true, vision: false } });
    expect(
      browserToolNames(buildHomebaseTools(bot.projectId, false, {}, "cursor"))
        .length,
    ).toBeGreaterThan(0);
  });
});
