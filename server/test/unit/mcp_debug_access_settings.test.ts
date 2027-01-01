/** 1.29.79 — owner-only MCP debug access toggle, denylist, and audit. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { listActivity } from "../../src/activity_audit";
import { setAppPin } from "../../src/app_pin";
import * as auth from "../../src/auth";
import { LOCKOUT_PATH, RUNTIME_DIR, deleteProject, upsertProjectFromInput } from "../../src/config";
import { assertFsWriteSafe } from "../../src/files";
import { listAccessWidgets, upsertAccessWidget } from "../../src/home_access";
import { MCP_FEATURE_DEFAULTS, buildHomebaseTools, buildMcpTools, listHomebaseToolNames } from "../../src/homebase_tools";
import { ensureAdminSecret } from "../../src/internal_secrets";
import { mcpRequestContext } from "../../src/mcp_context";
import { mintMcpToken, revokeMcpToken } from "../../src/mcp_server";
import { listMcpDebugAudit, mcpDebugAccessEnabled } from "../../src/mcp_debug_access";
import { decideSelfDeployHook } from "../../src/self_deploy";
import {
  OWNER, ROUTE, STATE_DIR, STATE_FILE,
  call, clearToggle, installOwner, mcpCall, ownerHeaders, ownerToken, readToggle, setToggle,
} from "../helpers/mcp_debug_fixture";

const DENIED = /MCP debug access is owner-only/;
let restore: () => void;
let mcp: { id: string; token: string };
const root = mkdtempSync(join(tmpdir(), "hb-mcp-debug-"));

beforeAll(() => {
  restore = installOwner();
  mcp = mintMcpToken("debug-settings-test");
});
afterAll(() => {
  revokeMcpToken(mcp.id);
  deleteProject("mcp-debug-action");
  restore();
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  clearToggle();
  rmSync(LOCKOUT_PATH, { force: true });
  rmSync(join(RUNTIME_DIR, "app_pin.json"), { force: true });
});

describe("MCP debug access settings route", () => {
  test("defaults off, and the owner can flip it with an audit trail", async () => {
    expect((await readToggle()).enabled).toBe(false);
    const on = await setToggle(true);
    expect(on.status).toBe(200);
    const state = await readToggle();
    expect(state.enabled).toBe(true);
    expect(state.changedBy).toBe("homebase");
    expect(typeof state.changedAt).toBe("number");
    expect((await setToggle(false)).status).toBe(200);
    const after = await readToggle();
    expect(after.enabled).toBe(false);
    expect(after.audit!.map((a) => [a.actorId, a.from, a.to])).toEqual([
      ["homebase", true, false],
      ["homebase", false, true],
    ]);
    expect(Number.isNaN(Date.parse(String(after.audit![0]!.timestamp)))).toBe(false);
    const logged = listActivity({ limit: 20 }).events.find((e) => e.kind === "mcp_debug_access_toggle");
    expect(logged?.detail).toMatchObject({ actorId: "homebase", from: true, to: false });
  }, 15_000);

  test("missing, corrupt, or tampered state reads as off", async () => {
    expect((await setToggle(true)).status).toBe(200);
    const good = readFileSync(STATE_FILE, "utf8");
    for (const bad of ["{not json", "null", "[]", JSON.stringify({ enabled: true }), JSON.stringify({ ...JSON.parse(good), changedAt: 1 })]) {
      writeFileSync(STATE_FILE, bad, { mode: 0o600 });
      expect((await readToggle()).enabled).toBe(false);
    }
    writeFileSync(STATE_FILE, good, { mode: 0o600 });
    expect((await readToggle()).enabled).toBe(true);
    chmodSync(STATE_FILE, 0o666);
    expect((await readToggle()).enabled).toBe(false);
    rmSync(STATE_FILE);
    expect((await readToggle()).enabled).toBe(false);
  }, 15_000);

  test("MCP token auth is refused on the settings route", async () => {
    const owner = ownerHeaders(await ownerToken());
    const body = { enabled: true, ownerPassword: OWNER };
    for (const headers of [
      { authorization: `Bearer ${mcp.token}` },
      { ...owner, authorization: `Bearer ${mcp.token}` },
    ]) {
      expect([401, 403]).toContain((await call(ROUTE, "POST", headers, body)).status);
      expect([401, 403]).toContain((await call(ROUTE, "GET", headers)).status);
    }
    const inCookie = ownerHeaders(mcp.token);
    expect([401, 403]).toContain((await call(ROUTE, "POST", inCookie, body)).status);
    expect((await readToggle()).enabled).toBe(false);
  }, 15_000);

  test("non-owner auth cannot flip it", async () => {
    const owner = await ownerToken();
    const body = { enabled: true, ownerPassword: OWNER };
    const share = (await auth.issueJwt({ kind: "share" })).token;
    const other = (await auth.issueJwt({ kind: "session", subject: "guest" })).token;
    const noCsrf = ownerHeaders(owner);
    delete noCsrf["X-CSRF-Token"];
    for (const k of Object.keys(noCsrf)) if (/csrf/i.test(k)) delete noCsrf[k];
    const attempts: Array<[Record<string, string>, unknown]> = [
      [{}, body],
      [ownerHeaders(share), body],
      [ownerHeaders(other), body],
      [{ authorization: `Bearer ${owner}` }, body],
      [{ authorization: `Bearer ${ensureAdminSecret()}` }, body],
      [noCsrf, body],
      [{ ...ownerHeaders(owner), origin: "http://evil.example" }, body],
      [ownerHeaders(owner), { enabled: true }],
      [ownerHeaders(owner), { enabled: true, ownerPassword: "Wrong-password-1!" }],
    ];
    for (const [headers, payload] of attempts) {
      expect([401, 403]).toContain((await call(ROUTE, "POST", headers, payload)).status);
    }
    expect((await readToggle()).enabled).toBe(false);
  }, 15_000);

  test("generic settings routes reject the key", async () => {
    const owner = ownerHeaders(await ownerToken());
    for (const [method, path] of [
      ["POST", "/api/mcp-server"],
      ["PUT", "/api/recursive/settings"],
      ["PATCH", "/api/bots/settings"],
    ] as const) {
      const res = await call(path, method, owner, { enabled: true, mcpDebugAccess: true });
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(DENIED);
    }
    expect((await call("/api/mcp-server", "POST", owner, { enabled: true })).status).toBe(200);
    expect((await readToggle()).enabled).toBe(false);
  }, 15_000);

  test("PIN set: correct Owner PIN enables and is audited", async () => {
    setAppPin("2468");
    expect((await readToggle()).pinRequired).toBe(true);
    const headers = ownerHeaders(await ownerToken());
    const on = await call(ROUTE, "POST", headers, { enabled: true, ownerPin: "2468" });
    expect(on.status).toBe(200);
    const state = await readToggle();
    expect(state.enabled).toBe(true);
    expect(state.audit!.some((a) => a.result === "ok" && a.from === false && a.to === true)).toBe(true);
  }, 15_000);

  test("PIN set: wrong PIN or a correct password is refused, stays off, and is audited", async () => {
    setAppPin("2468");
    const headers = ownerHeaders(await ownerToken());
    for (const body of [
      { enabled: true, ownerPin: "0000" },
      { enabled: true, ownerPassword: OWNER },
      { enabled: true, ownerPassword: OWNER, ownerPin: "0000" },
    ]) {
      const res = await call(ROUTE, "POST", headers, body);
      expect(res.status).toBe(403);
      expect(mcpDebugAccessEnabled()).toBe(false);
    }
    expect(listMcpDebugAudit(50).filter((a) => a.result === "error").length).toBeGreaterThanOrEqual(3);
  }, 15_000);

  test("crafted enabled:true with no or wrong-type secret is refused and stays off", async () => {
    const headers = ownerHeaders(await ownerToken());
    for (const body of [
      { enabled: true },
      { enabled: true, ownerPassword: 12345 },
      { enabled: true, ownerPassword: true },
      { enabled: true, ownerPassword: { value: OWNER } },
      { enabled: true, ownerPin: 2468 },
      { enabled: true, ownerPin: ["2468"] },
    ]) {
      rmSync(LOCKOUT_PATH, { force: true });
      expect((await call(ROUTE, "POST", headers, body)).status).toBe(403);
      expect(mcpDebugAccessEnabled()).toBe(false);
    }
  }, 15_000);

  test("no PIN: password enables; PIN or missing secret is refused", async () => {
    expect((await readToggle()).pinRequired).toBe(false);
    const headers = ownerHeaders(await ownerToken());
    expect((await call(ROUTE, "POST", headers, { enabled: true })).status).toBe(403);
    expect((await call(ROUTE, "POST", headers, { enabled: true, ownerPin: "2468" })).status).toBe(403);
    expect((await readToggle()).enabled).toBe(false);
    expect((await call(ROUTE, "POST", headers, { enabled: true, ownerPassword: OWNER })).status).toBe(200);
    expect((await readToggle()).enabled).toBe(true);
  }, 15_000);

  test("disable needs owner session, CSRF, and Origin, and no secret", async () => {
    expect((await setToggle(true)).status).toBe(200);
    const owner = await ownerToken();
    const mcpHeaders = { authorization: `Bearer ${mcp.token}`, origin: "http://127.0.0.1" };
    expect([401, 403]).toContain((await call(ROUTE, "POST", mcpHeaders, { enabled: false })).status);
    expect((await readToggle()).enabled).toBe(true);

    const noCsrf = ownerHeaders(owner);
    delete noCsrf["X-CSRF-Token"];
    for (const k of Object.keys(noCsrf)) if (/csrf/i.test(k)) delete noCsrf[k];
    expect((await call(ROUTE, "POST", noCsrf, { enabled: false })).status).toBe(403);
    expect((await call(ROUTE, "POST", { ...ownerHeaders(owner), origin: "http://evil.example" }, { enabled: false })).status).toBe(403);
    expect((await readToggle()).enabled).toBe(true);

    const off = await call(ROUTE, "POST", ownerHeaders(owner), { enabled: false });
    expect(off.status).toBe(200);
    const after = await readToggle();
    expect(after.enabled).toBe(false);
    expect(after.audit!.some((a) => a.from === true && a.to === false && a.result === "ok")).toBe(true);
  }, 15_000);
});

describe("MCP debug access denylist", () => {
  test("no tool exposes or changes the toggle", async () => {
    const all = Object.fromEntries(Object.keys(MCP_FEATURE_DEFAULTS).map((k) => [k, true]));
    const names = [
      ...Object.keys(buildMcpTools(all as typeof MCP_FEATURE_DEFAULTS)),
      ...listHomebaseToolNames("mcp"),
      ...listHomebaseToolNames("cursor"),
    ];
    expect(names.filter((n) => /debug/i.test(n))).toEqual([]);
    for (const name of ["homebase_mcp_debug_access_set", "homebase_mcp_debug_access_get", "homebase_set_mcp_debug_access"]) {
      const r = await mcpCall(mcp.token, name, { enabled: true });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(DENIED);
    }
    expect((await readToggle()).enabled).toBe(false);
  }, 15_000);

  test("indirect tools cannot reach the key, route, or file", async () => {
    const before = listAccessWidgets().length;
    const attempts: Array<[string, Record<string, unknown>]> = [
      ["homebase_access_upsert", { kind: "toggle", label: "x", hook: { type: "http", url: `http://127.0.0.1${ROUTE}`, method: "POST" } }],
      ["homebase_access_upsert", { kind: "button", label: "x", hook: { type: "script", command: `echo 1 > ${STATE_FILE}` } }],
      ["homebase_access_invoke", { id: "mcp_debug_access", value: true }],
      ["homebase_run_action", { projectId: "p", actionId: "a", extraArgs: [STATE_FILE] }],
      ["homebase_project_upsert", { id: "p", path: STATE_DIR }],
      ["homebase_bot_connector_create", { botId: "b", name: "c", transport: "http", url: `http://127.0.0.1${ROUTE}` }],
      ["homebase_bot_update", { botId: "b", mcpDebugAccess: true }],
      ["homebase_list_projects", { settings: { mcp_debug_access: true } }],
    ];
    for (const [name, args] of attempts) {
      const r = await mcpCall(mcp.token, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(DENIED);
    }
    expect(listAccessWidgets().length).toBe(before);
    expect(() => upsertAccessWidget({ kind: "button", label: "x", hook: { type: "script", command: `cat ${STATE_FILE}` } })).toThrow(DENIED);
    expect(() => assertFsWriteSafe(STATE_FILE)).toThrow(/Permission denied/);
    expect(decideSelfDeployHook({ event: "beforeShellExecution", tool: "Shell", command: `cat ${STATE_FILE}`, payload: {}, unattended: true })?.permission).toBe("deny");
    expect((await readToggle()).enabled).toBe(false);
  }, 15_000);

  test("a preconfigured action aimed at the toggle is refused", async () => {
    const dir = join(root, "proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    upsertProjectFromInput({
      id: "mcp-debug-action",
      name: "Action",
      path: dir,
      actions: [{ id: "go", label: "Go", script: "./run.sh", args: [STATE_FILE], kind: "run", group: "run" }],
    });
    const tools = buildHomebaseTools("", false, {}, "mcp");
    const out = await mcpRequestContext.run({ actorId: mcp.id, actorLabel: "t" }, () =>
      tools.homebase_run_action!.execute({ projectId: "mcp-debug-action", actionId: "go" }),
    );
    expect(String(out)).toMatch(DENIED);
  }, 15_000);
});
