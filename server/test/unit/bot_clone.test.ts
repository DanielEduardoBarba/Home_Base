/**
 * 1.26 — duplicate a bot (no secret values / history) and rename its slug
 * (same id; folder, project, chat cwds and routine paths follow).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, loadProjects } from "../../src/config";
import { _resetBotsStoreForTests, addBotMemory, createBot, getBot, listBotMemory } from "../../src/bots";
import { _resetBotSecretsForTests, listBotSecretNames, setBotSecret } from "../../src/bot_secrets";
import { _resetBotConnectorsForTests, createBotConnector, listBotConnectors, setBotConnectorAuthApproved } from "../../src/bot_connectors";
import { _resetBotSpendForTests, getBotSpendCap, setBotSpendCap } from "../../src/bot_spend";
import { _resetBotRoutinesForTests, createBotRoutine, getBotRoutine } from "../../src/bot_routines";
import { connectorSecretNames, duplicateBot, renameBot, type RenameDeps } from "../../src/bot_clone";
import { getWorkspace, rebaseProjectChats, WORKSPACE_RENAME_NOTE } from "../../src/cursor";
import { SEATMATE_DENIED_BOT_TOOLS } from "../../src/homebase_tools";

const SECRET = "sk_live_DUPLICATE_never_copied_1";

describe("duplicate bot (1.26)", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotSecretsForTests();
    _resetBotConnectorsForTests();
    _resetBotSpendForTests();
  });

  test("copies profile, skills, cap and connector config — never secret values, approvals, history or memory", async () => {
    const src = await createBot({
      name: "Origin",
      instructions: "Review PRs kindly.",
      model: "claude-opus-5-5",
      chatMode: "ask",
      skills: { browser: false, vision: true, git: true, notify: true },
    });
    setBotSecret(src.id, "GH_TOKEN", SECRET, { inject: true });
    const conn = createBotConnector(src.id, {
      name: "gh",
      transport: "http",
      url: "https://example.test/mcp",
      headers: { Authorization: "Bearer ${GH_TOKEN}" },
    });
    expect(setBotConnectorAuthApproved(src.id, conn.name, true)?.authApprovedAt).toBeGreaterThan(0);
    createBotConnector(src.id, { name: "local", transport: "stdio", command: "npx", args: ["x"], envSecrets: ["API_KEY"] });
    setBotSpendCap(src.id, { period: "week", maxTurns: 40 });
    addBotMemory({ botId: src.id, text: "Dan likes short replies." } as never);

    const r = await duplicateBot(src.id, {}, () => ["Origin"]);
    const copy = r.bot;
    expect(copy.id).not.toBe(src.id);
    expect(copy.name).toBe("Origin copy");
    expect(copy.projectId).not.toBe(src.projectId);
    expect(copy.workspacePath).not.toBe(src.workspacePath);
    expect(copy.instructions).toBe("Review PRs kindly.");
    expect(copy.model).toBe("claude-opus-5-5");
    expect(copy.chatMode).toBe("ask");
    expect(copy.skills).toEqual(src.skills);
    expect(getBotSpendCap(copy.id)).toMatchObject({ period: "week", maxTurns: 40 });

    const copied = listBotConnectors(copy.id);
    expect(copied.map((c) => c.name).sort()).toEqual(["gh", "local"]);
    expect(copied.find((c) => c.name === "gh")!.headers).toEqual({ Authorization: "Bearer ${GH_TOKEN}" });
    expect(copied.every((c) => !c.authApprovedAt)).toBe(true);
    expect(r.connectorsCopied).toBe(2);
    expect(r.secretsToSet).toEqual(["API_KEY", "GH_TOKEN"]);

    // No secret names or values, no memory, and no secret anywhere in the stores.
    expect(listBotSecretNames(copy.id)).toEqual([]);
    expect(listBotMemory(copy.id).bot).toHaveLength(0);
    expect(listBotMemory(src.id).bot.length).toBeGreaterThan(0);
    for (const f of ["bots.json", "bot_connectors.json", "bot_spend.json"]) {
      const p = join(RUNTIME_DIR, f);
      if (existsSync(p)) expect(readFileSync(p, "utf8")).not.toContain(SECRET);
    }
    // Chat history is not copied: the copy's chat is empty.
    const tabs = getWorkspace(copy.projectId).tabs;
    expect(tabs.every((t) => t.messages.length === 0)).toBe(true);

    // A second copy gets a distinct name.
    const r2 = await duplicateBot(src.id, {}, () => ["Origin", "Origin copy"]);
    expect(r2.bot.name).toBe("Origin copy 2");
  });

  test("secret-name extraction and operator-only tools", () => {
    expect(connectorSecretNames({ envSecrets: ["B"], headers: { X: "${A} and ${B}", Y: "plain" } })).toEqual(["A", "B"]);
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_duplicate");
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_rename");
  });
});

describe("rename bot slug (1.26)", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotRoutinesForTests();
  });

  const idle: RenameDeps = {
    isProjectRunning: () => false,
    runningWorkers: () => 0,
    rebaseChats: rebaseProjectChats,
    rebaseRoutines: (botId, a, b) => require("../../src/bot_routines").rebaseBotRoutinePaths(botId, a, b),
  };

  test("keeps id/project/chat; moves the folder; rebases chat cwd + routine cwd; fresh session with note", async () => {
    const bot = await createBot({ name: "Renamer" });
    mkdirSync(join(bot.workspacePath, "sub"), { recursive: true });
    writeFileSync(join(bot.workspacePath, "sub", "notes.md"), "keep me");
    const routine = createBotRoutine({
      botId: bot.id,
      name: "check",
      schedule: { kind: "every", everyMs: 60_000 },
      preflight: { type: "shell", command: "true", cwd: join(bot.workspacePath, "sub") },
      wakePrompt: "go",
    });
    const ws = getWorkspace(bot.projectId);
    ws.tabs[0]!.agentId = "agent-old";
    ws.tabs[0]!.messages.push({ id: "m1", role: "user", text: "hello", at: 1 } as never);

    const r = await renameBot(bot.id, "Renamed Bot", idle);
    expect(r.bot.id).toBe(bot.id);
    expect(r.bot.projectId).toBe(bot.projectId);
    expect(r.bot.primaryChatId).toBe(bot.primaryChatId);
    expect(r.bot.slug).toBe("Renamed-Bot");
    expect(r.newPath.endsWith("/Renamed-Bot")).toBe(true);
    expect(existsSync(bot.workspacePath)).toBe(false);
    expect(readFileSync(join(r.newPath, "sub", "notes.md"), "utf8")).toBe("keep me");
    expect(getBot(bot.id)!.workspacePath).toBe(r.newPath);
    expect(loadProjects().get(bot.projectId)?.path).toBe(r.newPath);

    const tab = getWorkspace(bot.projectId).tabs[0]!;
    expect(tab.cwd.startsWith(r.newPath)).toBe(true);
    expect(tab.agentId).toBeNull();
    expect(tab.messages.some((m) => m.text === "hello")).toBe(true);
    const note = tab.messages.find((m) => m.text === WORKSPACE_RENAME_NOTE)!;
    expect(note.note).toBe("info");
    expect((getBotRoutine(routine.id)!.preflight as { cwd?: string }).cwd).toBe(join(r.newPath, "sub"));
  });

  test("refuses: running, workers running, taken slug, existing folder, bad slug", async () => {
    const a = await createBot({ name: "Alpha" });
    const b = await createBot({ name: "Beta" });
    await expect(renameBot(a.id, "New", { ...idle, isProjectRunning: () => true })).rejects.toThrow(/working right now/);
    await expect(renameBot(a.id, "New", { ...idle, runningWorkers: () => 1 })).rejects.toThrow(/workers running/);
    await expect(renameBot(a.id, b.slug, idle)).rejects.toThrow(/already uses this slug/);
    mkdirSync(join(a.workspacePath, "..", "Squatter"), { recursive: true });
    await expect(renameBot(a.id, "Squatter", idle)).rejects.toThrow(/already exists/);
    await expect(renameBot(a.id, "../escape", idle)).rejects.toThrow();
    expect(getBot(a.id)!.slug).toBe(a.slug);
    expect(existsSync(a.workspacePath)).toBe(true);
    // Same slug = no-op.
    const same = await renameBot(a.id, a.slug, idle);
    expect(same.chatsUpdated).toBe(0);
  });
});
