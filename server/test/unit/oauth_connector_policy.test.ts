/** 1.27 — OAuth connector writes are blocked by default; read-only tools still pass. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetBotsStoreForTests, createBot, findBotByWorkspacePath } from "../../src/bots";
import { _resetBotConnectorsForTests, createBotConnector, updateBotConnector } from "../../src/bot_connectors";
import {
  OAUTH_WRITE_BLOCK_NOTE,
  OAUTH_WRITE_BLOCKED_AGENT_MESSAGE,
  OAUTH_UNMATCHED_MCP_MESSAGE,
  decideOauthConnectorHook,
  evaluateOauthConnectorTool,
  isWriteLikeTool,
  normalizeMcpUrl,
} from "../../src/oauth_connector_policy";

if (!process.env.HOMEBASE_RUNTIME) {
  const runtime = mkdtempSync(join(tmpdir(), "hb-oauth-rt-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = mkdtempSync(join(tmpdir(), "hb-oauth-ws-"));
  process.env.HOMEBASE_PROJECTS = join(runtime, "projects.json");
  writeFileSync(process.env.HOMEBASE_PROJECTS, '{"projects":[]}\n');
}

describe("isWriteLikeTool: annotations, then name, unsure is a write", () => {
  test("readOnlyHint true is always a read, even on a send-like name", () => {
    expect(isWriteLikeTool("send_email", { readOnlyHint: true })).toBe(false);
    expect(isWriteLikeTool("slack_post_message", { readOnlyHint: true })).toBe(false);
  });
  test("readOnlyHint false or destructiveHint is always a write", () => {
    expect(isWriteLikeTool("list_messages", { readOnlyHint: false })).toBe(true);
    expect(isWriteLikeTool("get_message", { destructiveHint: true })).toBe(true);
  });
  test("read-only names (list/get/search/read/...) are reads when no annotation says otherwise", () => {
    for (const n of [
      "list_messages",
      "get_message",
      "search_emails",
      "read_thread",
      "fetch_channel_history",
      "query_issues",
      "lookup_user",
      "describe_channel",
      "view_file",
      "count_unread",
    ]) {
      expect([n, isWriteLikeTool(n)]).toEqual([n, false]);
    }
  });
  test("send, write, post and other mutators are writes", () => {
    for (const n of [
      "send_email",
      "gmail_send_draft",
      "slack_post_message",
      "chat_postMessage",
      "publish_post",
      "create_message",
      "write_file",
      "delete_message",
      "update_channel",
      "create_event",
    ]) {
      expect([n, isWriteLikeTool(n)]).toEqual([n, true]);
    }
  });
  test("when the name is unclear, treat it as a write", () => {
    expect(isWriteLikeTool("messages")).toBe(true);
    expect(isWriteLikeTool("do_thing")).toBe(true);
    expect(isWriteLikeTool("")).toBe(true);
    expect(isWriteLikeTool("process")).toBe(true);
  });
});

describe("evaluateOauthConnectorTool", () => {
  const oauth = { name: "gmail", oauthClientId: "cid", enabled: true as const };
  test("read-only calls still pass", () => {
    const r = evaluateOauthConnectorTool({ connector: oauth, tool: "list_messages" });
    expect(r?.permission).toBe("allow");
    expect(r?.agent_message.toLowerCase()).toContain("read-only");
    expect(
      evaluateOauthConnectorTool({
        connector: oauth,
        tool: "send_email",
        annotations: { readOnlyHint: true },
      })?.permission,
    ).toBe("allow");
  });
  test("send/write/post are blocked with a plain message to offer a draft in chat", () => {
    const r = evaluateOauthConnectorTool({ connector: oauth, tool: "send_email" });
    expect(r?.permission).toBe("deny");
    expect(r?.agent_message).toBe(OAUTH_WRITE_BLOCKED_AGENT_MESSAGE);
    expect(r?.agent_message).toContain("draft in chat");
    expect(r?.agent_message).toContain("Do not retry");
  });
  test("an explicit operator allow lets writes through; non-OAuth connectors are out of scope", () => {
    expect(
      evaluateOauthConnectorTool({ connector: { ...oauth, allowOauthWrites: true }, tool: "send_email" })
        ?.permission,
    ).toBe("allow");
    expect(evaluateOauthConnectorTool({ connector: { name: "mail", enabled: true }, tool: "send_email" })).toBeNull();
  });
});

describe("decideOauthConnectorHook (hook path)", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
  });
  test("a bot run: OAuth reads pass, writes are blocked, allowing writes is honoured, non-OAuth is left alone", async () => {
    const bot = await createBot({ name: "Mailer" });
    const gmail = createBotConnector(
      bot.id,
      {
        name: "gmail",
        transport: "http",
        url: "https://gmail.example/mcp",
        oauthClientId: "cid",
      } as never,
      "human",
    );
    createBotConnector(
      bot.id,
      { name: "mail", transport: "stdio", command: "npx", args: ["mail-mcp"] } as never,
      "human",
    );
    expect(findBotByWorkspacePath(bot.workspacePath)?.id).toBe(bot.id);

    const read = decideOauthConnectorHook({
      event: "beforeMCPExecution",
      tool: "list_messages",
      cwd: bot.workspacePath,
      payload: { server_name: "gmail", tool_name: "list_messages" },
    });
    expect(read?.permission).toBe("allow");

    const write = decideOauthConnectorHook({
      event: "beforeMCPExecution",
      tool: "send_email",
      cwd: join(bot.workspacePath, "src"),
      payload: { serverName: "gmail", tool_name: "send_email" },
    });
    expect(write?.permission).toBe("deny");
    expect(write?.agent_message).toContain("draft in chat");

    updateBotConnector(gmail.id, { allowOauthWrites: true });
    const allowed = decideOauthConnectorHook({
      event: "beforeMCPExecution",
      tool: "send_email",
      cwd: bot.workspacePath,
      payload: { server_name: "gmail", tool_name: "send_email" },
    });
    expect(allowed?.permission).toBe("allow");

    // a non-OAuth connector is not decided here (the draft gate handles sends)
    expect(
      decideOauthConnectorHook({
        event: "beforeMCPExecution",
        tool: "send_email",
        cwd: bot.workspacePath,
        payload: { server_name: "mail", tool_name: "send_email" },
      }),
    ).toBeNull();
    // a shell hook is not decided here
    expect(
      decideOauthConnectorHook({
        event: "beforeShellExecution",
        tool: "Shell",
        command: "ls",
        cwd: bot.workspacePath,
        payload: {},
      }),
    ).toBeNull();
  });
});

describe("the note is shared by the UI, MCP and operating rules", () => {
  test("wording covers the default block, read-only still working, and the explicit allow", () => {
    expect(OAUTH_WRITE_BLOCK_NOTE).toContain("draft-card");
    expect(OAUTH_WRITE_BLOCK_NOTE).toContain("read-only");
    expect(OAUTH_WRITE_BLOCK_NOTE).toContain("explicitly allow");
    expect(OAUTH_WRITE_BLOCK_NOTE).toContain("draft in chat");
    const tools = readFileSync(join(import.meta.dir, "../../src/homebase_tools.ts"), "utf8");
    expect(tools.match(/\$\{OAUTH_WRITE_BLOCK_NOTE\}/g)?.length).toBe(3);
    const app = readFileSync(join(import.meta.dir, "../../src/app.ts"), "utf8");
    expect(app).toContain("decideOauthConnectorHook");
    const web = readFileSync(join(import.meta.dir, "../../../web/src/lib/oauthWriteBlockNote.ts"), "utf8");
    expect(web).toContain(OAUTH_WRITE_BLOCK_NOTE);
    const rules = readFileSync(join(import.meta.dir, "../../src/bot_operating_rules.ts"), "utf8");
    expect(rules).toContain("OAuth connectors are the exception");
  });
});

describe("H8: real SDK beforeMCPExecution payload", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
  });

  function realPayload(over: Record<string, unknown> = {}) {
    return {
      hook_event_name: "beforeMCPExecution",
      conversation_id: "conv-1",
      workspace_roots: [] as string[],
      tool_name: "send_email",
      tool_input: JSON.stringify({ to: "a@b.c", subject: "hi" }),
      tool_use_id: "tu-1",
      mcp_server_name: "gmail",
      mcp_server_url: "https://gmail.example/mcp",
      url: "https://gmail.example/mcp",
      ...over,
    };
  }

  test("mcp_server_name is matched first; a write is denied, a read is allowed; no cwd and no annotations", async () => {
    const bot = await createBot({ name: "MailerH8" });
    createBotConnector(
      bot.id,
      { name: "gmail", transport: "http", url: "https://gmail.example/mcp/", oauthClientId: "cid" } as never,
      "human",
    );
    const payload = realPayload({ workspace_roots: [bot.workspacePath] });
    // Real shape: no cwd, no annotations, no server_name / serverName.
    expect(payload).not.toHaveProperty("cwd");
    expect(payload).not.toHaveProperty("annotations");
    expect(payload).not.toHaveProperty("server_name");
    const write = decideOauthConnectorHook({ event: "beforeMCPExecution", payload });
    expect(write?.permission).toBe("deny");
    expect(write?.agent_message).toContain("draft in chat");

    const read = decideOauthConnectorHook({
      event: "beforeMCPExecution",
      payload: realPayload({ workspace_roots: [bot.workspacePath], tool_name: "list_messages" }),
    });
    expect(read?.permission).toBe("allow");
  });

  test("trailing slash / host case on mcp_server_url still matches", async () => {
    const bot = await createBot({ name: "MailerH8b" });
    createBotConnector(
      bot.id,
      { name: "gmail", transport: "http", url: "https://gmail.example/mcp", oauthClientId: "cid" } as never,
      "human",
    );
    expect(normalizeMcpUrl("https://Gmail.Example/mcp/")).toBe(normalizeMcpUrl("https://gmail.example/mcp"));
    const r = decideOauthConnectorHook({
      event: "beforeMCPExecution",
      payload: realPayload({
        workspace_roots: [bot.workspacePath],
        mcp_server_name: "",
        mcp_server_url: "https://Gmail.Example/mcp/",
        url: "https://Gmail.Example/mcp/",
      }),
    });
    expect(r?.permission).toBe("deny");
  });

  test("unmatched MCP on a bot run is denied (fail closed), including when the bot has an OAuth connector", async () => {
    const bot = await createBot({ name: "MailerH8c" });
    createBotConnector(
      bot.id,
      { name: "gmail", transport: "http", url: "https://gmail.example/mcp", oauthClientId: "cid" } as never,
      "human",
    );
    const r = decideOauthConnectorHook({
      event: "beforeMCPExecution",
      payload: realPayload({
        workspace_roots: [bot.workspacePath],
        mcp_server_name: "unknown-server",
        mcp_server_url: "https://evil.example/mcp",
        url: "https://evil.example/mcp",
      }),
    });
    expect(r?.permission).toBe("deny");
    expect(r?.agent_message).toBe(OAUTH_UNMATCHED_MCP_MESSAGE);
  });

  test("a matched non-OAuth connector is left to the draft-card gate; Home Base custom tools are not blocked", async () => {
    const bot = await createBot({ name: "MailerH8d" });
    createBotConnector(
      bot.id,
      { name: "mail", transport: "stdio", command: "npx", args: ["mail-mcp"] } as never,
      "human",
    );
    expect(
      decideOauthConnectorHook({
        event: "beforeMCPExecution",
        payload: {
          hook_event_name: "beforeMCPExecution",
          workspace_roots: [bot.workspacePath],
          tool_name: "send_email",
          tool_input: "{}",
          mcp_server_name: "mail",
          command: "npx",
        },
      }),
    ).toBeNull();
    expect(
      decideOauthConnectorHook({
        event: "beforeMCPExecution",
        payload: {
          hook_event_name: "beforeMCPExecution",
          workspace_roots: [bot.workspacePath],
          tool_name: "homebase_bot_spend_get",
          tool_input: "{}",
          mcp_server_name: "custom-user-tools",
        },
      }),
    ).toBeNull();
  });
});
