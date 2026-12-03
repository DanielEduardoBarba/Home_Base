import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "hb-chat-clear-http-"));
const runtime = join(root, ".runtime");
mkdirSync(runtime, { recursive: true });
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = runtime;

const { RUNTIME_DIR } = await import("../../src/config");
const auth = await import("../../src/auth");
const { app } = await import("../../src/app");

const describeIso = RUNTIME_DIR.startsWith(root) ? describe : describe.skip;
const PASSWORD = "Chat-clear-test-pass-ok-1!";

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const post = (path: string, body: unknown, token?: string) =>
  app.fetch(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    }),
  );

describeIso("POST /api/chats/clear(/preview) guards", () => {
  let token = "";
  test("setup + login", async () => {
    auth.bootstrapPassword(PASSWORD);
    const res = await app.fetch(
      new Request("http://127.0.0.1/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    expect(res.status).toBe(200);
    token = ((await res.json()) as { token: string }).token;
    expect(token.length).toBeGreaterThan(16);
  });

  test("requires auth", async () => {
    for (const p of ["/api/chats/clear", "/api/chats/clear/preview"]) {
      const r = await post(p, { scope: "all", expectedCount: 0, confirm: "CLEAR ALL" });
      expect([401, 403]).toContain(r.status);
    }
  });

  test("explicit scope required; unknown scope and extra keys rejected", async () => {
    for (const body of [{}, { scope: "everything" }, { scope: "all", extra: 1 }]) {
      expect((await post("/api/chats/clear/preview", body, token)).status).toBe(400);
      expect((await post("/api/chats/clear", { ...body, expectedCount: 0 }, token)).status).toBe(400);
    }
  });

  test("scope all without the typed word is refused; workspace needs a known projectId", async () => {
    expect((await post("/api/chats/clear", { scope: "all", expectedCount: 0 }, token)).status).toBe(400);
    expect((await post("/api/chats/clear", { scope: "all", expectedCount: 0, confirm: "yes" }, token)).status).toBe(400);
    expect((await post("/api/chats/clear", { scope: "workspace", expectedCount: 0 }, token)).status).toBe(400);
    expect((await post("/api/chats/clear", { scope: "workspace", projectId: "nope", expectedCount: 0 }, token)).status).toBe(400);
    expect((await post("/api/chats/clear", { scope: "workspace", projectId: "nope" }, token)).status).toBe(400);
  });

  test("preview for all works with no workspaces", async () => {
    const r = await post("/api/chats/clear/preview", { scope: "all" }, token);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { ok: boolean; willClear: number; confirmWord: string };
    expect(j.ok).toBe(true);
    expect(j.willClear).toBe(0);
    expect(j.confirmWord).toBe("CLEAR ALL");
  });

  test("invalid keepChatIds is 400; a valid empty or short list is accepted", async () => {
    for (const keep of ["nope", [""], ["x".repeat(81)], Array.from({ length: 51 }, (_, i) => `id${i}`)]) {
      expect((await post("/api/chats/clear/preview", { scope: "all", keepChatIds: keep }, token)).status).toBe(400);
      expect(
        (await post("/api/chats/clear", { scope: "all", expectedCount: 0, confirm: "CLEAR ALL", keepChatIds: keep }, token)).status,
      ).toBe(400);
    }
    expect((await post("/api/chats/clear/preview", { scope: "all", keepChatIds: [] }, token)).status).toBe(200);
    expect((await post("/api/chats/clear/preview", { scope: "all", keepChatIds: ["abc"] }, token)).status).toBe(200);
  });
});

describeIso("POST /api/chats/open", () => {
  let token = "";
  test("setup + login", async () => {
    // reuse the already-bootstrapped password from the previous describe when it ran
    const res = await app.fetch(
      new Request("http://127.0.0.1/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
    );
    expect(res.status).toBe(200);
    token = ((await res.json()) as { token: string }).token;
  });

  test("requires auth", async () => {
    const r = await post("/api/chats/open", { clientId: "c1", chatIds: ["x"] });
    expect([401, 403]).toContain(r.status);
  });

  test("accepts a short clientId and capped chat ids; rejects bad input", async () => {
    const ok = await post("/api/chats/open", { clientId: "tab-1", chatIds: ["chat-a", "chat-b"] }, token);
    expect(ok.status).toBe(200);
    const j = (await ok.json()) as { ok: boolean; chatIds: string[]; ttlMs: number };
    expect(j.ok).toBe(true);
    expect(j.chatIds).toEqual(["chat-a", "chat-b"]);
    expect(j.ttlMs).toBe(3 * 60 * 1000);

    for (const body of [
      {},
      { clientId: "", chatIds: [] },
      { clientId: "bad id", chatIds: ["x"] },
      { clientId: "c1", chatIds: [""] },
      { clientId: "c1", chatIds: ["x".repeat(81)] },
      { clientId: "c1", chatIds: Array.from({ length: 51 }, (_, i) => `id${i}`) },
      { clientId: "c1", chatIds: ["x"], extra: 1 },
    ]) {
      expect((await post("/api/chats/open", body, token)).status).toBe(400);
    }

    const cleared = await post("/api/chats/open", { clientId: "tab-1", chatIds: [] }, token);
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as { chatIds: string[] }).chatIds).toEqual([]);
  });
});
