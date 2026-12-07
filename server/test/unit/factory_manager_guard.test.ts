/**
 * The hidden Floor Manager is unreachable on generic bot paths (F1-AC28).
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { botChatSend, updateBot, _resetBotsStoreForTests } from "../../src/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { getFloorManager } from "../../src/factory/bots";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { buildMcpTools, MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const PASSWORD = "Factory-manager-guard-ok-1!";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function cookieWrite(path: string, token: string, method: string, body?: unknown) {
  const csrf = "csrf-manager-guard";
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
        authorization: `Bearer ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

describe("hidden Floor Manager guard", () => {
  test("generic HTTP mutations and MCP bot tools cannot drive the Floor Manager", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await cookieWrite("/api/factory/floors", session.token, "POST", {
      name: "GuardFloor",
      idea: "manager stays internal",
      isDevcon1: false,
    });
    // Factory writes refuse Authorization even when a cookie is also present.
    expect(created.status).toBe(403);

    const csrf = "csrf-manager-guard";
    const ok = await app.request(
      new Request("http://127.0.0.1/api/factory/floors", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ name: "GuardFloor", idea: "manager stays internal", isDevcon1: false }),
      }),
    );
    expect(ok.status).toBe(200);
    const floorId = ((await ok.json()) as { floor: { id: string } }).floor.id;
    const mgr = getFloorManager(floorId)!;
    expect(mgr.factoryRole).toBe("floor_manager");

    const bearer = `Bearer ${session.token}`;
    for (const [method, path, body] of [
      ["POST", `/api/bots/${mgr.id}/chat`, { prompt: "hi" }],
      ["PATCH", `/api/bots/${mgr.id}`, { name: "Renamed", instructions: "nope" }],
      ["POST", `/api/bots/${mgr.id}/memory`, { text: "note", kind: "fact" }],
      ["DELETE", `/api/bots/${mgr.id}`, {}],
    ] as const) {
      const res = await app.request(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            authorization: bearer,
          },
          body: JSON.stringify(body),
        }),
      );
      expect(res.status).toBe(404);
    }
    expect(getFloorManager(floorId)!.name).toBe(mgr.name);
    await expect(botChatSend({ botId: mgr.id, prompt: "hi" })).rejects.toThrow(/Floor/);
    expect(() => updateBot(mgr.id, { instructions: "changed" })).toThrow(/Floor/);

    const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, bots: true });
    const call = (name: string, args: Record<string, unknown>) =>
      mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, () =>
        tools[name]!.execute(args),
      );
    for (const [name, args] of [
      ["homebase_bot_chat_send", { botId: mgr.id, prompt: "hi" }],
      ["homebase_bot_update", { botId: mgr.id, name: "Nope" }],
      ["homebase_bot_rename", { botId: mgr.id, slug: "not-the-manager" }],
      ["homebase_bot_memory_add", { botId: mgr.id, text: "secret note", kind: "fact" }],
      ["homebase_bot_get", { botId: mgr.id }],
      ["homebase_bot_delete", { botId: mgr.id }],
    ] as const) {
      const text = String(await call(name, args));
      expect(text.toLowerCase()).toMatch(/not found|floor/);
      expect(text).not.toMatch(/"ok":true/);
    }
    expect(getFloorManager(floorId)!.id).toBe(mgr.id);
  });
});
