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
  appendBotWorkLog,
  buildBotPromptContext,
  buildGroupPromptContext,
  createBot,
  createBotGroup,
  deleteBot,
  ensureGroupSeat,
  findBotGroupBySeat,
  forgetBotMemory,
  forgetForBot,
  getBot,
  getBotGroup,
  getBotsDefaultModel,
  getBotsSettings,
  getPrimaryBotId,
  listBotMemory,
  listBotRoster,
  looksLikeSecret,
  rememberForBot,
  resolveBotModel,
  resolveGroupLead,
  setBotsDefaultModel,
  setBotsSettings,
  setPrimaryBot,
  updateBot,
  updateBotGroup,
  upsertBotSection,
} from "../../src/bots";
import {
  MCP_FEATURE_DEFAULTS,
  MCP_TOOL_FEATURE,
  SEATMATE_DENIED_BOT_TOOLS,
  buildHomebaseTools,
  CURSOR_ONLY_TOOLS,
} from "../../src/homebase_tools";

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
    expect(MCP_TOOL_FEATURE.homebase_bot_routine_list).toBe("bots");
    expect(MCP_TOOL_FEATURE.homebase_bot_routine_create).toBe("bots");
    expect(MCP_TOOL_FEATURE.homebase_bot_routine_run).toBe("bots");
    expect(MCP_TOOL_FEATURE.homebase_bot_memory_add).toBe("bots");
    expect(MCP_TOOL_FEATURE.homebase_bot_set_run_prefs).toBe("bots");
    expect(CURSOR_ONLY_TOOLS.has("homebase_bot_set_run_prefs")).toBe(true);
  });

  test("resolveBotModel uses bot || botsDefaultModel || auto", async () => {
    _resetBotsStoreForTests();
    expect(getBotsDefaultModel()).toBe("auto");
    expect(resolveBotModel(null)).toBe("auto");

    setBotsDefaultModel("composer-2.5");
    expect(getBotsDefaultModel()).toBe("composer-2.5");
    expect(resolveBotModel({ model: "auto" })).toBe("composer-2.5");
    expect(resolveBotModel({})).toBe("composer-2.5");

    const bot = await createBot({ name: "ModelBot", model: "gpt-5.6" });
    expect(resolveBotModel(bot)).toBe("gpt-5.6");
    updateBot(bot.id, { model: "auto" });
    expect(resolveBotModel(getBot(bot.id))).toBe("composer-2.5");
    setBotsDefaultModel("auto");
  });

  test("group context lists members as separate bots — nobody voices anyone else", async () => {
    _resetBotsStoreForTests();
    const a = await createBot({ name: "Atlas", label: "Lead" });
    const b = await createBot({ name: "Nova", label: "Developer" });
    const group = await createBotGroup({ name: "Pair", botIds: [a.id, b.id] });
    const ctx = buildGroupPromptContext(group.id, b.id);
    expect(ctx).toContain('[Team room: "Pair"]');
    expect(ctx).toContain("each is a separate bot");
    expect(ctx).toContain("- Atlas [lead] — Lead");
    expect(ctx).toContain("- Nova [you] — Developer");
    // The old single-model cast format is gone.
    expect(ctx).not.toContain("SPEAKING FORMAT");
    expect(ctx).not.toContain("**Atlas:**");

    // Lead: room choice > primary bot > first member.
    expect(resolveGroupLead(group)!.id).toBe(a.id);
    setPrimaryBot(b.id);
    expect(resolveGroupLead(getBotGroup(group.id)!)!.id).toBe(b.id);
    updateBotGroup(group.id, { leadBotId: a.id });
    expect(resolveGroupLead(getBotGroup(group.id)!)!.id).toBe(a.id);
    expect(() => updateBotGroup(group.id, { leadBotId: "nope" })).toThrow();
  });

  test("each member gets its own private room session, created once", async () => {
    _resetBotsStoreForTests();
    const a = await createBot({ name: "Atlas" });
    const b = await createBot({ name: "Nova" });
    const group = await createBotGroup({ name: "Pair", botIds: [a.id, b.id] });
    const seatA = await ensureGroupSeat(group.id, a.id);
    const seatB = await ensureGroupSeat(group.id, b.id);
    expect(seatA).not.toBe(seatB);
    expect(seatA).not.toBe(group.chatId);
    expect(await ensureGroupSeat(group.id, a.id)).toBe(seatA);
    expect(findBotGroupBySeat(a.projectId, seatA)).toMatchObject({ botId: a.id });
    expect(findBotGroupBySeat(b.projectId, seatA)).toBeNull();
    expect(findBotGroupBySeat(a.projectId, a.primaryChatId)).toBeNull();

    // Deleting a bot drops its seat (and the group when it falls under 2).
    const c = await createBot({ name: "Vera" });
    const trio = await createBotGroup({ name: "Trio", botIds: [a.id, b.id, c.id] });
    await ensureGroupSeat(trio.id, c.id);
    updateBotGroup(trio.id, { leadBotId: c.id });
    deleteBot(c.id);
    const after = getBotGroup(trio.id)!;
    expect(after.botIds).toEqual([a.id, b.id]);
    expect(after.seats?.[c.id]).toBeUndefined();
    expect(after.leadBotId).toBeNull();
  });

  test("settings: two independent dials that default to 3", async () => {
    _resetBotsStoreForTests();
    expect(getBotsSettings()).toEqual({
      defaultModel: "auto",
      collabLevel: 3,
      reasoningDepth: 3,
      verifyFromDepth3: false,
      aiProvider: "cursor",
    });
    expect(setBotsSettings({ collabLevel: 2 })).toMatchObject({
      collabLevel: 2,
      reasoningDepth: 3,
    });
    expect(setBotsSettings({ reasoningDepth: 4 })).toMatchObject({
      collabLevel: 2,
      reasoningDepth: 4,
    });
    // Out-of-range input clamps; junk leaves the saved value alone.
    expect(setBotsSettings({ collabLevel: 99, reasoningDepth: -4 })).toMatchObject({
      collabLevel: 5,
      reasoningDepth: 1,
    });
    expect(setBotsSettings({ collabLevel: "abc" })).toMatchObject({ collabLevel: 5 });
    const roster = listBotRoster();
    expect(roster.collabLevel).toBe(5);
    expect(roster.reasoningDepth).toBe(1);
  });

  test("one-time levelsMigratedV1252 rewrites stored 5→3 once", async () => {
    const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
    const { RUNTIME_DIR } = await import("../../src/config");
    const path = join(RUNTIME_DIR, "bots.json");
    // Store with prior product default 5/5 and no migration flag.
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        defaultModel: "auto",
        collabLevel: 5,
        reasoningDepth: 5,
        sections: [],
        bots: [],
        groups: [],
        sharedMemory: [],
        memoryByBotId: {},
      }) + "\n",
    );
    // Fresh read triggers migration.
    expect(getBotsSettings()).toEqual({
      defaultModel: "auto",
      collabLevel: 3,
      reasoningDepth: 3,
      verifyFromDepth3: false,
      aiProvider: "cursor",
    });
    expect(existsSync(path)).toBe(true);
    const after = JSON.parse(readFileSync(path, "utf8")) as {
      collabLevel: number;
      reasoningDepth: number;
      levelsMigratedV1252?: boolean;
    };
    expect(after.collabLevel).toBe(3);
    expect(after.reasoningDepth).toBe(3);
    expect(after.levelsMigratedV1252).toBe(true);

    // With the flag set, operator-chosen 5 sticks.
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        defaultModel: "auto",
        collabLevel: 5,
        reasoningDepth: 5,
        levelsMigratedV1252: true,
        sections: [],
        bots: [],
        groups: [],
        sharedMemory: [],
        memoryByBotId: {},
      }) + "\n",
    );
    expect(getBotsSettings()).toEqual({
      defaultModel: "auto",
      collabLevel: 5,
      reasoningDepth: 5,
      verifyFromDepth3: false,
      aiProvider: "cursor",
    });
  });

  test("bot prompt scales with both dials and names the team", async () => {
    _resetBotsStoreForTests();
    const atlas = await createBot({ name: "Atlas", label: "Lead" });
    await createBot({ name: "Nova", label: "Developer" });
    setPrimaryBot(atlas.id);
    setBotsSettings({ collabLevel: 5, reasoningDepth: 5 });

    const max = buildBotPromptContext(atlas.id);
    expect(max).toContain("reasoning depth 5/5: Exhaustive");
    expect(max).toContain("collaboration 5/5: Full crew");
    expect(max).toContain("You are the operator's primary bot");
    expect(max).toContain("- Nova — Developer");
    expect(max).toContain("homebase_bot_remember");
    expect(max).toContain("homebase_team_message");
    expect(max).toContain("homebase_bot_followup");
    expect(max).toContain("double-check pass");
    // Max depth is rigor for real work — a simple question still gets a simple answer,
    // and the bot is told so before any of the rigor.
    expect(max).toContain("Match your effort to the ask");
    expect(max.indexOf("Match your effort to the ask")).toBeLessThan(max.indexOf("Critique your draft"));

    setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const lean = buildBotPromptContext(atlas.id);
    expect(lean).toContain("reasoning depth 1/5: Quick");
    expect(lean).toContain("collaboration 1/5: Solo");
    expect(lean).toContain("Do not message other bots");
    expect(lean).not.toContain("homebase_team_message");
    expect(lean).not.toContain("homebase_bot_followup");
    expect(lean).not.toContain("double-check pass");
    expect(lean.length).toBeLessThan(max.length);

    // Primary sorts first and clears when that bot is deleted.
    expect(listBotRoster().bots[0]!.id).toBe(atlas.id);
    expect(listBotRoster().primaryBotId).toBe(atlas.id);
    deleteBot(atlas.id);
    expect(getPrimaryBotId()).toBeNull();
  });

  test("a bot's own memory: remember, dedupe, forget, refuse secrets", async () => {
    _resetBotsStoreForTests();
    const bot = await createBot({ name: "Atlas" });
    const other = await createBot({ name: "Nova" });

    const rule = rememberForBot({ botId: bot.id, text: "Always open a PR", kind: "rule" });
    expect(rule.kind).toBe("rule");
    expect(rule.source).toBe("chat");
    // Saying the same thing twice does not grow memory.
    expect(rememberForBot({ botId: bot.id, text: "always open a pr", kind: "rule" }).id).toBe(rule.id);
    expect(listBotMemory(bot.id).bot.filter((m) => m.kind === "rule")).toHaveLength(1);

    rememberForBot({ botId: bot.id, text: "Operator is in Toronto", shared: true });
    expect(listBotMemory(other.id).shared.some((m) => m.text.includes("Toronto"))).toBe(true);
    expect(listBotMemory(other.id).bot).toHaveLength(0);

    for (const secret of [
      "the admin password is hunter2!",
      "API key: sk_live_abcdefghijklmnop",
      "card 4242 4242 4242 4242",
      "token = ghp_abcdefghijklmnopqrstuvwx",
    ]) {
      expect(looksLikeSecret(secret)).toBe(true);
      expect(() => rememberForBot({ botId: bot.id, text: secret })).toThrow(/secret/i);
    }
    expect(looksLikeSecret("The deploy token is rotated nightly")).toBe(false);
    expect(looksLikeSecret("Password policy: ask the operator first")).toBe(false);

    // A bot can only forget its own memories.
    expect(forgetForBot({ botId: other.id, memoryId: rule.id }).removed).toBe(false);
    expect(forgetForBot({ botId: bot.id, memoryId: rule.id }).removed).toBe(true);
    expect(listBotMemory(bot.id).bot.some((m) => m.id === rule.id)).toBe(false);
  });

  test("the work log is capped on its own and never pushes out rules", async () => {
    _resetBotsStoreForTests();
    const bot = await createBot({ name: "Atlas" });
    const rule = rememberForBot({ botId: bot.id, text: "Never deploy on Fridays", kind: "rule" });
    for (let i = 0; i < 60; i++) appendBotWorkLog(bot.id, `did thing ${i}`);
    const mem = listBotMemory(bot.id).bot;
    const logs = mem.filter((m) => m.kind === "work_log");
    expect(logs).toHaveLength(40);
    expect(logs[logs.length - 1]!.text).toMatch(/^\d{4}-\d{2}-\d{2}: did thing 59$/);
    expect(logs[0]!.text).toContain("did thing 20");
    expect(mem.some((m) => m.id === rule.id)).toBe(true);
    // Secrets never land in the log either.
    expect(appendBotWorkLog(bot.id, "set password: hunter2!")).toBeNull();

    const ctx = buildBotPromptContext(bot.id);
    expect(ctx).toContain("Never deploy on Fridays");
    expect(ctx).toContain("Your recent work log");
    expect(ctx).toContain("did thing 59");
    // Only the most recent dozen log lines ride along in the prompt.
    expect(ctx).not.toContain("did thing 40");
  });

  test("seatmate Cursor surface strips roster write tools", () => {
    const tools = buildHomebaseTools("hb-bot-atlas", false, {}, "cursor");
    for (const name of SEATMATE_DENIED_BOT_TOOLS) {
      expect(tools[name]).toBeUndefined();
    }
    expect(tools.homebase_bot_list).toBeDefined();
    expect(tools.homebase_bot_set_run_prefs).toBeDefined();
    expect(tools.homebase_bot_chat_send).toBeDefined();

    const normal = buildHomebaseTools("homebase", false, {}, "cursor");
    expect(normal.homebase_bot_update).toBeDefined();
  });

  test("seatmates get teamwork + own-memory tools; nobody else does", () => {
    const seat = buildHomebaseTools("hb-bot-atlas", false, { chatId: "c1" }, "cursor");
    for (const name of [
      "homebase_team_roster",
      "homebase_team_message",
      "homebase_team_post",
      "homebase_bot_remember",
      "homebase_bot_forget",
      "homebase_bot_followup",
      "homebase_bot_followup_cancel",
      "homebase_browser_release",
    ]) {
      expect(seat[name]).toBeDefined();
    }
    // Ask (read-only) mode can still look at the team and keep notes, not act.
    const ask = buildHomebaseTools("hb-bot-atlas", true, { chatId: "c1" }, "cursor");
    expect(ask.homebase_team_roster).toBeDefined();
    expect(ask.homebase_bot_remember).toBeDefined();
    expect(ask.homebase_team_message).toBeUndefined();
    expect(ask.homebase_team_post).toBeUndefined();
    expect(ask.homebase_bot_followup).toBeUndefined();

    const agent = buildHomebaseTools("homebase", false, {}, "cursor");
    const mcp = buildHomebaseTools("", false, {}, "mcp");
    for (const tools of [agent, mcp]) {
      expect(tools.homebase_team_message).toBeUndefined();
      expect(tools.homebase_bot_remember).toBeUndefined();
      expect(tools.homebase_bot_followup).toBeUndefined();
    }
    expect(MCP_TOOL_FEATURE.homebase_browser_release).toBe("browser");
  });

  test("create/update chatMode and form", async () => {
    _resetBotsStoreForTests();
    const bot = await createBot({
      name: "FormBot",
      chatMode: "ask",
      form: "cloud",
    });
    expect(bot.chatMode).toBe("ask");
    expect(bot.form).toBe("cloud");
    const updated = updateBot(bot.id, { chatMode: "plan", form: "hex" });
    expect(updated.chatMode).toBe("plan");
    expect(updated.form).toBe("hex");
  });
});
