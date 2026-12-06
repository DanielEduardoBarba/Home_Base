/**
 * Browser Origin must match this server. WebSocket ws/wss origins are compared
 * as http/https so a page can open a same-host socket. Missing Origin is allowed.
 */
import { describe, expect, test } from "bun:test";
import { requestOriginAllowed, assertSameOrigin } from "../../src/http";
import { Hono } from "hono";

describe("requestOriginAllowed", () => {
  test("missing Origin is allowed (non-browser)", () => {
    expect(requestOriginAllowed(new Request("http://127.0.0.1/api/ws-ticket", { method: "POST" }))).toBe(true);
    expect(requestOriginAllowed(new Request("ws://127.0.0.1/ws/cursor"))).toBe(true);
  });

  test("same-host Origin is allowed; a foreign Origin is not", () => {
    expect(
      requestOriginAllowed(
        new Request("http://10.6.0.1:8080/api/cursor/approvals/policy", {
          method: "POST",
          headers: { origin: "http://10.6.0.1:8080" },
        }),
      ),
    ).toBe(true);
    expect(
      requestOriginAllowed(
        new Request("http://10.6.0.1:8080/api/cursor/approvals/policy", {
          method: "POST",
          headers: { origin: "https://evil.example" },
        }),
      ),
    ).toBe(false);
  });

  test("ws/wss Origins match the http/https page on the same host", () => {
    expect(
      requestOriginAllowed(new Request("ws://127.0.0.1:8080/ws/cursor", { headers: { origin: "http://127.0.0.1:8080" } })),
    ).toBe(true);
    expect(
      requestOriginAllowed(new Request("wss://homebase.example/ws/cursor", { headers: { origin: "https://homebase.example" } })),
    ).toBe(true);
    expect(
      requestOriginAllowed(new Request("wss://homebase.example/ws/cursor", { headers: { origin: "https://evil.example" } })),
    ).toBe(false);
    expect(
      requestOriginAllowed(new Request("ws://127.0.0.1:8080/ws/cursor", { headers: { origin: "http://127.0.0.1:9" } })),
    ).toBe(false);
  });

  test("assertSameOrigin throws 403 csrf_origin on a mismatch and allows a match or no Origin", async () => {
    const { HttpError } = await import("../../src/auth");
    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof HttpError) return c.json({ detail: err.detail }, err.status as 403);
      return c.json({ detail: String(err) }, 500);
    });
    app.post("/api/cursor/approvals/policy", (c) => {
      assertSameOrigin(c);
      return c.json({ ok: true });
    });
    const bad = await app.request(
      new Request("http://127.0.0.1/api/cursor/approvals/policy", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(bad.status).toBe(403);
    const ok = await app.request(
      new Request("http://127.0.0.1/api/cursor/approvals/policy", {
        method: "POST",
        headers: { origin: "http://127.0.0.1" },
      }),
    );
    expect(ok.status).toBe(200);
    const none = await app.request(new Request("http://127.0.0.1/api/cursor/approvals/policy", { method: "POST" }));
    expect(none.status).toBe(200);
  });
});
