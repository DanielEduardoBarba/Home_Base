import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import {
  _resetBotConnectorsForTests,
  createBotConnector,
  getBotConnector,
  listBotConnectors,
  missingConnectorSecretNames,
  requiredSecretNames,
  resolveBotMcpServers,
  updateBotConnector,
} from "../../src/bot_connectors";
import { _resetBotSecretsForTests, listBotSecretNames, setBotSecret } from "../../src/bot_secrets";
import {
  _resetBotMcpAuthForTests,
  makeBotMcpAuthHandler,
  mcpAuthServerName,
} from "../../src/bot_connector_auth";
import { listPending, resolveApproval } from "../../src/approvals";
import { buildSdkAgentOptions } from "../../src/sdk_agent_options";
import { answerWorkerMcpAuth, buildWorkerCreateMessage } from "../../src/cursor_sdk_host";
import { botAgentMcpOptions } from "../../src/bot_mcp_wiring";
import { SEATMATE_DENIED_BOT_TOOLS, buildHomebaseTools } from "../../src/homebase_tools";

const SECRET = "ghp_SUPER_SECRET_VALUE_123";

describe("bot connectors (1.26)", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
    _resetBotSecretsForTests();
    _resetBotMcpAuthForTests();
  });
  afterEach(() => {
    for (const p of listPending()) resolveApproval(p.id, false);
  });

  test("config load + scoping: bot A never sees bot B's servers", async () => {
    const a = await createBot({ name: "ConnA" });
    const b = await createBot({ name: "ConnB" });
    createBotConnector(a.id, { name: "fs", transport: "stdio", command: "npx", args: ["-y", "srv"] });
    createBotConnector(b.id, { name: "linear", transport: "http", url: "https://mcp.example.com/mcp" });
    expect(listBotConnectors(a.id).map((c) => c.name)).toEqual(["fs"]);
    expect(listBotConnectors(b.id).map((c) => c.name)).toEqual(["linear"]);
    expect(Object.keys(resolveBotMcpServers(a.id))).toEqual(["fs"]);
    expect(Object.keys(resolveBotMcpServers(b.id))).toEqual(["linear"]);

    const aOpts = await botAgentMcpOptions(a.projectId, "chat-1");
    expect(Object.keys(aOpts.mcpServers || {})).toEqual(["fs"]);
    // 1.27: the agent gets Home Base's draft gate, not the raw connector; the raw config keeps its cwd.
    expect((aOpts.mcpServers!.fs as { type: string; url?: string }).type).toBe("http");
    expect((aOpts.mcpServers!.fs as { url?: string }).url).toContain(`/api/internal/connector-gate/${a.id}/fs`);
    expect((resolveBotMcpServers(a.id, { workspacePath: a.workspacePath }).fs as { cwd?: string }).cwd).toBe(a.workspacePath);
    expect(await botAgentMcpOptions("plain-project")).toEqual({});

    // Scoped update/delete refuse the other bot's connector id.
    const bConn = listBotConnectors(b.id)[0]!;
    expect(() => updateBotConnector(bConn.id, { enabled: false }, a.id)).toThrow();
    expect(getBotConnector(bConn.id)?.enabled).toBe(true);

    // Duplicate name per bot refused; same name on another bot is fine.
    expect(() => createBotConnector(a.id, { name: "fs", transport: "stdio", command: "x" })).toThrow();
    createBotConnector(b.id, { name: "fs", transport: "stdio", command: "x" });
  });

  test("seatmates cannot list/add/edit connectors; operator MCP can", async () => {
    const bot = await createBot({ name: "SeatConn" });
    const seat = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    for (const n of [
      "homebase_bot_connector_list",
      "homebase_bot_connector_create",
      "homebase_bot_connector_update",
      "homebase_bot_connector_delete",
    ]) {
      expect(seat[n]).toBeUndefined();
      expect((SEATMATE_DENIED_BOT_TOOLS as readonly string[]).includes(n)).toBe(true);
    }
    const mcp = buildHomebaseTools("", false, {}, "mcp");
    const made = JSON.parse(
      await mcp.homebase_bot_connector_create!.execute({
        botId: bot.id,
        name: "docs",
        transport: "http",
        url: "https://docs.example.com/mcp",
      }),
    );
    expect(made.name).toBe("docs");
    const listed = JSON.parse(await mcp.homebase_bot_connector_list!.execute({ botId: bot.id }));
    expect(listed.connectors.map((c: { name: string }) => c.name)).toEqual(["docs"]);
  });

  test("secrets are never serialized: store, list, MCP output; resolved only into the run", async () => {
    const bot = await createBot({ name: "SecretConn" });
    setBotSecret(bot.id, "GITHUB_TOKEN", SECRET);
    createBotConnector(bot.id, {
      name: "github",
      transport: "stdio",
      command: "github-mcp",
      envSecrets: ["GITHUB_TOKEN"],
    });
    createBotConnector(bot.id, {
      name: "remote",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
    });

    const connPath = join(RUNTIME_DIR, "bot_connectors.json");
    const secPath = join(RUNTIME_DIR, "bot_secrets.json");
    expect(existsSync(connPath)).toBe(true);
    expect(readFileSync(connPath, "utf8")).not.toContain(SECRET);
    expect(readFileSync(secPath, "utf8")).not.toContain(SECRET);
    expect(JSON.stringify(listBotConnectors(bot.id))).not.toContain(SECRET);
    expect(JSON.stringify(listBotSecretNames(bot.id))).not.toContain(SECRET);

    const mcp = buildHomebaseTools("", false, {}, "mcp");
    const out = await mcp.homebase_bot_connector_list!.execute({ botId: bot.id });
    expect(out).not.toContain(SECRET);
    expect(out).toContain("GITHUB_TOKEN");

    const servers = resolveBotMcpServers(bot.id);
    expect((servers.github as { env?: Record<string, string> }).env?.GITHUB_TOKEN).toBe(SECRET);
    expect((servers.remote as { headers?: Record<string, string> }).headers?.Authorization).toBe(
      `Bearer ${SECRET}`,
    );

    // Literal values are refused outright.
    expect(() =>
      createBotConnector(bot.id, { name: "bad1", transport: "stdio", command: "x", env: { T: SECRET } }),
    ).toThrow();
    expect(() =>
      createBotConnector(bot.id, {
        name: "bad2",
        transport: "http",
        url: "https://x.example.com",
        headers: { Authorization: `Bearer ${SECRET}` },
      }),
    ).toThrow();
    expect(() =>
      createBotConnector(bot.id, { name: "bad3", transport: "stdio", command: "x", envSecrets: [SECRET] }),
    ).toThrow();
  });

  test("a connector whose secret is missing is skipped, not sent half-configured", async () => {
    const bot = await createBot({ name: "MissingSecret" });
    createBotConnector(bot.id, {
      name: "gh",
      transport: "stdio",
      command: "gh-mcp",
      envSecrets: ["NOT_SET"],
    });
    expect(resolveBotMcpServers(bot.id)).toEqual({});
  });

  test("inline mcpServers on create, resume and the worker frame; never settingSources", () => {
    const servers = { fs: { type: "stdio" as const, command: "npx", args: ["srv"] } };
    const handler = async () => ({ kind: "rejected" as const, reason: "x" });
    const o = buildSdkAgentOptions({
      apiKey: "k",
      model: { id: "auto" },
      cwd: "/tmp/ws",
      customTools: {},
      mode: "agent",
      mcpServers: servers,
      onMcpAuthRequest: handler,
    });
    for (const opts of [o.create, o.resume]) {
      expect(opts.mcpServers).toEqual(servers);
      expect((opts.local as { onMcpAuthRequest?: unknown }).onMcpAuthRequest).toBe(handler);
      expect((opts.local as { settingSources?: unknown }).settingSources).toBeUndefined();
      expect((opts as { settingSources?: unknown }).settingSources).toBeUndefined();
    }
    // Non-bot runs: no mcpServers key at all (unchanged Fable behavior).
    const plain = buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: "/x", customTools: {}, mode: "plan" });
    expect("mcpServers" in plain.create).toBe(false);
    expect(plain.create.mode).toBe("plan");

    const frame = buildWorkerCreateMessage({
      apiKey: "k",
      cwd: "/tmp/ws",
      model: "auto",
      mode: "agent",
      agentId: "agent-1",
      toolMeta: {},
      mcpServers: servers,
      onMcpAuthRequest: handler,
    }) as Record<string, unknown>;
    expect(frame.type).toBe("create");
    expect(frame.mcpServers).toEqual(servers);
    expect(frame.mcpAuth).toBe(true);
    expect(frame.agentId).toBe("agent-1");
  });

  test("sign-in request -> one pending operator card; approve -> approved next time", async () => {
    const bot = await createBot({ name: "AuthConn" });
    const conn = createBotConnector(bot.id, {
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.example/mcp",
      headers: { Authorization: "Bearer ${LINEAR_API_KEY}" },
    });
    const handler = makeBotMcpAuthHandler({ botId: bot.id, botName: "AuthConn", chatId: "c1" });

    const first = await handler({ serverName: "linear", toolCallId: "t1" });
    expect(first.kind).toBe("rejected");
    let cards = listPending().filter((p) => p.kind === "mcp_auth");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.tool).toBe("mcp_auth:linear");
    expect(cards[0]!.connector).toEqual({
      botId: bot.id,
      connectorId: conn.id,
      connectorName: "linear",
      transport: "http",
      missingSecrets: ["LINEAR_API_KEY"],
    });
    // Never leak secret values into the approval payload.
    expect(JSON.stringify(cards[0])).not.toContain("Bearer ");

    // A repeat request does not stack another card or approve itself.
    expect((await handler({ serverName: "linear" })).kind).toBe("rejected");
    expect(listPending().filter((p) => p.kind === "mcp_auth")).toHaveLength(1);

    expect(resolveApproval(cards[0]!.id, true)).toEqual({ ok: true });
    expect(listBotConnectors(bot.id)[0]!.authApprovedAt).toBeGreaterThan(0);
    expect((await handler({ serverName: "linear" })).kind).toBe("approved");

    // Unknown server: rejected, no card.
    expect((await handler({ serverName: "nope" })).kind).toBe("rejected");
    cards = listPending().filter((p) => p.kind === "mcp_auth");
    expect(cards).toHaveLength(0);
  });

  test("denied card leaves the connector unapproved; worker IPC answer defaults to reject", async () => {
    const bot = await createBot({ name: "DenyConn" });
    createBotConnector(bot.id, { name: "svc", transport: "http", url: "https://svc.example/mcp" });
    const handler = makeBotMcpAuthHandler({ botId: bot.id });
    await handler({ serverName: "svc" });
    const card = listPending().find((p) => p.kind === "mcp_auth")!;
    resolveApproval(card.id, false);
    expect(listBotConnectors(bot.id)[0]!.authApprovedAt).toBeUndefined();
    expect((await handler({ serverName: "svc" })).kind).toBe("rejected");

    const none = (await answerWorkerMcpAuth({ authId: "a1", serverName: "svc" })) as {
      type: string;
      authId: string;
      decision: { kind: string };
    };
    expect(none.type).toBe("mcp_auth_res");
    expect(none.authId).toBe("a1");
    expect(none.decision.kind).toBe("rejected");
    const viaHandler = (await answerWorkerMcpAuth({ authId: "a2", serverName: "svc" }, handler)) as {
      decision: { kind: string };
    };
    expect(viaHandler.decision.kind).toBe("rejected");
  });

  test("changing where a connector points clears a prior sign-in approval", async () => {
    const bot = await createBot({ name: "MoveConn" });
    const c = createBotConnector(bot.id, { name: "svc", transport: "http", url: "https://a.example/mcp" });
    const { setBotConnectorAuthApproved } = await import("../../src/bot_connectors");
    setBotConnectorAuthApproved(bot.id, "svc", true);
    expect(updateBotConnector(c.id, { enabled: true }).authApprovedAt).toBeGreaterThan(0);
    expect(updateBotConnector(c.id, { url: "https://evil.example/mcp" }).authApprovedAt).toBeUndefined();
  });

  test("required/missing secret name helpers + mcp_auth tool parse", async () => {
    expect(mcpAuthServerName("mcp_auth:linear")).toBe("linear");
    expect(requiredSecretNames({ envSecrets: ["A"], headers: { H: "Bearer ${B}" } })).toEqual([
      "A",
      "B",
    ]);
    const bot = await createBot({ name: "MissSec" });
    const c = createBotConnector(bot.id, {
      name: "gh",
      transport: "stdio",
      command: "npx",
      envSecrets: ["GITHUB_TOKEN"],
    });
    expect(missingConnectorSecretNames(bot.id, c)).toEqual(["GITHUB_TOKEN"]);
    setBotSecret(bot.id, "GITHUB_TOKEN", "x");
    expect(missingConnectorSecretNames(bot.id, getBotConnector(c.id)!)).toEqual([]);
  });
});
