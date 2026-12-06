/**
 * REST /api/cursor/approvals is for a human admin session (list and policy only).
 * Approve/decline stays WebSocket-only: POST /api/cursor/approvals/:id must not exist.
 * A bot bearer, run hook secret, or connector-gate token must get 401 or 403 on
 * list and policy. The test bootstraps an admin password so the route is not 503.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import * as auth from "../../src/auth";
import { app } from "../../src/app";
import { createBot, _resetBotsStoreForTests } from "../../src/bots";
import { requestApproval, listPending, setPolicy, getPolicy } from "../../src/approvals";
import { _resetUnattendedApprovalsForTests } from "../../src/unattended_approvals";
import { SESSION_COOKIE, CSRF_COOKIE, CSRF_HEADER } from "../../src/session_cookie";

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
  test("POST /:id is gone; list and policy reject bot credentials; admin session still works", async () => {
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

    for (const cred of [botBearer, run.secret, gate]) {
      for (const pending of [
        req("GET", "/api/cursor/approvals", cred),
        req("POST", "/api/cursor/approvals/policy", cred, { policy: "auto" }),
      ]) {
        const res = await pending;
        expect([401, 403]).toContain(res.status);
        expect(res.status).not.toBe(503);
      }
    }
    expect(getPolicy()).toBe("ask");
    expect(listPending().some((p) => p.id === id)).toBe(true);

    // Approve/decline is WebSocket-only — the REST act path is gone.
    for (const allow of [true, false]) {
      const res = await req("POST", `/api/cursor/approvals/${id}`, session.token, { allow });
      expect([404, 405]).toContain(res.status);
    }
    for (const cred of [botBearer, run.secret, gate]) {
      await req("POST", `/api/cursor/approvals/${id}`, cred, { allow: true });
      await req("POST", `/api/cursor/approvals/${id}`, cred, { allow: false });
    }
    expect(listPending().some((p) => p.id === id)).toBe(true);

    const listed = await req("GET", "/api/cursor/approvals", session.token);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { policy?: string; pending?: Array<{ id: string }> };
    expect(body.policy).toBe("ask");
    expect(body.pending?.some((p) => p.id === id)).toBe(true);

    const policy = await req("POST", "/api/cursor/approvals/policy", session.token, { policy: "auto" });
    expect(policy.status).toBe(200);
    expect(((await policy.json()) as { policy?: string }).policy).toBe("auto");
    expect(getPolicy()).toBe("auto");
    setPolicy("ask");
  });

  test("cookie-authenticated policy and ws-ticket require a CSRF token", async () => {
    expect(auth.passwordIsSet()).toBe(true);
    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const csrf = "csrf-test-token-value-ok";
    const jar = `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`;

    for (const path of ["/api/cursor/approvals/policy", "/api/ws-ticket"]) {
      const missing = await req("POST", path, undefined, path.endsWith("policy") ? { policy: "auto" } : {});
      // no cookie, no bearer — auth fails (not 503)
      expect([401, 403]).toContain(missing.status);
      expect(missing.status).not.toBe(503);

      const noCsrf = await app.request(
        new Request(`http://127.0.0.1${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: jar },
          body: JSON.stringify(path.endsWith("policy") ? { policy: "auto" } : {}),
        }),
      );
      expect(noCsrf.status).toBe(403);
      expect(((await noCsrf.json()) as { detail?: { code?: string } }).detail?.code).toBe("csrf");

      const ok = await app.request(
        new Request(`http://127.0.0.1${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: jar,
            [CSRF_HEADER]: csrf,
          },
          body: JSON.stringify(path.endsWith("policy") ? { policy: "auto" } : {}),
        }),
      );
      expect(ok.status).toBe(200);
    }
    setPolicy("ask");
  });
});
