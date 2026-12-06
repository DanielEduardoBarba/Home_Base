/**
 * REST /api/cursor/approvals is for a human admin session. A bot bearer, run
 * hook secret, or connector-gate token must get 401 or 403 on list and on
 * approve/decline. The test bootstraps an admin password so the route is not 503.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import * as auth from "../../src/auth";
import { app } from "../../src/app";
import { createBot, _resetBotsStoreForTests } from "../../src/bots";
import { requestApproval, listPending, setPolicy } from "../../src/approvals";
import { _resetUnattendedApprovalsForTests } from "../../src/unattended_approvals";

const PASSWORD = "Approvals-rest-auth-ok-1!";

beforeEach(() => {
  _resetBotsStoreForTests();
  _resetUnattendedApprovalsForTests();
  setPolicy("ask");
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function req(method: string, path: string, token: string | undefined, body?: unknown) {
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

describe("REST /api/cursor/approvals", () => {
  test("bot bearer, run secret, and gate token are 401 or 403 on list and approve/decline; admin auth works", async () => {
    expect(auth.passwordIsSet()).toBe(true);
    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const bot = await createBot({ name: "qa-approvals-http", isTest: true });
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const { createBotConnector } = await import("../../src/bot_connectors");
    const { gateToken } = await import("../../src/connector_gate");
    const { mintMcpToken } = await import("../../src/mcp_server");
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    createBotConnector(bot.id, { name: "gmail", transport: "http", url: "https://gmail.example/mcp" } as never, "human");
    const gate = gateToken(bot.id, "gmail");
    const botBearer = mintMcpToken("qa-bot-mcp").token;

    await requestApproval({
      unattended: true,
      kind: "shell",
      tool: "Shell",
      command: "echo approvals-http",
      detail: "echo approvals-http",
      botId: bot.id,
      chatId: bot.primaryChatId,
      projectId: bot.projectId,
    });
    const card = listPending().find((p) => p.detail === "echo approvals-http");
    expect(card).toBeDefined();
    const id = card!.id;

    const probe = (token: string) => [
      req("GET", "/api/cursor/approvals", token),
      req("POST", `/api/cursor/approvals/${id}`, token, { allow: true }),
      req("POST", `/api/cursor/approvals/${id}`, token, { allow: false }),
    ];

    for (const cred of [botBearer, run.secret, gate]) {
      for (const pending of probe(cred)) {
        const res = await pending;
        expect([401, 403]).toContain(res.status);
        expect(res.status).not.toBe(503);
      }
    }
    // Bot credentials must not have approved or declined the card.
    expect(listPending().some((p) => p.id === id)).toBe(true);

    const listed = await req("GET", "/api/cursor/approvals", session.token);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { policy?: string; pending?: Array<{ id: string }> };
    expect(body.policy).toBe("ask");
    expect(body.pending?.some((p) => p.id === id)).toBe(true);

    const declined = await req("POST", `/api/cursor/approvals/${id}`, session.token, { allow: false });
    expect(declined.status).toBe(200);
    expect(listPending().some((p) => p.id === id)).toBe(false);
  });
});
