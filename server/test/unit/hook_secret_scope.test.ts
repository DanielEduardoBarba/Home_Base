/**
 * 1.27 (H7) — the per-run hook secret is valid only for /api/internal/hook-approve.
 * The admin endpoints and connector-gate tokens use different keys; a stolen
 * hook secret must be rejected there, and must not produce an allow for a
 * gated action on its own.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";

const { app } = await import("../../src/app");
const { createBot, _resetBotsStoreForTests } = await import("../../src/bots");
const { createBotConnector, _resetBotConnectorsForTests } = await import("../../src/bot_connectors");
const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");
const { resolveHookScript } = await import("../../src/bot_hooks");
const {
  mintRunHookSecret,
  verifyRunHookSecret,
  ensureAdminSecret,
  ensureGateSecret,
  verifyAdminSecret,
} = await import("../../src/internal_secrets");
const { setPolicy } = await import("../../src/approvals");
const { gateToken, verifyGateToken, GATE_HEADER } = await import("../../src/connector_gate");

describe("H7 hook secret is scoped to hook-approve", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let ws = "";
  let botId = "";
  let runSecret = "";
  let adminSecret = "";

  beforeAll(async () => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
    setPolicy("ask");
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    base = `http://127.0.0.1:${server.port}`;
    const bot = await createBot({ name: "SecretScopeBot" });
    botId = bot.id;
    ws = bot.workspacePath;
    createBotConnector(
      botId,
      { name: "gmail", transport: "http", url: "https://gmail.example/mcp", oauthClientId: "cid" } as never,
      "human",
    );
    const minted = mintRunHookSecret({ cwd: ws, botId });
    runSecret = minted.secret;
    adminSecret = ensureAdminSecret();
    buildSdkAgentOptions({
      apiKey: "k",
      model: {},
      cwd: ws,
      customTools: {},
      mode: "agent",
      botRun: true,
      hook: {
        command: resolveHookScript()!,
        url: `${base}/api/internal/hook-approve`,
        secret: minted.secret,
        secretFile: minted.file,
        botId,
      },
    });
  });
  afterAll(() => server?.stop(true));

  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("the run secret is not the admin or gate key, and only verifyRunHookSecret accepts it", () => {
    expect(runSecret).not.toBe(adminSecret);
    expect(runSecret).not.toBe(ensureGateSecret());
    expect(verifyRunHookSecret(runSecret)?.botId).toBe(botId);
    expect(verifyRunHookSecret(adminSecret)).toBeNull();
    expect(verifyAdminSecret(runSecret)).toBe(false);
    expect(verifyAdminSecret(adminSecret)).toBe(true);
  });

  test("deploy-progress and notify from loopback reject a missing or wrong secret", async () => {
    const paths = [
      { path: "/api/internal/deploy-progress", body: { percent: 10, step: "building" } },
      { path: "/api/internal/notify", body: { title: "deploy failed", body: "no secret" } },
    ];
    for (const { path, body } of paths) {
      const missing = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-homebase-peer": "127.0.0.1" },
        body: JSON.stringify(body),
      });
      expect(missing.status).toBe(403);
      const wrong = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-homebase-peer": "127.0.0.1" },
        body: JSON.stringify({ ...body, secret: "not-the-admin-secret" }),
      });
      expect(wrong.status).toBe(403);
    }
    const ok = await fetch(`${base}/api/internal/notify`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-homebase-peer": "127.0.0.1" },
      body: JSON.stringify({ secret: adminSecret, title: "accepted" }),
    });
    expect(ok.status).toBe(200);
  });

  test("the hook secret is rejected by sudo-prompt, sudo-release, deploy-progress and notify", async () => {
    const paths: Array<{ path: string; body: Record<string, unknown> }> = [
      { path: "/api/internal/sudo-prompt", body: { secret: runSecret, command: "true" } },
      { path: "/api/internal/sudo-release", body: { secret: runSecret, id: "nope" } },
      { path: "/api/internal/deploy-progress", body: { secret: runSecret, percent: 10, step: "x" } },
      { path: "/api/internal/notify", body: { secret: runSecret, title: "forged" } },
    ];
    for (const { path, body } of paths) {
      const res = await post(path, body);
      expect([path, res.status]).toEqual([path, 403]);
    }
  });

  test("the admin secret is rejected by hook-approve", async () => {
    const res = await post("/api/internal/hook-approve", {
      secret: adminSecret,
      event: "beforeShellExecution",
      payload: { hook_event_name: "beforeShellExecution", command: "ls", cwd: ws },
    });
    expect(res.status).toBe(403);
  });

  test("holding the hook secret does not produce an allow for a gated shell or OAuth write", async () => {
    const shell = (await (await post("/api/internal/hook-approve", {
      secret: runSecret,
      event: "beforeShellExecution",
      payload: { hook_event_name: "beforeShellExecution", command: "rm -rf /", cwd: ws },
    })).json()) as { permission?: string };
    expect(shell.permission).toBe("deny");

    const write = (await (await post("/api/internal/hook-approve", {
      secret: runSecret,
      event: "beforeMCPExecution",
      payload: {
        hook_event_name: "beforeMCPExecution",
        workspace_roots: [ws],
        tool_name: "send_email",
        tool_input: "{}",
        mcp_server_name: "gmail",
        mcp_server_url: "https://gmail.example/mcp",
        url: "https://gmail.example/mcp",
      },
    })).json()) as { permission?: string };
    expect(write.permission).toBe("deny");
  });

  test("a gate token made with the hook secret is rejected; only the gate key works", () => {
    const real = gateToken(botId, "gmail");
    expect(verifyGateToken(botId, "gmail", real)).toBe(true);
    const forged = createHash("sha256").update("not-used").digest("hex");
    const spoof = createHmac("sha256", runSecret).update(`gate:${botId}:gmail`).digest("hex");
    const spoofAdmin = createHmac("sha256", adminSecret).update(`gate:${botId}:gmail`).digest("hex");
    expect(verifyGateToken(botId, "gmail", spoof)).toBe(false);
    expect(verifyGateToken(botId, "gmail", spoofAdmin)).toBe(false);
    expect(real).not.toBe(spoof);
    expect(real).not.toBe(forged);
    expect(GATE_HEADER).toBeTruthy();
  });
});
