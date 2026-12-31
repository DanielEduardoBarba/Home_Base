/** 1.29.81 — host desktop notifications default off; security classes always send. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { listActivity } from "../../src/activity_audit";
import { setAppPin } from "../../src/app_pin";
import * as auth from "../../src/auth";
import { LOCKOUT_PATH, RUNTIME_DIR, SECURITY_DIR } from "../../src/config";
import { SECURITY_DESKTOP_EVENTS, isSecurityDesktopEvent } from "../../src/desktop_notify_class";
import {
  _resetDesktopNotifyForTests,
  desktopNotify,
  desktopNotifyStubCalls,
} from "../../src/desktop_notify";
import {
  DESKTOP_NOTIFICATIONS_FILE,
  DESKTOP_NOTIFICATIONS_ROUTE,
  desktopNotificationsEnabled,
  setDesktopNotifications,
} from "../../src/desktop_notify_settings";
import { MCP_FEATURE_DEFAULTS, listHomebaseToolNames } from "../../src/homebase_tools";
import { mintMcpToken, revokeMcpToken, saveMcpServer } from "../../src/mcp_server";
import { listNotifications, pushNotification } from "../../src/notifications";
import {
  OWNER, ROUTE as DEBUG_ROUTE,
  call, clearToggle, installOwner, mcpCall, ownerHeaders, ownerToken,
} from "../helpers/mcp_debug_fixture";

const STATE = join(SECURITY_DIR, DESKTOP_NOTIFICATIONS_FILE);
let restore: () => void;
let mcp: { id: string; token: string };

beforeAll(() => {
  restore = installOwner();
  saveMcpServer({
    enabled: true,
    features: { ...MCP_FEATURE_DEFAULTS, factory: true, projects: true, homeAccess: true, bots: true, notifications: true },
  });
  mcp = mintMcpToken("desktop-notify-test");
});
afterAll(() => {
  revokeMcpToken(mcp.id);
  restore();
});
beforeEach(() => {
  rmSync(STATE, { force: true });
  rmSync(LOCKOUT_PATH, { force: true });
  rmSync(join(RUNTIME_DIR, "app_pin.json"), { force: true });
  clearToggle();
  _resetDesktopNotifyForTests();
});

async function ownerPost(path: string, body: unknown, headers?: Record<string, string>) {
  return call(path, "POST", headers ?? ownerHeaders(await ownerToken()), body);
}

describe("desktop notifications setting", () => {
  test("fresh install defaults off", async () => {
    expect(desktopNotificationsEnabled()).toBe(false);
    const res = await call(DESKTOP_NOTIFICATIONS_ROUTE, "GET", ownerHeaders(await ownerToken()));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { enabled: boolean }).enabled).toBe(false);
  });

  test("an ordinary event is silent while off and sends when on", () => {
    desktopNotify("Cursor done", "Chat finished");
    expect(desktopNotifyStubCalls()).toEqual([]);
    setDesktopNotifications({ enabled: true, changedBy: "homebase" });
    _resetDesktopNotifyForTests();
    desktopNotify("Cursor done", "Chat finished");
    expect(desktopNotifyStubCalls()).toEqual([{ title: "Cursor done", body: "Chat finished", event: undefined }]);
  });

  test("each security class notifies even while off", () => {
    expect(desktopNotificationsEnabled()).toBe(false);
    for (const event of SECURITY_DESKTOP_EVENTS) {
      _resetDesktopNotifyForTests();
      desktopNotify(event, "alert", { event, urgency: "critical" });
      expect(desktopNotifyStubCalls().map((c) => c.event)).toEqual([event]);
    }
  });

  test("toggle route is owner-only with CSRF and Origin; MCP and bearer are refused; changes are audited", async () => {
    const owner = await ownerToken();
    const mcpHeaders = { authorization: `Bearer ${mcp.token}`, origin: "http://127.0.0.1" };
    const mcpRes = await call(DESKTOP_NOTIFICATIONS_ROUTE, "POST", mcpHeaders, { enabled: true });
    expect(mcpRes.status).toBe(403);
    expect(((await mcpRes.json()) as { detail?: { code?: string } }).detail?.code).toBe("mcp_not_for_web");
    expect((await call(DESKTOP_NOTIFICATIONS_ROUTE, "GET", mcpHeaders)).status).toBe(403);

    const bearer = await ownerPost(DESKTOP_NOTIFICATIONS_ROUTE, { enabled: true }, { authorization: `Bearer ${owner}` });
    expect(bearer.status).toBe(403);

    const noCsrf = ownerHeaders(owner);
    delete noCsrf["X-CSRF-Token"];
    for (const k of Object.keys(noCsrf)) if (/csrf/i.test(k)) delete noCsrf[k];
    expect((await ownerPost(DESKTOP_NOTIFICATIONS_ROUTE, { enabled: true }, noCsrf)).status).toBe(403);
    expect((await ownerPost(DESKTOP_NOTIFICATIONS_ROUTE, { enabled: true }, { ...ownerHeaders(owner), origin: "http://evil.example" })).status).toBe(403);
    expect(desktopNotificationsEnabled()).toBe(false);

    const on = await ownerPost(DESKTOP_NOTIFICATIONS_ROUTE, { enabled: true });
    expect(on.status).toBe(200);
    expect(desktopNotificationsEnabled()).toBe(true);
    const logged = listActivity({ limit: 20 }).events.find((e) => e.kind === "desktop_notifications_toggle");
    expect(logged?.detail).toMatchObject({ actorId: "homebase", from: false, to: true });
  });

  test("in-app history records ordinary and security events in both states", async () => {
    const { markRead } = await import("../../src/notifications");
    const { NOTIFICATIONS_PATH } = await import("../../src/config");
    rmSync(NOTIFICATIONS_PATH, { force: true });

    const first = pushNotification("Ordinary off", "still stored", { category: "system" });
    desktopNotify("Ordinary off", "still stored");
    const second = pushNotification("Auth lockout", "pin failed", { category: "security", level: "error" });
    desktopNotify("Auth lockout", "pin", { event: "auth.lockout", urgency: "critical" });
    setDesktopNotifications({ enabled: true, changedBy: "homebase" });
    const third = pushNotification("Ordinary on", "stored after toggle", { category: "system" });
    desktopNotify("Ordinary on", "stored");
    markRead([first.id, second.id, third.id]);

    const token = await ownerToken();
    const res = await call("/api/notifications?history=true&limit=25", "GET", {
      authorization: `Bearer ${token}`,
    });
    expect(res.status).toBe(200);
    const history = (await res.json()) as {
      items: Array<{ id: string; title: string; body: string; category: string; read: boolean }>;
    };
    expect(history.items.map((i) => i.title)).toEqual(["Ordinary on", "Auth lockout", "Ordinary off"]);
    expect(history.items.map((i) => i.body)).toEqual(["stored after toggle", "pin failed", "still stored"]);
    expect(history.items.map((i) => i.category)).toEqual(["system", "security", "system"]);
    expect(history.items.every((i) => i.read)).toBe(true);
    expect(history.items.map((i) => i.id)).toEqual([third.id, second.id, first.id]);
  });

  test("upgrade: missing or corrupt setting reads as off while security alerts still send", () => {
    mkdirSync(SECURITY_DIR, { recursive: true });
    expect(desktopNotificationsEnabled()).toBe(false);
    writeFileSync(STATE, "{not json", { mode: 0o600 });
    expect(desktopNotificationsEnabled()).toBe(false);
    writeFileSync(STATE, JSON.stringify({ enabled: "yes" }), { mode: 0o600 });
    expect(desktopNotificationsEnabled()).toBe(false);
    _resetDesktopNotifyForTests();
    desktopNotify("Intrusion", "burst", { event: "security.intrusion", urgency: "critical" });
    expect(desktopNotifyStubCalls()).toHaveLength(1);
    desktopNotify("Job done", "ok");
    expect(desktopNotifyStubCalls()).toHaveLength(1);
  });

  test("security class comes only from the server allowlist, including modal PIN/password and debug-access on/off", async () => {
    expect(isSecurityDesktopEvent("security.intrusion")).toBe(true);
    expect(isSecurityDesktopEvent("job.done")).toBe(false);
    desktopNotify("Job done", "ok", { event: "job.done", security: true, priority: "high" } as { event: string });
    expect(desktopNotifyStubCalls()).toEqual([]);

    const spoof = await mcpCall(mcp.token, "homebase_notify", {
      title: "spoof",
      body: "nope",
      level: "error",
      security: true,
      priority: "critical",
      category: "security",
    });
    expect(spoof.isError).toBe(false);
    expect(desktopNotifyStubCalls()).toEqual([]);
    expect(listNotifications({ limit: 10 }).items.some((i) => i.title === "spoof")).toBe(true);

    for (const event of SECURITY_DESKTOP_EVENTS) {
      _resetDesktopNotifyForTests();
      desktopNotify("allow", event, { event, urgency: "critical" });
      expect(desktopNotifyStubCalls()[0]?.event).toBe(event);
    }

    setAppPin("2468");
    _resetDesktopNotifyForTests();
    const pinFail = await ownerPost(DEBUG_ROUTE, { enabled: true, ownerPin: "0000" });
    expect(pinFail.status).toBe(403);
    expect(desktopNotifyStubCalls().some((c) => c.event === "auth.pin_failed")).toBe(true);

    rmSync(join(RUNTIME_DIR, "app_pin.json"), { force: true });
    rmSync(LOCKOUT_PATH, { force: true });
    _resetDesktopNotifyForTests();
    const pwFail = await ownerPost(DEBUG_ROUTE, { enabled: true, ownerPassword: "Wrong-password-1!" });
    expect(pwFail.status).toBe(403);
    expect(desktopNotifyStubCalls().some((c) => c.event === "auth.password_failed")).toBe(true);

    rmSync(LOCKOUT_PATH, { force: true });
    _resetDesktopNotifyForTests();
    expect((await ownerPost(DEBUG_ROUTE, { enabled: true, ownerPassword: OWNER })).status).toBe(200);
    expect(desktopNotifyStubCalls().some((c) => c.event === "mcp.debug_access_on")).toBe(true);
    _resetDesktopNotifyForTests();
    expect((await ownerPost(DEBUG_ROUTE, { enabled: false })).status).toBe(200);
    expect(desktopNotifyStubCalls().some((c) => c.event === "mcp.debug_access_off")).toBe(true);
  });

  test("the notifier is stubbed, no MCP tool flips the setting, and MCP tokens get mcp_not_for_web", async () => {
    expect(process.env.HOMEBASE_DESKTOP_NOTIFY_STUB).toBe("1");
    setDesktopNotifications({ enabled: true, changedBy: "homebase" });
    _resetDesktopNotifyForTests();
    desktopNotify("stubbed", "yes");
    expect(desktopNotifyStubCalls()).toHaveLength(1);

    const names = [...listHomebaseToolNames("mcp"), ...listHomebaseToolNames("cursor")];
    expect(names.filter((n) => /desktop.?notif/i.test(n))).toEqual([]);
    for (const name of ["homebase_desktop_notifications_set", "homebase_set_desktop_notifications"]) {
      const r = await mcpCall(mcp.token, name, { enabled: true });
      expect(r.isError).toBe(true);
    }
    const res = await call(DESKTOP_NOTIFICATIONS_ROUTE, "POST", { authorization: `Bearer ${mcp.token}` }, { enabled: false });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { detail?: { code?: string } }).detail?.code).toBe("mcp_not_for_web");
  });
});
