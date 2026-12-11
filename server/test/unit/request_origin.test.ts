/**
 * Browser Origin must match this server. WebSocket ws/wss origins are compared
 * as http/https so a page can open a same-host socket. Missing Origin is allowed.
 * Behind a trusted proxy, X-Forwarded-Proto/Host are used; untrusted peers cannot
 * spoof those headers to pass the check.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { requestOriginAllowed, assertSameOrigin, PEER_IP_HEADER } from "../../src/http";
import { Hono } from "hono";
import { HttpError } from "../../src/auth";

const PROXY = "10.0.0.1";
const UNTRUSTED = "203.0.113.9";
const PUBLIC_HOST = "hb.example.com";

function withTrustedProxies(fn: () => void): void {
  const prev = process.env.HOMEBASE_TRUSTED_PROXIES;
  process.env.HOMEBASE_TRUSTED_PROXIES = PROXY;
  try {
    fn();
  } finally {
    if (prev == null) delete process.env.HOMEBASE_TRUSTED_PROXIES;
    else process.env.HOMEBASE_TRUSTED_PROXIES = prev;
  }
}

function wsBehindProxy(peer: string, extra?: Record<string, string>): Request {
  return new Request("ws://127.0.0.1:8080/ws/cursor", {
    headers: {
      origin: `https://${PUBLIC_HOST}`,
      "x-forwarded-proto": "https",
      "x-forwarded-host": PUBLIC_HOST,
      [PEER_IP_HEADER]: peer,
      ...extra,
    },
  });
}

function restLogin(peer: string, origin = `https://${PUBLIC_HOST}`): Request {
  return new Request("http://127.0.0.1:8080/api/login", {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      "x-forwarded-proto": "https",
      "x-forwarded-host": PUBLIC_HOST,
      [PEER_IP_HEADER]: peer,
    },
    body: JSON.stringify({ password: "x" }),
  });
}

describe("requestOriginAllowed", () => {
  afterEach(() => {
    delete process.env.HOMEBASE_TRUSTED_PROXIES;
  });

  test("missing Origin is allowed (non-browser)", () => {
    expect(requestOriginAllowed(new Request("http://127.0.0.1/api/ws-ticket", { method: "POST" }))).toBe(true);
    expect(requestOriginAllowed(new Request("ws://127.0.0.1/ws/cursor"))).toBe(true);
  });

  test("the literal Origin null is rejected", () => {
    expect(requestOriginAllowed(new Request("http://127.0.0.1/ws/cursor", { headers: { origin: "null" } }))).toBe(false);
    expect(requestOriginAllowed(new Request("ws://127.0.0.1/ws/cursor", { headers: { origin: "null" } }))).toBe(false);
  });

  test("direct paths stay allowed: localhost, 127.0.0.1, 10.6.0.1:8080, :8443 https", () => {
    const allowed: Array<[string, string]> = [
      ["http://localhost/api/login", "http://localhost"],
      ["ws://localhost/ws/cursor", "http://localhost"],
      ["http://127.0.0.1/api/login", "http://127.0.0.1"],
      ["ws://127.0.0.1/ws/cursor", "http://127.0.0.1"],
      ["http://10.6.0.1:8080/api/cursor/approvals/policy", "http://10.6.0.1:8080"],
      ["ws://10.6.0.1:8080/ws/cursor", "http://10.6.0.1:8080"],
      ["https://10.6.0.1:8443/api/login", "https://10.6.0.1:8443"],
      ["wss://10.6.0.1:8443/ws/cursor", "https://10.6.0.1:8443"],
    ];
    for (const [url, origin] of allowed) {
      expect(requestOriginAllowed(new Request(url, { headers: { origin } }))).toBe(true);
    }
  });

  test("Tailscale, LAN, and VPN hosts are allowed when the Origin matches", () => {
    const allowed: Array<[string, string]> = [
      ["http://host.example.ts.net:8080/api/login", "http://host.example.ts.net:8080"],
      ["ws://host.example.ts.net:8080/ws/cursor", "http://host.example.ts.net:8080"],
      ["http://100.64.1.2:8080/api/login", "http://100.64.1.2:8080"],
      ["http://100.127.255.254:8080/api/health", "http://100.127.255.254:8080"],
      ["http://192.168.1.201:8080/api/login", "http://192.168.1.201:8080"],
      ["http://10.6.0.1:8080/api/login", "http://10.6.0.1:8080"],
      ["http://10.6.0.4:8080/api/login", "http://10.6.0.4:8080"],
    ];
    for (const [url, origin] of allowed) {
      expect(requestOriginAllowed(new Request(url, { headers: { origin } }))).toBe(true);
    }
    expect(
      requestOriginAllowed(
        new Request("http://host.example.ts.net:8080/api/login", {
          headers: { origin: "http://evil.example" },
        }),
      ),
    ).toBe(false);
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

  test("scheme, port, subdomain, and localhost.evil.com mismatches are rejected", () => {
    expect(
      requestOriginAllowed(new Request("http://127.0.0.1:8080/ws/cursor", { headers: { origin: "https://127.0.0.1:8080" } })),
    ).toBe(false);
    expect(
      requestOriginAllowed(new Request("ws://127.0.0.1:8080/ws/cursor", { headers: { origin: "http://127.0.0.1:9" } })),
    ).toBe(false);
    expect(
      requestOriginAllowed(new Request("https://example.com/api/login", { headers: { origin: "https://app.example.com" } })),
    ).toBe(false);
    expect(
      requestOriginAllowed(new Request("http://localhost/api/login", { headers: { origin: "http://localhost.evil.com" } })),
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
  });

  test("https Origin against a ws backend behind a trusted proxy is allowed; the same headers from an untrusted peer are not", () => {
    withTrustedProxies(() => {
      expect(requestOriginAllowed(wsBehindProxy(PROXY))).toBe(true);
      expect(requestOriginAllowed(wsBehindProxy(UNTRUSTED))).toBe(false);
      // Peer passed explicitly (the WS upgrade path) and not via the request header.
      const noPeerHeader = new Request("ws://127.0.0.1:8080/ws/cursor", {
        headers: {
          origin: `https://${PUBLIC_HOST}`,
          "x-forwarded-proto": "https",
          "x-forwarded-host": PUBLIC_HOST,
        },
      });
      expect(requestOriginAllowed(noPeerHeader, PROXY)).toBe(true);
      expect(requestOriginAllowed(noPeerHeader, UNTRUSTED)).toBe(false);
    });
  });

  test("assertSameOrigin on a REST POST is allowed behind a trusted proxy and 403 from an untrusted peer", async () => {
    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof HttpError) return c.json({ detail: err.detail }, err.status as 403);
      return c.json({ detail: String(err) }, 500);
    });
    // Same guard as app.ts:550/612/622/705 (login, bootstrap, password, pin unlock).
    app.post("/api/login", (c) => {
      assertSameOrigin(c);
      return c.json({ ok: true });
    });

    const prev = process.env.HOMEBASE_TRUSTED_PROXIES;
    process.env.HOMEBASE_TRUSTED_PROXIES = PROXY;
    try {
      const allowed = await app.request(restLogin(PROXY));
      expect(allowed.status).toBe(200);

      const spoofed = await app.request(restLogin(UNTRUSTED));
      expect(spoofed.status).toBe(403);
      expect(((await spoofed.json()) as { detail?: { code?: string } }).detail?.code).toBe("csrf_origin");
    } finally {
      if (prev == null) delete process.env.HOMEBASE_TRUSTED_PROXIES;
      else process.env.HOMEBASE_TRUSTED_PROXIES = prev;
    }
  });

  test("assertSameOrigin throws 403 csrf_origin on a mismatch and allows a match or no Origin", async () => {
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
