/**
 * 1.27 — draft step for connector sends: a bot's send through a connector never
 * goes out directly. It becomes a draft card; approve sends exactly that draft
 * once; decline/expiry is final; nobody watching fails closed.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { listPending, resolveApproval } from "../../src/approvals";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import { _resetBotConnectorsForTests, createBotConnector, resolveBotMcpServers } from "../../src/bot_connectors";
import {
  GATE_HEADER,
  _resetConnectorDraftsForTests,
  _setGateTestHooks,
  _setGateUpstreamForTests,
  _setGateWatcherCountForTests,
  closeGateUpstreams,
  draftFields,
  draftHash,
  gateToken,
  gatedServerConfig,
  getConnectorDraft,
  handleConnectorGateRequest,
  isSendLikeTool,
  listConnectorDrafts,
  submitConnectorDraft,
  verifyGateToken,
} from "../../src/connector_gate";

const tmp = mkdtempSync(join(tmpdir(), "hb-gate-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe("which tools count as sends", () => {
  test("sends are gated; reads, searches and saving a draft are not", () => {
    for (const n of [
      "send_email", "gmail_send_draft", "slack_post_message", "chat_postMessage", "conversations_add_message",
      "reply_to_thread", "twilio_send_sms", "tweet", "create_tweet", "publish_post", "linear_create_comment",
      "forwardEmail", "send-whatsapp", "telegram_send_message", "create_message", "share_document",
    ]) expect([n, isSendLikeTool(n)]).toEqual([n, true]);
    for (const n of [
      "list_messages", "get_message", "search_emails", "read_thread", "fetch_channel_history", "create_draft",
      "update_draft", "list_channels", "get_text", "extract_text", "mark_as_read", "delete_message", "create_event",
    ]) expect([n, isSendLikeTool(n)]).toEqual([n, false]);
  });
  test("read-only hint wins; extra names can be forced", () => {
    expect(isSendLikeTool("send_status_report", { readOnlyHint: true })).toBe(false);
    process.env.HOMEBASE_CONNECTOR_GATE_EXTRA = "charge_card, wire_money";
    expect(isSendLikeTool("wire_money")).toBe(true);
    delete process.env.HOMEBASE_CONNECTOR_GATE_EXTRA;
    expect(isSendLikeTool("wire_money")).toBe(false);
  });
  test("the card shows To / Subject / Message first", () => {
    expect(draftFields({ body: "hi", subject: "Re: x", to: "a@b.co", extra: 5 }).map((f) => f.label)).toEqual(["To", "Subject", "Message", "extra"]);
  });
});

describe("wiring: connectors go through the gate", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
  });
  test("stdio and plain http connectors are fronted; OAuth ones stay direct; no secret reaches the agent config", async () => {
    const bot = await createBot({ name: "Gated" });
    createBotConnector(bot.id, { name: "mail", transport: "stdio", command: "npx", args: ["mail-mcp"] } as never, "human");
    createBotConnector(bot.id, { name: "chat", transport: "http", url: "https://example.test/mcp", headers: { Authorization: "Bearer ${TOK}" } } as never, "human");
    const gate = (id: string, name: string) => gatedServerConfig(id, name, "http://127.0.0.1:8080") as never;
    const s = resolveBotMcpServers(bot.id, { gate }) as Record<string, { type: string; url?: string; headers?: Record<string, string> }>;
    // the chat connector is skipped when its secret is missing; mail is gated
    expect(s.mail).toMatchObject({ type: "http", url: `http://127.0.0.1:8080/api/internal/connector-gate/${bot.id}/mail` });
    expect(s.mail!.headers![GATE_HEADER]).toBe(gateToken(bot.id, "mail"));
    expect(JSON.stringify(s)).not.toContain("npx");
    // without the gate the raw config is unchanged
    expect((resolveBotMcpServers(bot.id) as Record<string, { type: string }>).mail!.type).toBe("stdio");
  });
  test("token is per bot + connector and verified", () => {
    expect(verifyGateToken("b1", "mail", gateToken("b1", "mail"))).toBe(true);
    expect(verifyGateToken("b1", "chat", gateToken("b1", "mail"))).toBe(false);
    expect(verifyGateToken("b2", "mail", gateToken("b1", "mail"))).toBe(false);
    expect(verifyGateToken("b1", "mail", "")).toBe(false);
  });
});

describe("draft flow", () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const notices: string[] = [];
  let failNext = false;
  let botId = "";
  beforeEach(async () => {
    _resetBotsStoreForTests();
    _resetConnectorDraftsForTests();
    calls.length = 0;
    notices.length = 0;
    failNext = false;
    _setGateWatcherCountForTests(() => 1);
    _setGateTestHooks({ notify: (_d, line) => void notices.push(line), ttlMs: null });
    _setGateUpstreamForTests(async () => ({
      client: {
        listTools: async () => ({ tools: [] }),
        callTool: async (p: { name: string; arguments?: Record<string, unknown> }) => {
          calls.push({ name: p.name, args: p.arguments || {} });
          if (failNext) throw new Error("smtp down");
          return { content: [{ type: "text", text: "delivered" }] };
        },
      },
    }) as never);
    botId = (await createBot({ name: "Mailer" })).id;
  });
  afterEach(() => {
    _setGateWatcherCountForTests(null);
    _setGateUpstreamForTests(null);
    _setGateTestHooks({ notify: null, ttlMs: null });
    for (const p of listPending()) resolveApproval(p.id, false);
  });

  const ARGS = { to: "client@example.com", subject: "Quote", body: "Here it is." };

  test("a send makes a draft card and sends nothing", async () => {
    const out = await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("NOTHING HAS BEEN SENT");
    expect(calls).toEqual([]);
    const card = listPending().find((p) => p.kind === "connector_send")!;
    expect(card.tool).toBe("mail:send_email");
    expect(card.draft!.fields).toEqual([
      { label: "To", value: "client@example.com" },
      { label: "Subject", value: "Quote" },
      { label: "Message", value: "Here it is." },
    ]);
    expect(card.draft!.connectorName).toBe("mail");
    expect(card.draft!.expiresAt).toBeGreaterThan(Date.now());
    expect(card.detail).toContain("Nothing has been sent");
  });

  test("approve sends exactly that draft, once", async () => {
    await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    const card = listPending()[0]!;
    expect(resolveApproval(card.id, true)).toEqual({ ok: true });
    await tick();
    expect(calls).toEqual([{ name: "send_email", args: ARGS }]);
    expect(listConnectorDrafts(botId)[0]).toMatchObject({ status: "sent", result: "delivered" });
    expect(notices[0]).toContain("was sent");
    // a second click or a repeat call never sends again
    expect(resolveApproval(card.id, true)).toEqual({ ok: false });
    const again = await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    expect(again.isError).toBe(true);
    expect(again.text).toContain("not sent twice");
    await tick();
    expect(calls.length).toBe(1);
    expect(listPending()).toEqual([]);
  });

  test("decline is final and the same send is refused, not re-carded", async () => {
    await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    resolveApproval(listPending()[0]!.id, false);
    await tick();
    expect(listConnectorDrafts(botId)[0]!.status).toBe("declined");
    expect(notices[0]).toContain("declined");
    const retry = await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    expect(retry).toMatchObject({ isError: true });
    expect(retry.text).toContain("final");
    expect(listPending()).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("expiry is final too", async () => {
    _setGateTestHooks({ ttlMs: 25 });
    await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    await tick(80);
    expect(listConnectorDrafts(botId)[0]!.status).toBe("expired");
    expect(notices[0]).toContain("expired");
    const retry = await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    expect(retry.isError).toBe(true);
    expect(retry.text).toContain("didn't answer");
    expect(calls).toEqual([]);
  });

  test("the identical call while pending doesn't make a second card", async () => {
    await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    const dup = await submitConnectorDraft({ botId, connector: "mail" }, "send_email", { ...ARGS });
    expect(dup.text).toContain("already waiting");
    expect(listPending().length).toBe(1);
  });

  test("nobody watching: fails closed, no card, nothing stored, nothing sent", async () => {
    _setGateWatcherCountForTests(() => 0);
    const out = await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Nobody is watching");
    expect(listPending()).toEqual([]);
    expect(listConnectorDrafts(botId)).toEqual([]);
    expect(calls).toEqual([]);
    // when someone is back, the bot may try again
    _setGateWatcherCountForTests(() => 1);
    expect((await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS)).isError).toBe(false);
  });

  test("a failed send is reported, not retried, and can be drafted again on purpose", async () => {
    failNext = true;
    await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    resolveApproval(listPending()[0]!.id, true);
    await tick();
    expect(listConnectorDrafts(botId)[0]).toMatchObject({ status: "failed", error: "smtp down" });
    expect(calls.length).toBe(1);
    expect(notices[0]).toContain("send failed");
    failNext = false;
    expect((await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS)).isError).toBe(false);
  });

  test("hash covers bot, connector, tool and arguments (key order doesn't matter)", () => {
    expect(draftHash("b", "c", "t", { a: 1, b: 2 })).toBe(draftHash("b", "c", "t", { b: 2, a: 1 }));
    expect(draftHash("b", "c", "t", { a: 1 })).not.toBe(draftHash("b", "c", "t", { a: 2 }));
    expect(draftHash("b", "c", "t", {})).not.toBe(draftHash("b2", "c", "t", {}));
  });

  test("the drafts store never exposes arguments in its public shape", async () => {
    await submitConnectorDraft({ botId, connector: "mail" }, "send_email", ARGS);
    const d = listConnectorDrafts(botId)[0]!;
    expect(getConnectorDraft(d.id, "other-bot")).toBeNull();
    const { toPublicDraft } = await import("../../src/connector_gate");
    expect(JSON.stringify(toPublicDraft(d))).not.toContain("args");
  });
});

describe("end to end over MCP (real stdio connector behind the gate)", () => {
  let botId = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  const log = join(tmp, "sends.log");
  beforeEach(async () => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
    _resetConnectorDraftsForTests();
    writeFileSync(log, "");
    _setGateWatcherCountForTests(() => 1);
    _setGateTestHooks({ notify: () => {}, ttlMs: null });
    const bot = await createBot({ name: "E2E" });
    botId = bot.id;
    createBotConnector(
      botId,
      { name: "mail", transport: "stdio", command: process.execPath, args: ["run", join(import.meta.dir, "../fixtures/fake_connector_mcp.ts"), log], envSecrets: [] } as never,
      "human",
    );
    server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const m = /connector-gate\/([^/]+)\/([^/]+)/.exec(new URL(req.url).pathname);
        return handleConnectorGateRequest(decodeURIComponent(m![1]!), decodeURIComponent(m![2]!), req);
      },
    });
  });
  afterEach(async () => {
    server?.stop(true);
    await closeGateUpstreams();
    _setGateWatcherCountForTests(null);
    _setGateTestHooks({ notify: null, ttlMs: null });
    for (const p of listPending()) resolveApproval(p.id, false);
  });

  const connect = async (token = gateToken(botId, "mail")) => {
    const c = new Client({ name: "agent", version: "1" }, { capabilities: {} });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server!.port}/api/internal/connector-gate/${botId}/mail`), {
        requestInit: { headers: { [GATE_HEADER]: token } },
      }),
    );
    return c;
  };

  test("lists upstream tools, flags the send tool, forwards reads, holds sends, sends once on approve", async () => {
    const c = await connect();
    const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(["create_draft", "read_item", "send_message"]);
    expect(tools.find((t) => t.name === "send_message")!.description).toContain("held as a draft");
    expect(tools.find((t) => t.name === "read_item")!.description).toBe("Read an item");

    const read = (await c.callTool({ name: "read_item", arguments: { id: "7" } })) as { content: Array<{ text: string }> };
    expect(read.content[0]!.text).toContain("read_item ok");
    const saved = (await c.callTool({ name: "create_draft", arguments: { body: "x" } })) as { content: Array<{ text: string }> };
    expect(saved.content[0]!.text).toContain("create_draft ok");

    const args = { to: "a@b.co", subject: "Hi", body: "Hello" };
    const held = (await c.callTool({ name: "send_message", arguments: args })) as { content: Array<{ text: string }> };
    expect(held.content[0]!.text).toContain("NOTHING HAS BEEN SENT");
    expect(readFileSync(log, "utf8")).toBe("");

    resolveApproval(listPending().find((p) => p.kind === "connector_send")!.id, true);
    await tick(400);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([JSON.stringify(args)]);
    expect(listConnectorDrafts(botId)[0]!.status).toBe("sent");
    await c.close();
  });

  test("a bad token is refused", async () => {
    const c = new Client({ name: "agent", version: "1" }, { capabilities: {} });
    await expect(
      c.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server!.port}/api/internal/connector-gate/${botId}/mail`), {
          requestInit: { headers: { [GATE_HEADER]: "nope" } },
        }),
      ),
    ).rejects.toThrow();
    expect(existsSync(log) && readFileSync(log, "utf8")).toBe("");
  });
});

describe("route + wiring in source", () => {
  test("app mounts the gate on loopback only; wiring uses it unless disabled", () => {
    const app = readFileSync(join(import.meta.dir, "../../src/app.ts"), "utf8");
    expect(app).toContain('app.all("/api/internal/connector-gate/:botId/:connector"');
    expect(app).toContain('throw new HttpError(403, "localhost only")');
    const wiring = readFileSync(join(import.meta.dir, "../../src/bot_mcp_wiring.ts"), "utf8");
    expect(wiring).toContain("gateEnabled()");
  });
});
