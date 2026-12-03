import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-bots-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-bots-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, "[]\n");

import { afterAll, describe, expect, test } from "bun:test";
import {
  _resetBotsStoreForTests,
  addBotMemory,
  buildBotPromptContext,
  createBot,
  deleteBot,
  forgetBotMemory,
  getBot,
  listBotMemory,
  listBotRoster,
  updateBot,
  upsertBotSection,
} from "../../src/bots";
import { MCP_FEATURE_DEFAULTS, MCP_TOOL_FEATURE } from "../../src/homebase_tools";

afterAll(() => {
  try {
    _resetBotsStoreForTests();
  } catch {
    /* ignore */
  }
  rmSync(runtime, { recursive: true, force: true });
  rmSync(botRoot, { recursive: true, force: true });
});

describe("Home Base Bots", () => {
  test("create, list, update, memory, delete", async () => {
    _resetBotsStoreForTests();
    const section = upsertBotSection({ name: "Ops" });
    expect(section.name).toBe("Ops");

    const bot = await createBot({
      name: "Atlas",
      label: "Ops lead",
      instructions: "Prefer short status updates.",
      sectionId: section.id,
    });
    expect(bot.name).toBe("Atlas");
    expect(bot.projectId.startsWith("hb-bot-")).toBe(true);
    expect(bot.primaryChatId.length).toBeGreaterThan(4);
    expect(bot.slug.toLowerCase()).toContain("atlas");

    const roster = listBotRoster();
    expect(roster.bots.some((b) => b.id === bot.id)).toBe(true);
    expect(roster.sections.some((s) => s.id === section.id)).toBe(true);
    expect(roster.root).toBe(botRoot);

    const updated = updateBot(bot.id, { pinned: true, label: "Lead" });
    expect(updated.pinned).toBe(true);
    expect(updated.label).toBe("Lead");

    const mem = addBotMemory({
      botId: bot.id,
      text: "Prefer bullet status",
      kind: "preference",
      source: "human",
    });
    addBotMemory({
      text: "Operator is Dan",
      kind: "fact",
      shared: true,
      source: "human",
    });
    const listed = listBotMemory(bot.id);
    expect(listed.bot.some((m) => m.id === mem.id)).toBe(true);
    expect(listed.shared.some((m) => m.text.includes("Dan"))).toBe(true);

    const ctx = buildBotPromptContext(bot.id);
    expect(ctx).toContain("Atlas");
    expect(ctx).toContain("Prefer bullet status");
    expect(ctx).toContain("Operator is Dan");

    forgetBotMemory({ memoryId: mem.id, botId: bot.id });
    expect(listBotMemory(bot.id).bot.some((m) => m.id === mem.id)).toBe(false);

    deleteBot(bot.id);
    expect(getBot(bot.id)).toBeNull();
  });

  test("MCP feature map includes bot tools", () => {
    expect(MCP_FEATURE_DEFAULTS.bots).toBe(true);
    expect(MCP_TOOL_FEATURE.homebase_bot_list).toBe("bots");
    expect(MCP_TOOL_FEATURE.homebase_bot_chat_send).toBe("bots");
    expect(MCP_TOOL_FEATURE.homebase_bot_memory_add).toBe("bots");
  });
});
