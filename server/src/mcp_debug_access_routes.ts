/**
 * Owner web GUI route for the MCP debug access toggle.
 * Cookie session, CSRF, and same-origin only. Turning it on needs the Owner
 * PIN when one is set, otherwise the owner password. A correct password is
 * refused while a PIN is set. Turning it off needs no secret.
 */
import type { Context, Hono } from "hono";
import { isAppPinEnabled, verifyAppPin } from "./app_pin";
import { HttpError, assertNotLocked, recordFailure, recordSuccess, verifyPassword } from "./auth";
import { desktopNotify } from "./desktop_notify";
import { pushNotification } from "./notifications";
import { assertSameOrigin, clientIp, clientUserAgent, readJson, requireAuth } from "./http";
import {
  auditMcpDebugAccessFailure,
  listMcpDebugAudit,
  mcpDebugAccessStatus,
  setMcpDebugAccess,
} from "./mcp_debug_access";
import { MCP_DEBUG_ACCESS_DENIED, MCP_DEBUG_ACCESS_ROUTE, mentionsMcpDebugAccess } from "./mcp_debug_guard";
import { assertCsrf, csrfRequired, readSessionCookie } from "./session_cookie";

/** loginWithPassword and bootstrap mint this subject. */
const OWNER_SUBJECT = "homebase";

const GENERIC_SETTINGS_ROUTES = [
  "/api/mcp-server",
  "/api/self-deploy",
  "/api/git-github/settings",
  "/api/recursive/settings",
  "/api/bots/settings",
  "/api/cloudflare/configure",
  "/api/factory/floors/:id/settings",
  "/api/factory/floors/:id/phase3-settings",
];

async function ownerSession(c: Context): Promise<string> {
  if ((c.req.header("authorization") || "").trim() || c.req.query("token")) {
    throw new HttpError(403, {
      code: "bearer_not_for_owner_setting",
      message: "MCP debug access accepts only the owner web session",
    });
  }
  if (!readSessionCookie(c)) {
    throw new HttpError(401, { code: "missing_token", message: "Owner session required" });
  }
  const claims = await requireAuth(c);
  if (claims.kind !== "session" || claims.sub !== OWNER_SUBJECT) {
    throw new HttpError(403, { code: "owner_required", message: "Owner session required" });
  }
  return OWNER_SUBJECT;
}

function debugStatus() {
  return { ...mcpDebugAccessStatus(), pinRequired: isAppPinEnabled() };
}

export function registerMcpDebugAccessRoutes(app: Hono): void {
  for (const path of GENERIC_SETTINGS_ROUTES) {
    app.on(["POST", "PUT", "PATCH"], path, async (c, next) => {
      let body: unknown = null;
      try {
        body = await c.req.raw.clone().json();
      } catch {
        /* the route reports its own bad body */
      }
      if (mentionsMcpDebugAccess(body)) throw new HttpError(403, MCP_DEBUG_ACCESS_DENIED);
      await next();
    });
  }

  app.get(MCP_DEBUG_ACCESS_ROUTE, async (c) => {
    await ownerSession(c);
    return c.json({
      ...debugStatus(),
      ...(c.req.query("audit") === "1" ? { audit: listMcpDebugAudit(50) } : {}),
    });
  });

  app.post(MCP_DEBUG_ACCESS_ROUTE, async (c) => {
    const owner = await ownerSession(c);
    if (!csrfRequired(c, false)) throw new HttpError(403, "CSRF required");
    if (!(c.req.header("origin") || "").trim()) {
      throw new HttpError(403, { code: "csrf_origin", message: "Origin required" });
    }
    assertSameOrigin(c);
    assertCsrf(c);
    const body = (await readJson<Record<string, unknown> | null>(c)) || {};
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
    const ctx = { ip: clientIp(c), userAgent: clientUserAgent(c), path: MCP_DEBUG_ACCESS_ROUTE };
    if (body.enabled) {
      assertNotLocked(ctx);
      const pinRequired = isAppPinEnabled();
      const pin = typeof body.ownerPin === "string" ? body.ownerPin : "";
      const password = typeof body.ownerPassword === "string" ? body.ownerPassword : "";
      const fail = (code: string, message: string, reason: string) => {
        recordFailure(ctx.ip, reason, ctx);
        auditMcpDebugAccessFailure({ actorId: owner, error: message, peerIp: ctx.ip });
        desktopNotify(
          reason === "invalid_pin" ? "Failed Owner PIN" : "Failed owner password",
          `${message} while turning MCP debug access on.`,
          {
            urgency: "normal",
            replaceKey: `mcp-debug-confirm:${reason}`,
            dedupeKey: `mcp-debug-confirm:${reason}:${Date.now()}`,
            dedupeMs: 1_000,
            expireMs: 5_000,
            event: reason === "invalid_pin" ? "auth.pin_failed" : "auth.password_failed",
          },
        );
        throw new HttpError(403, { code, message });
      };
      if (pinRequired) {
        if (password) fail("bad_pin", "Owner PIN required", "invalid_pin");
        if (!pin) fail("bad_pin", "Owner PIN required", "invalid_pin");
        if (!verifyAppPin(pin)) fail("bad_pin", "Incorrect PIN", "invalid_pin");
      } else {
        if (pin) fail("bad_password", "Owner password required", "invalid_password");
        if (!password) fail("bad_password", "Owner password required", "invalid_password");
        if (!verifyPassword(password)) fail("bad_password", "Invalid password", "invalid_password");
      }
      recordSuccess();
    }
    const status = setMcpDebugAccess({ enabled: body.enabled, changedBy: owner, peerIp: ctx.ip });
    pushNotification(
      body.enabled ? "MCP debug access on" : "MCP debug access off",
      body.enabled
        ? "The owner turned MCP debug access on."
        : "The owner turned MCP debug access off.",
      { category: "security", level: "warn" },
    );
    return c.json({ ...status, pinRequired: isAppPinEnabled(), audit: listMcpDebugAudit(50) });
  });
}
