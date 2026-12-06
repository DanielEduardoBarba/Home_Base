/**
 * 1.27.1 — MCP tool list/handler parity; operator read tools (approvals list +
 * bot chat read): admin MCP only, secrets scrubbed, truly read-only.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { createBot, _resetBotsStoreForTests } from "../../src/bots";
import { _resetOperatorReadGrantsForTests } from "../../src/bot_chat_read";
import {
  AI_DENIED_TOOL_SET,
  CURSOR_ONLY_TOOLS,
  MCP_FEATURE_DEFAULTS,
  MCP_TOOL_FEATURE,
  buildHomebaseTools,
  buildMcpTools,
} from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";
import {
  listPending,
  requestApproval,
  setPolicy,
  listParkedAndPendingApprovals,
} from "../../src/approvals";
import { getUnattendedCard, _resetUnattendedApprovalsForTests } from "../../src/unattended_approvals";

const featuresOn = { ...MCP_FEATURE_DEFAULTS, projects: true, bots: true, notifications: true, status: true, homeAccess: true, presence: true, browser: true, vision: true };

function asAdmin<T>(fn: () => T | Promise<T>): Promise<T> {
  return mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, fn) as Promise<T>;
}

describe("every advertised MCP tool has a handler", () => {
  test("buildMcpTools: every listed tool has execute, and every MCP-surface tool is in MCP_TOOL_FEATURE", () => {
    const advertised = buildMcpTools(featuresOn);
    const defined = buildHomebaseTools("", false, {}, "mcp");
    const missingMap = Object.keys(defined).filter((n) => !MCP_TOOL_FEATURE[n] && !AI_DENIED_TOOL_SET.has(n) && !CURSOR_ONLY_TOOLS.has(n));
    expect(missingMap).toEqual([]);
    for (const [name, def] of Object.entries(advertised)) {
      expect([name, typeof def.execute]).toEqual([name, "function"]);
      expect(defined[name]).toBeDefined();
    }
    expect(advertised.homebase_bot_chat_read).toBeDefined();
    expect(advertised.homebase_bot_approvals_list).toBeDefined();
    expect(MCP_TOOL_FEATURE.homebase_bot_chat_read).toBe("bots");
  });
});

describe("operator read tools: admin MCP only, scrub, read-only", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetOperatorReadGrantsForTests();
    _resetUnattendedApprovalsForTests();
    setPolicy("ask");
  });

  test("without an admin MCP context the tools return 403", async () => {
    const tools = buildMcpTools(featuresOn);
    for (const name of ["homebase_bot_chat_read", "homebase_bot_approvals_list"] as const) {
      let err: unknown;
      try {
        await tools[name]!.execute({ botId: "x" });
      } catch (e) {
        err = e;
      }
      expect((err as { status?: number } | undefined)?.status).toBe(403);
      expect((err as Error).message).toMatch(/admin MCP token required/);
    }
  });

  test("a run hook secret or bot gate token as secret/token is 403 even inside an MCP context", async () => {
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const { createBotConnector } = await import("../../src/bot_connectors");
    const { gateToken } = await import("../../src/connector_gate");
    const bot = await createBot({ name: "qa-auth", isTest: true });
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    createBotConnector(bot.id, { name: "gmail", transport: "http", url: "https://gmail.example/mcp" } as never, "human");
    const gate = gateToken(bot.id, "gmail");
    const tools = buildMcpTools(featuresOn);
    for (const cred of [run.secret, gate]) {
      for (const key of ["secret", "token"] as const) {
        let err: unknown;
        try {
          await asAdmin(() => tools.homebase_bot_approvals_list!.execute({ [key]: cred }));
        } catch (e) {
          err = e;
        }
        expect((err as { status?: number } | undefined)?.status).toBe(403);
      }
    }
  });

  test("POST /mcp with a run hook secret or bot gate token is 403, not a tool result", async () => {
    const { app } = await import("../../src/app");
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const { createBotConnector } = await import("../../src/bot_connectors");
    const { gateToken } = await import("../../src/connector_gate");
    const bot = await createBot({ name: "qa-http", isTest: true });
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    createBotConnector(bot.id, { name: "slack", transport: "http", url: "https://slack.example/mcp" } as never, "human");
    const gate = gateToken(bot.id, "slack");
    for (const cred of [run.secret, gate]) {
      const res = await app.request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${cred}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "homebase_bot_approvals_list", arguments: {} } }),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { detail?: { message?: string; code?: string } };
      expect(body.detail?.code).toBe("forbidden");
    }
  });

  test("a slipped run secret or gate token in admin-read tool args is HTTP 403, not a 200 tool error", async () => {
    const { app } = await import("../../src/app");
    const { mintMcpToken } = await import("../../src/mcp_server");
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const { createBotConnector } = await import("../../src/bot_connectors");
    const { gateToken } = await import("../../src/connector_gate");
    const bot = await createBot({ name: "qa-arg-403", isTest: true });
    const admin = mintMcpToken("qa-admin-mcp");
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    createBotConnector(bot.id, { name: "notes", transport: "http", url: "https://notes.example/mcp" } as never, "human");
    const gate = gateToken(bot.id, "notes");
    for (const cred of [run.secret, gate]) {
      const res = await app.request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "homebase_bot_approvals_list", arguments: { secret: cred } },
        }),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { detail?: { code?: string } };
      expect(body.detail?.code).toBe("forbidden");
    }
  });

  test("card commands/details and chat text go through scrubSecretShapes", async () => {
    const bot = await createBot({ name: "qa-scrub", isTest: true });
    const leak = "sk-abcdefghijklmnopqrstuvwx";
    await requestApproval({
      kind: "shell",
      tool: "Shell",
      command: `curl -H ${leak}`,
      detail: `paste ${leak}`,
      botId: bot.id,
      chatId: bot.primaryChatId,
      projectId: bot.projectId,
    });
    const tools = buildMcpTools(featuresOn);
    const listed = JSON.parse(String(await asAdmin(() => tools.homebase_bot_approvals_list!.execute({})))) as {
      cards: Array<{ command: string; detail: string }>;
    };
    const card = listed.cards.find((c) => c.command.includes("curl") || c.detail.includes("paste"));
    expect(card).toBeDefined();
    expect(card!.command).not.toContain(leak);
    expect(card!.detail).not.toContain(leak);
    expect(card!.command + card!.detail).toContain("[redacted]");
  });

  test("approve/decline/replay parameters are ignored; card state does not change", async () => {
    const bot = await createBot({ name: "qa-ro", isTest: true });
    await requestApproval({
      kind: "shell",
      tool: "Shell",
      command: "rm -rf /tmp/qa-ro",
      detail: "rm -rf /tmp/qa-ro",
      botId: bot.id,
      chatId: bot.primaryChatId,
    });
    const before = listParkedAndPendingApprovals().find((c) => c.command.includes("qa-ro"))!;
    expect(before.state).toBe("pending");
    const tools = buildMcpTools(featuresOn);
    await asAdmin(() =>
      tools.homebase_bot_approvals_list!.execute({
        approve: true,
        decline: true,
        replay: true,
        allow: true,
        permission: "allow",
        id: before.id,
        cardId: before.id,
      }),
    );
    const after = getUnattendedCard(before.id)!;
    expect(after.status).toBe("pending");
    expect(after.id).toBe(before.id);
    expect(listPending().some((p) => p.id === before.id)).toBe(true);
  });

  test("homebase_bot_chat_read returns recent messages with secrets redacted, under admin MCP", async () => {
    const bot = await createBot({ name: "qa-chat", isTest: true });
    const { getWorkspace } = await import("../../src/cursor");
    const ws = getWorkspace(bot.projectId);
    const tab = ws.tabs.find((t) => t.id === bot.primaryChatId);
    expect(tab).toBeDefined();
    const leak = "ghp_abcdefghijklmnopqrstuvwxyz0123";
    tab!.messages.push(
      { id: "m1", role: "user", text: `hello ${leak}`, at: Date.now() } as never,
      { id: "m2", role: "assistant", text: "plain reply", at: Date.now() } as never,
    );
    const tools = buildMcpTools(featuresOn);
    const out = JSON.parse(
      String(await asAdmin(() => tools.homebase_bot_chat_read!.execute({ botId: bot.id, limit: 10 }))),
    ) as { messages: Array<{ text: string }>; untrusted?: string };
    expect(out.messages.length).toBe(2);
    expect(out.messages.map((m) => m.text).join(" ")).toContain("plain reply");
    expect(out.messages.map((m) => m.text).join(" ")).not.toContain(leak);
    expect(out.messages[0]!.text).toContain("[redacted]");
  });
});
