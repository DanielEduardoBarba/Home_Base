/**
 * 1.27 QA round 4 on 58dbcdf: exact connector-name match, runtime 0700 /
 * secrets 0600, hook fails closed when it cannot read its run secret,
 * /api/version shows hook status only, no-listener fail-open never covers an
 * empty request.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { app } = await import("../../src/app");
const { createBot, _resetBotsStoreForTests } = await import("../../src/bots");
const { createBotConnector, _resetBotConnectorsForTests } = await import("../../src/bot_connectors");
const { decideOauthConnectorHook, isHomebaseCustomMcp } = await import("../../src/oauth_connector_policy");
const { ensureRuntimeDirs, grantSeatBrowserRuntimeAccess, RUNTIME_DIR } =
  await import("../../src/config");
const { ensureAdminSecret } = await import("../../src/internal_secrets");
const { requestApproval, setPolicy } = await import("../../src/approvals");
const { resolveHookScript } = await import("../../src/bot_hooks");

describe("exact connector-name match", () => {
  let ws = "";
  let botId = "";
  beforeAll(async () => {
    _resetBotsStoreForTests();
    _resetBotConnectorsForTests();
    const bot = await createBot({ name: "ExactMatchBot" });
    botId = bot.id;
    ws = bot.workspacePath;
    createBotConnector(botId, { name: "notes", transport: "http", url: "https://notes.example/mcp" } as never, "human");
    createBotConnector(botId, { name: "gmail", transport: "http", url: "https://gmail.example/mcp", oauthClientId: "cid" } as never, "human");
  });
  const call = (server: string, tool: string) =>
    decideOauthConnectorHook({
      event: "beforeMCPExecution",
      tool,
      command: "",
      cwd: ws,
      botId,
      payload: { hook_event_name: "beforeMCPExecution", workspace_roots: [ws], tool_name: tool, mcp_server_name: server },
    });

  test("custom-user-tools is exact; custom-user-tools-x is not Home Base's", () => {
    expect(isHomebaseCustomMcp("custom-user-tools")).toBe(true);
    expect(isHomebaseCustomMcp("custom-user-tools-evil")).toBe(false);
    expect(call("custom-user-tools", "anything")).toBeNull();
    expect(call("custom-user-tools-evil", "anything")?.permission).toBe("deny");
  });

  test("a named server never borrows another connector by tool prefix", () => {
    expect(call("notes", "notes_write")).toBeNull(); // exact name: non-OAuth, draft gate handles it
    expect(call("evil", "notes_write")?.permission).toBe("deny");
    expect(call("notes-2", "notes_write")?.permission).toBe("deny");
    expect(call("evil", "gmail_send")?.permission).toBe("deny");
  });
});

describe("runtime folder 0700, secret files 0600", () => {
  test("loosened modes are tightened by ensureRuntimeDirs", () => {
    ensureAdminSecret();
    const secret = join(RUNTIME_DIR, "hook_secret");
    chmodSync(RUNTIME_DIR, 0o755);
    chmodSync(secret, 0o644);
    ensureRuntimeDirs();
    // With a seat ACL (mask::x for browser traverse), st_mode group bits mirror
    // the mask → 0710 is normal; other must stay closed.
    const runtimeMode = statSync(RUNTIME_DIR).mode & 0o777;
    expect(runtimeMode & 0o700).toBe(0o700);
    expect(runtimeMode & 0o007).toBe(0);
    expect(statSync(secret).mode & 0o777).toBe(0o600);
  });

  test("new admin/gate secrets are created 0600", () => {
    const { ensureGateSecret } = require("../../src/internal_secrets") as typeof import("../../src/internal_secrets");
    ensureGateSecret();
    expect(statSync(join(RUNTIME_DIR, "gate_secret")).mode & 0o777).toBe(0o600);
    expect(statSync(join(RUNTIME_DIR, "hook_secret")).mode & 0o777).toBe(0o600);
  });

  test("grantSeatBrowserRuntimeAccess clears stuck ACL mask::--- for seat traverse", () => {
    const setfacl = Bun.which("setfacl");
    const getfacl = Bun.which("getfacl");
    if (!setfacl || !getfacl) return;
    const seat =
      String(
        spawnSync("id", ["-un"], { encoding: "utf8" }).stdout || "",
      ).trim() || "daniel";
    mkdirSync(join(RUNTIME_DIR, "browser"), { recursive: true });
    // Field failure: named-user entry present but mask::--- → effective ---.
    spawnSync(
      setfacl,
      ["-m", `u:${seat}:r-x`, "-m", "m::---", RUNTIME_DIR],
      { encoding: "utf8" },
    );
    const before = String(
      spawnSync(getfacl, ["-p", RUNTIME_DIR], { encoding: "utf8" }).stdout ||
        "",
    );
    expect(before).toMatch(/mask::---/);
    let after = "";
    for (let i = 0; i < 4; i++) {
      if (i > 0) {
        spawnSync(
          setfacl,
          ["-m", `u:${seat}:r-x`, "-m", "m::---", RUNTIME_DIR],
          { encoding: "utf8" },
        );
      }
      grantSeatBrowserRuntimeAccess();
      after = String(
        spawnSync(getfacl, ["-p", RUNTIME_DIR], { encoding: "utf8" }).stdout ||
          "",
      );
      if (!/mask::---/.test(after) && /mask::--x/.test(after)) break;
    }
    expect(after).not.toMatch(/mask::---/);
    expect(after).toMatch(new RegExp(`user:${seat}:--x`));
    expect(after).toMatch(/mask::--x/);
  });

  test("grant still works with SUDO_USER/HOMEBASE_SEAT_USER cleared (systemd-like)", () => {
    const setfacl = Bun.which("setfacl");
    const getfacl = Bun.which("getfacl");
    if (!setfacl || !getfacl) return;
    const seat =
      String(
        spawnSync("id", ["-un"], { encoding: "utf8" }).stdout || "",
      ).trim() || "daniel";
    mkdirSync(join(RUNTIME_DIR, "browser"), { recursive: true });
    const prevSudo = process.env.SUDO_USER;
    const prevSeat = process.env.HOMEBASE_SEAT_USER;
    const prevView = process.env.HOMEBASE_VIEW_UID;
    delete process.env.SUDO_USER;
    delete process.env.HOMEBASE_SEAT_USER;
    delete process.env.HOMEBASE_VIEW_UID;
    try {
      // Retry: a concurrent homebase SDK worker may chmod .runtime mid-test.
      let after = "";
      for (let i = 0; i < 4; i++) {
        spawnSync(
          setfacl,
          ["-m", `u:${seat}:r-x`, "-m", "m::---", RUNTIME_DIR],
          { encoding: "utf8" },
        );
        grantSeatBrowserRuntimeAccess();
        after = String(
          spawnSync(getfacl, ["-p", RUNTIME_DIR], { encoding: "utf8" })
            .stdout || "",
        );
        if (!/mask::---/.test(after) && new RegExp(`user:${seat}:--x`).test(after)) {
          break;
        }
      }
      expect(after).not.toMatch(/mask::---/);
      expect(after).toMatch(new RegExp(`user:${seat}:--x`));
    } finally {
      if (prevSudo === undefined) delete process.env.SUDO_USER;
      else process.env.SUDO_USER = prevSudo;
      if (prevSeat === undefined) delete process.env.HOMEBASE_SEAT_USER;
      else process.env.HOMEBASE_SEAT_USER = prevSeat;
      if (prevView === undefined) delete process.env.HOMEBASE_VIEW_UID;
      else process.env.HOMEBASE_VIEW_UID = prevView;
    }
  });
});

describe("hook cannot read its run secret: fails closed with the cause", () => {
  let tmp = "";
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "hb-secret-"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const run = (secretFile: string) => {
    const r = Bun.spawnSync(["python3", resolveHookScript()!], {
      stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "beforeShellExecution", command: "ls" })),
      env: { PATH: process.env.PATH || "/usr/bin:/bin", HOMEBASE_HOOK_URL: "http://127.0.0.1:9/never", HOMEBASE_HOOK_SECRET_FILE: secretFile },
      stdout: "pipe",
    });
    return JSON.parse(new TextDecoder().decode(r.stdout)) as { permission: string; user_message: string; agent_message: string };
  };

  test("missing secret file", () => {
    const out = run(join(tmp, "nope"));
    expect(out.permission).toBe("deny");
    expect(out.user_message).toContain("cannot read the run secret file");
    expect(out.user_message).toContain("as uid");
    expect(out.agent_message).toContain("cannot read its run secret");
  });

  test("unreadable (a directory, or no permission)", () => {
    const d = join(tmp, "dir");
    mkdirSync(d);
    expect(run(d).user_message).toContain("cannot read the run secret file");
    const f = join(tmp, "locked");
    writeFileSync(f, "s3cret");
    chmodSync(f, 0o000);
    const out = run(f);
    // root can still read a 000 file; anyone else must be denied with the cause
    if (typeof process.getuid === "function" && process.getuid() !== 0) expect(out.user_message).toContain("cannot read the run secret file");
    expect(out.permission).toBe("deny"); // no server reachable either way
  });

  test("empty secret file", () => {
    const f = join(tmp, "empty");
    writeFileSync(f, "");
    expect(run(f).user_message).toContain("is empty");
  });
});

describe("no listener", () => {
  test("an empty request is denied; a protected-config command is denied", async () => {
    setPolicy("ask");
    const empty = await requestApproval({ kind: "tool", tool: "tool", detail: "", command: "" });
    expect(empty.permission).toBe("deny");
    const prot = await requestApproval({ kind: "shell", tool: "Shell", detail: "x", command: "rm .cursor/hooks.json", protectedConfig: true });
    expect(prot.permission).toBe("deny");
  });
});

describe("/api/version and /api/health show hook status only", () => {
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
  });
  afterAll(() => server?.stop(true));
  test("no script path or problem text", async () => {
    const loggedOut = await fetch(`http://127.0.0.1:${server.port}/api/health`);
    const pub = (await loggedOut.json()) as Record<string, unknown>;
    expect(pub.botApprovalHook).toBeUndefined();
    expect(Object.keys(pub).sort()).toEqual(["ok", "version"]);
    const { bootstrapPassword, issueJwt, passwordIsSet } = await import("../../src/auth");
    if (!passwordIsSet()) bootstrapPassword("Health-test-pass-1!");
    const session = await issueJwt({ kind: "session" });
    for (const path of ["/api/version", "/api/health"]) {
      const headers = path === "/api/health" ? { authorization: `Bearer ${session.token}` } : undefined;
      const res = await fetch(`http://127.0.0.1:${server.port}${path}`, { headers });
      const j = (await res.json()) as { botApprovalHook?: Record<string, unknown> };
      const h = j.botApprovalHook!;
      expect(typeof h.hookScriptFound).toBe("boolean");
      expect(h.hookScript).toBeUndefined();
      expect(h.problems).toBeUndefined();
      expect(JSON.stringify(h)).not.toContain("hb-hook-approve");
    }
  });
});
