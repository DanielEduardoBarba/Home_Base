/**
 * Per-user run secret: stored in the worker user's own ~/.homebase/run-secrets
 * (0700 dir, 0600 file), never in a workspace or repo; the hook reads it as the
 * worker uid; missing file fails closed with the cause; the secret is 403 on
 * admin and gate paths; removed when the run ends. The admin secret handling in
 * .runtime is unchanged.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { app } = await import("../../src/app");
const { createBot, _resetBotsStoreForTests } = await import("../../src/bots");
const { RUNTIME_DIR } = await import("../../src/config");
const { resolveHookScript } = await import("../../src/bot_hooks");
const { setPolicy } = await import("../../src/approvals");
const { GATE_HEADER } = await import("../../src/connector_gate");
const secrets = await import("../../src/internal_secrets");
const store = await import("../../src/run_secret_store");

const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
const gid = typeof process.getgid === "function" ? process.getgid() : 1000;

describe("per-user run secret", () => {
  let tmp = "";
  let home = "";
  let ws = "";
  let botId = "";
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  const owner = () => ({ uid, gid, name: "worker", home });

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "hb-rss-"));
    home = join(tmp, "home-worker");
    mkdirSync(home);
    _resetBotsStoreForTests();
    setPolicy("ask");
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    base = `http://127.0.0.1:${server.port}`;
    const bot = await createBot({ name: "RunSecretBot" });
    botId = bot.id;
    ws = bot.workspacePath;
  });
  afterAll(() => {
    server?.stop(true);
    rmSync(tmp, { recursive: true, force: true });
  });

  // async spawn: the hook calls this same process's server, so it must not block the event loop
  const runHook = async (secretFile: string, payload: Record<string, unknown>) => {
    const p = Bun.spawn(["python3", resolveHookScript()!], {
      stdin: new TextEncoder().encode(JSON.stringify(payload)),
      env: { PATH: process.env.PATH || "/usr/bin:/bin", HOMEBASE_HOOK_URL: `${base}/api/internal/hook-approve`, HOMEBASE_HOOK_SECRET_FILE: secretFile, HOMEBASE_HOOK_BOT: botId },
      stdout: "pipe",
    });
    const text = await new Response(p.stdout).text();
    await p.exited;
    return JSON.parse(text) as { permission: string; user_message: string };
  };
  const write = { hook_event_name: "preToolUse", tool_name: "Write", tool_input: { path: "notes.md" }, workspace_roots: [""] };

  test("file lives in the worker's own folder: 0700 dirs, 0600 file, worker uid, not in the workspace, repo or .runtime", () => {
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    expect(m.file).toBe(join(home, ".homebase", "run-secrets", m.id));
    expect(statSync(join(home, ".homebase")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, ".homebase", "run-secrets")).mode & 0o777).toBe(0o700);
    const st = statSync(m.file);
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.uid).toBe(uid);
    expect(readFileSync(m.file, "utf8")).toBe(m.secret);
    expect(readFileSync(join(home, ".homebase", "run-secrets", ".gitignore"), "utf8").trim()).toBe("*");
    expect(m.file.startsWith(ws + "/")).toBe(false);
    expect(m.file.startsWith(RUNTIME_DIR + "/")).toBe(false);
    // the raw secret is not duplicated in .runtime; only the verifying record is
    expect(existsSync(join(RUNTIME_DIR, "hook_run_secrets", m.id))).toBe(false);
    expect(existsSync(join(RUNTIME_DIR, "hook_run_secrets", `${m.id}.json`))).toBe(true);
    expect(secrets.verifyRunHookSecret(m.secret)?.botId).toBe(botId);
    secrets.revokeRunHookSecret(m.id);
  });

  test("the hook reads it as the worker uid and Home Base accepts it", async () => {
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    const out = await runHook(m.file, { ...write, workspace_roots: [ws] });
    expect(out.permission).toBe("allow"); // a 403 from a bad/unread secret would deny
    secrets.revokeRunHookSecret(m.id);
  });

  test("missing file fails closed and names the cause; removal after the run also denies", async () => {
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    secrets.revokeRunHookSecret(m.id);
    const out = await runHook(m.file, { ...write, workspace_roots: [ws] });
    expect(out.permission).toBe("deny");
    expect(out.user_message).toContain("cannot read the run secret file");
    expect(out.user_message).toContain(m.file);
    expect(out.user_message).toContain("as uid");
  });

  test("the run secret is 403 on admin and gate paths", async () => {
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    for (const [path, body] of [
      ["/api/internal/sudo-prompt", { secret: m.secret, command: "true" }],
      ["/api/internal/sudo-release", { secret: m.secret, id: "x" }],
      ["/api/internal/deploy-progress", { secret: m.secret, percent: 1, step: "x" }],
      ["/api/internal/notify", { secret: m.secret, title: "forged" }],
    ] as const) {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect([path, res.status]).toEqual([path, 403]);
    }
    const gate = await fetch(`${base}/api/internal/connector-gate/${botId}/gmail`, { method: "POST", headers: { [GATE_HEADER]: m.secret, "content-type": "application/json" }, body: "{}" });
    expect(gate.status).toBe(403);
    secrets.revokeRunHookSecret(m.id);
  });

  test("end of run removes the raw file and the record", () => {
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    expect(existsSync(m.file)).toBe(true);
    secrets.revokeRunHookSecret(m.id);
    expect(existsSync(m.file)).toBe(false);
    expect(secrets.verifyRunHookSecret(m.secret)).toBeNull();
    expect(secrets.runSecretIdFromFile(m.file)).toBe(m.id);
  });

  test("boot sweep drops an expired record and its per-user file", () => {
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner(), ttlMs: 1 });
    expect(existsSync(m.file)).toBe(true);
    expect(secrets.sweepRunHookSecrets(Date.now() + 1000, [m.id])).toBeGreaterThanOrEqual(1);
    expect(existsSync(m.file)).toBe(false);
  });

  test("TTL is a few hours, not 24h; boot sweep (no live runs) drops a still-valid secret; a live id is kept", () => {
    expect(secrets.RUN_TTL_MS).toBe(4 * 60 * 60 * 1000);
    expect(secrets.RUN_TTL_MS).toBeLessThan(24 * 60 * 60 * 1000);
    const live = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    const orphan = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    expect(orphan.expiresAt - orphan.createdAt).toBe(secrets.RUN_TTL_MS);
    expect(secrets.sweepRunHookSecrets(Date.now(), [live.id])).toBeGreaterThanOrEqual(1);
    expect(existsSync(live.file)).toBe(true);
    expect(secrets.verifyRunHookSecret(live.secret)?.id).toBe(live.id);
    expect(existsSync(orphan.file)).toBe(false);
    expect(secrets.verifyRunHookSecret(orphan.secret)).toBeNull();
    // boot: no live runs → every leftover is dropped
    expect(secrets.sweepRunHookSecrets(Date.now(), [])).toBeGreaterThanOrEqual(1);
    expect(existsSync(live.file)).toBe(false);
    expect(secrets.verifyRunHookSecret(live.secret)).toBeNull();
  });

  test("a symlinked ~/.homebase is refused; nothing is written through it", () => {
    const h2 = join(tmp, "home-linked");
    const target = join(tmp, "target");
    mkdirSync(h2);
    mkdirSync(target);
    symlinkSync(target, join(h2, ".homebase"));
    expect(() => secrets.mintRunHookSecret({ cwd: ws, botId, owner: { uid, gid, name: "w", home: h2 } })).toThrow(/not a plain directory/);
    expect(readdirSync(target)).toEqual([]);
  });

  test("the root path's shell writer: 0700/0600, .gitignore, no-clobber, refuses a symlink", () => {
    const h = join(tmp, "home-sh");
    mkdirSync(h);
    const id = "a".repeat(32);
    expect(store.writeViaShell([], h, id, "SECRET").ok).toBe(true);
    const f = join(h, ".homebase", "run-secrets", id);
    expect(readFileSync(f, "utf8")).toBe("SECRET");
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(join(h, ".homebase", "run-secrets")).mode & 0o777).toBe(0o700);
    expect(store.writeViaShell([], h, id, "OTHER").ok).toBe(false); // no clobber
    expect(readFileSync(f, "utf8")).toBe("SECRET");
    const h2 = join(tmp, "home-sh-link");
    const t2 = join(tmp, "t2");
    mkdirSync(h2);
    mkdirSync(t2);
    symlinkSync(t2, join(h2, ".homebase"));
    const r = store.writeViaShell([], h2, id, "X");
    expect(r.ok).toBe(false);
    expect(r.stderr).toContain("refusing symlink");
    expect(readdirSync(t2)).toEqual([]);
  });

  test("admin secret handling is unchanged: still .runtime/hook_secret, 0600, and not the run secret", () => {
    const a = secrets.ensureAdminSecret();
    const p = join(RUNTIME_DIR, "hook_secret");
    expect(readFileSync(p, "utf8").trim()).toBe(a);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    const m = secrets.mintRunHookSecret({ cwd: ws, botId, owner: owner() });
    expect(m.secret).not.toBe(a);
    expect(secrets.verifyAdminSecret(m.secret)).toBe(false);
    expect(secrets.ensureAdminSecret()).toBe(a);
    secrets.revokeRunHookSecret(m.id);
  });
});
