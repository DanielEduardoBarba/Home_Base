import { describe, expect, test } from "bun:test";
import { app } from "../../src/app";

describe("parity health/version", () => {
  test("GET /api/health shape", async () => {
    const res = await app.request("http://localhost/api/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(typeof body.version).toBe("string");
    expect(Object.keys(body).sort()).toEqual(["ok", "version"]);
  });

  test("GET /api/version shape", async () => {
    const res = await app.request("http://localhost/api/version");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.version).toBe("string");
    expect(typeof body.backup).toBe("boolean");
    // Must come from real VERSION source (BUNDLE_ROOT / ROOT / share).
    const { readVersion } = await import("../../src/config");
    expect(body.version).toBe(readVersion());
  });
});
