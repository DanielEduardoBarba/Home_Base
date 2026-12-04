/**
 * 1.26 — removing all of a bot's connectors mid-conversation starts a fresh
 * agent session (the SDK refuses a resume with fewer options); the chat gets a
 * visible system line so it never looks like a silent wipe.
 *
 * Pure decision tests run in the full suite; the run-path test fakes only the
 * Cursor SDK and runs when this file owns its runtime (like bot_team_runs).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, mock, test } from "bun:test";

const runtime = mkdtempSync(join(tmpdir(), "hb-conn-reset-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-conn-reset-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

type Call = { kind: "create" | "resume"; agentId: string; mcpServers?: Record<string, unknown> };
const calls: Call[] = [];
let seq = 0;
/** Agents created with connectors (a resume of these needs them again). */
const hadServers = new Set<string>();

function fakeAgent(agentId: string) {
  return {
    agentId,
    send: async () => ({
      id: `run-${agentId}-${Math.random()}`,
      wait: async () => ({ status: "finished", result: "ok" }),
      cancel: async () => undefined,
      stream: async function* () {},
    }),
  };
}

const { RUNTIME_DIR } = await import("../../src/config");
const OWNS_RUNTIME = RUNTIME_DIR === runtime;

if (OWNS_RUNTIME)
  mock.module("@cursor/sdk", () => ({
    Agent: {
      create: async (opts: Record<string, unknown>) => {
        const id = `agent-${++seq}`;
        calls.push({ kind: "create", agentId: id, mcpServers: opts.mcpServers as Record<string, unknown> });
        if (opts.mcpServers) hadServers.add(id);
        return fakeAgent(id);
      },
      resume: async (id: string, opts: Record<string, unknown>) => {
        calls.push({ kind: "resume", agentId: id, mcpServers: opts.mcpServers as Record<string, unknown> });
        // Mirror the SDK: a resume with fewer options than the original send fails.
        if (hadServers.has(id) && !opts.mcpServers) throw new Error("resume_options_missing");
        return fakeAgent(id);
      },
      listRuns: async () => ({ items: [] }),
      cancelRun: async () => undefined,
    },
    Cursor: { models: { list: async () => [] } },
  }));

const { connectorSessionShouldReset, CONNECTOR_RESET_NOTE } = await import("../../src/bot_mcp_wiring");

describe("connector-change session reset decision (1.26)", () => {
  test("resets only when a chat that had connectors now has none and would resume", () => {
    expect(connectorSessionShouldReset("github", "", true)).toBe(true);
    expect(connectorSessionShouldReset("github,linear", "", true)).toBe(true);
    expect(connectorSessionShouldReset("github", "github", true)).toBe(false);
    expect(connectorSessionShouldReset("github", "linear", true)).toBe(false);
    expect(connectorSessionShouldReset("", "", true)).toBe(false);
    expect(connectorSessionShouldReset(undefined, "", true)).toBe(false);
    expect(connectorSessionShouldReset("github", "", false)).toBe(false);
    expect(connectorSessionShouldReset("github", undefined, true)).toBe(false);
    expect(CONNECTOR_RESET_NOTE).toContain("connectors changed");
    expect(CONNECTOR_RESET_NOTE).toContain("memory");
  });
});

const describeIso = OWNS_RUNTIME ? describe : describe.skip;

afterAll(() => {
  rmSync(runtime, { recursive: true, force: true });
  rmSync(botRoot, { recursive: true, force: true });
});

describeIso("connector removal through the real run path", () => {
  test("next turn starts fresh with a visible system line; later turns resume normally", async () => {
    const saved = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "test-key-never-sent";
    try {
      const bots = await import("../../src/bots");
      const cursor = await import("../../src/cursor");
      const conns = await import("../../src/bot_connectors");
      const bot = await bots.createBot({ name: "ResetBot" });
      const conn = conns.createBotConnector(bot.id, { name: "fs", transport: "stdio", command: "npx", args: ["-y", "srv"] });
      const tab = () => cursor.getWorkspace(bot.projectId).tabs.find((t) => t.id === bot.primaryChatId)!;
      const turn = async (prompt: string) => {
        const before = calls.length;
        await cursor.startCursorRun(bot.projectId, {
          chatId: bot.primaryChatId,
          prompt,
          model: "auto",
          mode: "agent",
          cwd: bot.workspacePath,
        });
        return calls.slice(before);
      };

      const t1 = await turn("hello");
      expect(t1).toHaveLength(1);
      expect(t1[0]!.kind).toBe("create");
      expect(Object.keys(t1[0]!.mcpServers || {})).toEqual(["fs"]);
      expect(tab().botConnectorSig).toBe("fs");
      const firstAgent = t1[0]!.agentId;

      const t2 = await turn("again");
      expect(t2.map((c) => c.kind)).toEqual(["resume"]);
      expect(t2[0]!.agentId).toBe(firstAgent);

      conns.deleteBotConnector(conn.id);
      const t3 = await turn("after removal");
      // No doomed resume attempt: straight to a fresh create without mcpServers.
      expect(t3.map((c) => c.kind)).toEqual(["create"]);
      expect(t3[0]!.mcpServers).toBeUndefined();
      expect(t3[0]!.agentId).not.toBe(firstAgent);
      const notes = tab().messages.filter((m) => m.role === "system" && m.text === CONNECTOR_RESET_NOTE);
      expect(notes).toHaveLength(1);
      // QA B1: the Bots chat hides system rows without `note`.
      expect(notes[0]!.note).toBe("info");
      expect(tab().botConnectorSig).toBe("");
      expect(tab().agentId).toBe(t3[0]!.agentId);

      // The next turn resumes the new session; no second note.
      const t4 = await turn("next");
      expect(t4.map((c) => c.kind)).toEqual(["resume"]);
      expect(t4[0]!.agentId).toBe(t3[0]!.agentId);
      expect(tab().messages.filter((m) => m.text === CONNECTOR_RESET_NOTE)).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = saved;
    }
  });
});
