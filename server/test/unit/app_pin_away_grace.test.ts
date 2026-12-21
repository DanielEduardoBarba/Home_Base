import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "hb-pin-away-grace-"));
const runtime = join(root, ".runtime");
mkdirSync(runtime, { recursive: true });
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = runtime;
delete process.env.HOMEBASE_TRUSTED_PROXIES;

const { RUNTIME_DIR } = await import("../../src/config");
const auth = await import("../../src/auth");
const mcp = await import("../../src/mcp_server");
const pin = await import("../../src/app_pin");
const { app } = await import("../../src/app");
const cookies = await import("../../src/session_cookie");

// test/preload.ts may already have pinned RUNTIME_DIR to its own tmp dir; either is
// isolated — only the real checkout's .runtime is off limits.
const describeIso = RUNTIME_DIR.startsWith(tmpdir()) ? describe : describe.skip;

const PASSWORD = "PinAwayGrace1!";
const PIN = "4242";
const PIN_PATH = join(RUNTIME_DIR, "app_pin.json");

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function resetPin(): void {
  if (pin.isAppPinEnabled()) {
    if (pin.isAppPinLocked()) pin.unlockAppPin(PIN);
    pin.clearAppPin(PIN);
  }
  pin.setAppPin(PIN);
  pin.setAppPinAwayGraceMs(pin.DEFAULT_AWAY_GRACE_MS);
}

function setCookieLines(res: Response): string[] {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

async function loginSession(): Promise<{ cookie: string; csrf: string }> {
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  const res = await app.request(
    new Request("http://127.0.0.1/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { csrfToken?: string };
  const lines = setCookieLines(res);
  const csrfLine = lines.find((l) =>
    l.toLowerCase().startsWith(`${cookies.CSRF_COOKIE}=`.toLowerCase()),
  );
  return {
    cookie: lines.map((l) => l.split(";")[0]).filter(Boolean).join("; "),
    csrf:
      body.csrfToken ||
      decodeURIComponent(csrfLine?.split("=")[1]?.split(";")[0] || ""),
  };
}

function post(
  path: string,
  session: { cookie: string; csrf: string },
  body?: unknown,
  extra?: Record<string, string>,
): Promise<Response> {
  return Promise.resolve(
    app.request(
      new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: session.cookie,
          "x-csrf-token": session.csrf,
          ...(extra || {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    ),
  );
}

describeIso("App PIN away grace — server-enforced deadline", () => {
  beforeEach(() => resetPin());

  test("past the grace the server reports locked even if the page never comes back", () => {
    const t0 = 1_000_000_000_000;
    expect(pin.markAppPinAway(t0)).toEqual({ locked: false });
    expect(pin.isAppPinLocked(t0 + 29_999)).toBe(false);
    expect(pin.appPinStatus(t0 + 29_999).locked).toBe(false);
    // No present / return call — only a later status read or request.
    expect(pin.appPinStatus(t0 + 30_000).locked).toBe(true);
    expect(pin.isAppPinLocked(t0 + 30_001)).toBe(true);
    // Latched on disk: a later present (or a clock read inside the window) cannot clear it.
    expect(pin.markAppPinPresent(t0 + 30_002)).toEqual({ locked: true });
    expect(pin.isAppPinLocked(t0)).toBe(true);
    expect(() => pin.unlockAppPin("0000")).toThrow();
    expect(pin.unlockAppPin(PIN)).toEqual({ locked: false });
    expect(pin.isAppPinLocked()).toBe(false);
  });

  test("back within the grace clears the away record and stays unlocked", () => {
    const t0 = 1_000_000_000_000;
    pin.markAppPinAway(t0);
    expect(pin.markAppPinPresent(t0 + 10_000)).toEqual({ locked: false });
    // Away record gone: no deadline left to trip.
    expect(pin.isAppPinLocked(t0 + 10 * 60_000)).toBe(false);
  });

  test("repeat away reports never extend the window", () => {
    const t0 = 1_000_000_000_000;
    pin.markAppPinAway(t0);
    pin.markAppPinAway(t0 + 20_000);
    expect(pin.isAppPinLocked(t0 + 30_000)).toBe(true);
  });

  test("grace 0 locks on hide; deadline uses the configured grace", () => {
    const t0 = 1_000_000_000_000;
    pin.setAppPinAwayGraceMs(0);
    expect(pin.markAppPinAway(t0)).toEqual({ locked: true });
    expect(pin.isAppPinLocked(t0)).toBe(true);
    pin.unlockAppPin(PIN);

    pin.setAppPinAwayGraceMs(5 * 60_000);
    pin.markAppPinAway(t0);
    expect(pin.isAppPinLocked(t0 + 4 * 60_000)).toBe(false);
    expect(pin.isAppPinLocked(t0 + 5 * 60_000)).toBe(true);
  });

  test("server clock moving backwards past awayAt fails closed", () => {
    const t0 = 1_000_000_000_000;
    pin.markAppPinAway(t0);
    expect(pin.isAppPinLocked(t0 - 1)).toBe(true);
  });

  test("explicit lock (pagehide) is immediate regardless of grace", () => {
    pin.setAppPinAwayGraceMs(pin.MAX_AWAY_GRACE_MS);
    pin.markAppPinAway();
    expect(pin.lockAppPin()).toEqual({ locked: true });
    expect(pin.isAppPinLocked()).toBe(true);
  });

  test("grace setter rejects NaN, negative, fractional, huge and non-number values", () => {
    for (const bad of [Number.NaN, -1, 1.5, pin.MAX_AWAY_GRACE_MS + 1, Infinity, "30000", null]) {
      expect(() => pin.setAppPinAwayGraceMs(bad)).toThrow();
    }
    expect(pin.setAppPinAwayGraceMs(0)).toEqual({ awayGraceMs: 0 });
    expect(pin.setAppPinAwayGraceMs(pin.MAX_AWAY_GRACE_MS)).toEqual({
      awayGraceMs: pin.MAX_AWAY_GRACE_MS,
    });
    expect(pin.DEFAULT_AWAY_GRACE_MS).toBe(30_000);
    expect(pin.MAX_AWAY_GRACE_MS).toBe(600_000);
  });

  test("grace survives set/clear PIN; tampered file values fall back to default", () => {
    pin.setAppPinAwayGraceMs(90_000);
    pin.clearAppPin(PIN);
    pin.setAppPin(PIN);
    expect(pin.appPinStatus().awayGraceMs).toBe(90_000);
    for (const tampered of [10 ** 12, -5, "999999", null]) {
      const raw = JSON.parse(readFileSync(PIN_PATH, "utf8"));
      raw.awayGraceMs = tampered;
      writeFileSync(PIN_PATH, JSON.stringify(raw));
      expect(pin.appPinStatus().awayGraceMs).toBe(pin.DEFAULT_AWAY_GRACE_MS);
    }
  });
});

describeIso("App PIN away grace — routes", () => {
  beforeEach(() => resetPin());

  test("status exposes awayGraceMs and never the PIN, hash or salt", async () => {
    const session = await loginSession();
    const res = await app.request(
      new Request("http://127.0.0.1/api/app-pin/status", {
        headers: { cookie: session.cookie },
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.awayGraceMs).toBe(30_000);
    expect(body.locked).toBe(false);
    const file = JSON.parse(readFileSync(PIN_PATH, "utf8")) as { salt: string; hash: string };
    expect(text).not.toContain(file.salt);
    expect(text).not.toContain(file.hash);
    expect(text).not.toContain(PIN);
    expect(text).not.toContain("awayAt");
  });

  test("away then deadline: status reports locked, present and grace edits get 423", async () => {
    const session = await loginSession();
    const away = await post("/api/app-pin/away", session);
    expect(away.status).toBe(200);
    expect(((await away.json()) as { locked: boolean }).locked).toBe(false);

    // Page never comes back; the deadline passes on the server.
    expect(pin.isAppPinLocked(Date.now() + 30_001)).toBe(true);

    const status = await app.request(
      new Request("http://127.0.0.1/api/app-pin/status", {
        headers: { cookie: session.cookie },
      }),
    );
    expect(((await status.json()) as { locked: boolean }).locked).toBe(true);
    expect((await post("/api/app-pin/present", session)).status).toBe(423);
    expect((await post("/api/app-pin/away-grace", session, { awayGraceMs: 600_000 })).status).toBe(423);
    expect(pin.appPinStatus().awayGraceMs).toBe(30_000);
  });

  test("present within the grace keeps the session open", async () => {
    const session = await loginSession();
    expect((await post("/api/app-pin/away", session)).status).toBe(200);
    const present = await post("/api/app-pin/present", session);
    expect(present.status).toBe(200);
    expect(((await present.json()) as { locked: boolean }).locked).toBe(false);
    expect(pin.isAppPinLocked(Date.now() + 10 * 60_000)).toBe(false);
  });

  test("away-grace route validates on the server", async () => {
    const session = await loginSession();
    for (const bad of [-1, 1.5, 600_001, "30000", null]) {
      const res = await post("/api/app-pin/away-grace", session, { awayGraceMs: bad });
      expect(res.status).toBe(400);
    }
    const huge = await app.request(
      new Request("http://127.0.0.1/api/app-pin/away-grace", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: session.cookie,
          "x-csrf-token": session.csrf,
        },
        body: '{"awayGraceMs": 1e400}',
      }),
    );
    expect(huge.status).toBe(400);
    const ok = await post("/api/app-pin/away-grace", session, { awayGraceMs: 120_000 });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { awayGraceMs: number }).awayGraceMs).toBe(120_000);
  });

  test("away-grace refuses cross-origin, missing CSRF, no session and MCP bearer", async () => {
    const session = await loginSession();
    const cross = await post("/api/app-pin/away-grace", session, { awayGraceMs: 0 }, {
      origin: "https://evil.example",
    });
    expect(cross.status).toBe(403);

    const noCsrf = await app.request(
      new Request("http://127.0.0.1/api/app-pin/away-grace", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: session.cookie },
        body: JSON.stringify({ awayGraceMs: 0 }),
      }),
    );
    expect(noCsrf.status).toBe(403);

    const anon = await app.request(
      new Request("http://127.0.0.1/api/app-pin/away-grace", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ awayGraceMs: 0 }),
      }),
    );
    expect([401, 403]).toContain(anon.status);

    const minted = mcp.mintMcpToken("pin-away-grace-block");
    const viaMcp = await app.request(
      new Request("http://127.0.0.1/api/app-pin/away-grace", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${minted.accessToken}`,
        },
        body: JSON.stringify({ awayGraceMs: 0 }),
      }),
    );
    expect(viaMcp.status).toBe(403);
    expect(pin.appPinStatus().awayGraceMs).toBe(30_000);
  });
});
