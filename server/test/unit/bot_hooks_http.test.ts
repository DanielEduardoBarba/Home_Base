/**
 * 1.26 — real HTTP round-trip for the public bot webhook route, served by
 * Bun.serve on an ephemeral port (no cookie, no CSRF token, no MCP token:
 * the per-trigger HMAC signature is the only credential).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
// test/preload.ts already points every suite at a throwaway runtime, so this
// file runs in the full suite (no per-file HOMEBASE_RUNTIME isolation needed).
const { app } = await import("../../src/app");
const { createBot } = await import("../../src/bots");
const { _setTriggerWakeForTests, createBotTrigger, signWebhookBody, getBotTrigger } = await import(
  "../../src/bot_triggers"
);

describe("POST /hooks/bots/:triggerId over real HTTP", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let triggerId = "";
  let secret = "";
  const wakes: Array<{ botId: string; prompt: string }> = [];
  let botId = "";

  beforeAll(async () => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    base = `http://127.0.0.1:${server.port}`;
    _setTriggerWakeForTests(async (w) => {
      wakes.push({ botId: w.botId, prompt: w.prompt });
      return { ok: true };
    });
    const bot = await createBot({ name: "HttpHookBot" });
    botId = bot.id;
    const made = createBotTrigger(bot.id, {
      kind: "webhook",
      name: "ci",
      wakePrompt: "CI says something.",
      events: ["push"],
      cooldownMs: 10_000,
    });
    triggerId = made.trigger.id;
    secret = made.signingSecret!;
  });

  afterAll(() => {
    _setTriggerWakeForTests(null);
    server?.stop(true);
  });

  const hook = (id: string, body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/hooks/bots/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body,
    });

  test("server is really listening on an ephemeral port", () => {
    expect(server.port).toBeGreaterThan(0);
  });

  test("unsigned / wrongly signed / unknown trigger are refused without detail", async () => {
    const body = JSON.stringify({ ref: "refs/heads/main" });
    const unsigned = await hook(triggerId, body, { "x-github-event": "push" });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.text()).not.toContain(secret);
    const wrong = await hook(triggerId, body, {
      "x-github-event": "push",
      "x-hub-signature-256": signWebhookBody("not-the-secret", body),
    });
    expect(wrong.status).toBe(401);
    const unknown = await hook("bt_does_not_exist", body, {
      "x-hub-signature-256": signWebhookBody(secret, body),
    });
    expect(unknown.status).toBe(404);
    expect(wakes).toHaveLength(0);
  });

  test("correctly signed GitHub push from a foreign Origin wakes the bot once (HMAC, not cookies/CSRF)", async () => {
    const body = JSON.stringify({
      ref: "refs/heads/main",
      repository: { full_name: "owner/repo" },
      commits: [{ id: "0123456789abcdef", message: "ship it" }],
    });
    const res = await hook(triggerId, body, {
      "x-github-event": "push",
      "x-github-delivery": "deliv-1",
      "x-hub-signature-256": signWebhookBody(secret, body),
      origin: "https://evil.example",
    });
    expect(res.status).toBe(202);
    expect(((await res.json()) as { woke: boolean }).woke).toBe(true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.botId).toBe(botId);
    expect(wakes[0]!.prompt).toContain("repo: owner/repo");
    expect(getBotTrigger(triggerId)!.lastFiredAt).toBeGreaterThan(0);

    // Same delivery replayed: accepted but ignored.
    const replay = await hook(triggerId, body, {
      "x-github-event": "push",
      "x-github-delivery": "deliv-1",
      "x-hub-signature-256": signWebhookBody(secret, body),
    });
    expect(((await replay.json()) as { reason: string }).reason).toBe("duplicate");
    expect(wakes).toHaveLength(1);
  });

  test("oversized bodies get 413 before any work", async () => {
    const big = JSON.stringify({ pad: "x".repeat(300_000) });
    const res = await hook(triggerId, big, { "x-hub-signature-256": signWebhookBody(secret, big) });
    expect(res.status).toBe(413);
    expect(wakes).toHaveLength(1);
  });

  test("the operator trigger API stays behind auth", async () => {
    const list = await fetch(`${base}/api/bots/${botId}/triggers`);
    // 401/403 when a password exists, 503 before first-run setup — never 2xx.
    expect([401, 403, 503]).toContain(list.status);
    const create = await fetch(`${base}/api/bots/${botId}/triggers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "webhook", wakePrompt: "x" }),
    });
    expect([401, 403, 503]).toContain(create.status);
  });
});
