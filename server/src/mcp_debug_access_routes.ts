/**
 * Owner web GUI route for the MCP debug access toggle.
 * Cookie session, CSRF, and same-origin only. Turning it on also needs the
 * owner password, because a redeemed share link holds the same session.
 */
import type { Context, Hono } from "hono";
import { HttpError, assertNotLocked, recordFailure, recordSuccess, verifyPassword } from "./auth";
import { assertSameOrigin, clientIp, clientUserAgent, readJson, requireAuth } from "./http";
import { listMcpDebugAudit, mcpDebugAccessStatus, setMcpDebugAccess } from "./mcp_debug_access";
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
      ...mcpDebugAccessStatus(),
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
      const password = typeof body.ownerPassword === "string" ? body.ownerPassword : "";
      if (!password) {
        throw new HttpError(403, { code: "bad_password", message: "Owner password required" });
      }
      if (!verifyPassword(password)) {
        recordFailure(ctx.ip, "invalid_password", ctx);
        throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
      }
      recordSuccess();
    }
    const status = setMcpDebugAccess({ enabled: body.enabled, changedBy: owner, peerIp: ctx.ip });
    return c.json({ ...status, audit: listMcpDebugAudit(50) });
  });
}
