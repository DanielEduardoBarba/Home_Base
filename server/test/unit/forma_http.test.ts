import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "hb-forma-http-"));
const runtime = join(root, ".runtime");
mkdirSync(runtime, { recursive: true });
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_FORMA_DIR = join(root, "forma-dir");

const { RUNTIME_DIR } = await import("../../src/config");
const auth = await import("../../src/auth");
const F = await import("../../src/forma");
const { app } = await import("../../src/app");
const describeIso = RUNTIME_DIR.startsWith(root) ? describe : describe.skip;
const PASSWORD = "Forma-http-test-pass-ok-1!";
afterAll(() => rmSync(root, { recursive: true, force: true }));

const req = (method: string, path: string, body?: unknown, token?: string) =>
  app.fetch(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );

describeIso("/api/forma/*", () => {
  let token = "";
  const ran: string[][] = [];
  test("setup", async () => {
    auth.bootstrapPassword(PASSWORD);
    const res = await req("POST", "/api/login", { password: PASSWORD });
    token = ((await res.json()) as { token: string }).token;
    F._setFormaWhichForTests(() => true);
    F._setFormaRunnerForTests(async (argv) => {
      ran.push(argv);
      return { code: 1, stdout: "", timedOut: false };
    });
  });

  test("every route needs auth", async () => {
    for (const [m, p, b] of [
      ["GET", "/api/forma/status"],
      ["POST", "/api/forma/enabled", { enabled: true }],
      ["POST", "/api/forma/install", { confirmCommit: "x" }],
      ["POST", "/api/forma/preview", { projectId: "a", path: "a.glb" }],
      ["GET", "/api/forma/preview/0123456789abcdef.png"],
    ] as Array<[string, string, unknown?]>) {
      expect([401, 403]).toContain((await req(m, p, b)).status);
    }
  });

  test("status: off by default, shows the pinned SHA, runs nothing", async () => {
    const r = await req("GET", "/api/forma/status", undefined, token);
    expect(r.status).toBe(200);
    const j = (await r.json()) as { enabled: boolean; pinned: { commit: string }; install: { status: string } };
    expect(j.enabled).toBe(false);
    expect(j.pinned.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(j.install.status).toBe("none");
    expect(ran).toHaveLength(0);
  });

  test("install refused while off, then refused on a wrong SHA, then validation of bodies", async () => {
    const sha = F.formaPinned().commit;
    expect((await req("POST", "/api/forma/install", { confirmCommit: sha }, token)).status).toBe(409);
    expect((await req("POST", "/api/forma/enabled", { enabled: true }, token)).status).toBe(200);
    expect((await req("POST", "/api/forma/install", { confirmCommit: "deadbeef" }, token)).status).toBe(409);
    expect((await req("POST", "/api/forma/install", {}, token)).status).toBe(400);
    expect((await req("POST", "/api/forma/install", { confirmCommit: sha, extra: 1 }, token)).status).toBe(400);
    expect((await req("POST", "/api/forma/enabled", { enabled: "yes" }, token)).status).toBe(400);
    expect(ran).toHaveLength(0);
  });

  test("preview: strict body, unknown project, bad ids", async () => {
    expect((await req("POST", "/api/forma/preview", { projectId: "nope", path: "a.glb" }, token)).status).toBe(404);
    expect((await req("POST", "/api/forma/preview", { projectId: "a", path: "a.glb", view: "x" }, token)).status).toBe(400);
    expect((await req("POST", "/api/forma/preview", { projectId: "a", path: "a.glb", extra: 1 }, token)).status).toBe(400);
    expect((await req("GET", "/api/forma/preview/..%2F..%2Fetc.png", undefined, token)).status).toBe(400);
    expect((await req("GET", "/api/forma/preview/0123456789abcdef.png", undefined, token)).status).toBe(404);
  });
});
