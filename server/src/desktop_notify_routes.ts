/**
 * Owner web GUI route for host desktop notifications.
 * Cookie session, CSRF, and same-origin only. MCP and bearer tokens are refused.
 */
import type { Context, Hono } from "hono";
import { HttpError } from "./auth";
import { assertSameOrigin, clientIp, readJson, requireAuth } from "./http";
import {
  DESKTOP_NOTIFICATIONS_ROUTE,
  desktopNotificationsStatus,
  setDesktopNotifications,
} from "./desktop_notify_settings";
import { assertCsrf, csrfRequired, readSessionCookie } from "./session_cookie";

const OWNER_SUBJECT = "homebase";

async function ownerSession(c: Context): Promise<string> {
  if ((c.req.header("authorization") || "").trim() || c.req.query("token")) {
    throw new HttpError(403, {
      code: "bearer_not_for_owner_setting",
      message: "Desktop notifications accept only the owner web session",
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

export function registerDesktopNotifyRoutes(app: Hono): void {
  app.get(DESKTOP_NOTIFICATIONS_ROUTE, async (c) => {
    await ownerSession(c);
    return c.json(desktopNotificationsStatus());
  });

  app.post(DESKTOP_NOTIFICATIONS_ROUTE, async (c) => {
    const owner = await ownerSession(c);
    if (!csrfRequired(c, false)) throw new HttpError(403, "CSRF required");
    if (!(c.req.header("origin") || "").trim()) {
      throw new HttpError(403, { code: "csrf_origin", message: "Origin required" });
    }
    assertSameOrigin(c);
    assertCsrf(c);
    const body = (await readJson<Record<string, unknown> | null>(c)) || {};
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
    const status = setDesktopNotifications({
      enabled: body.enabled,
      changedBy: owner,
      peerIp: clientIp(c),
    });
    return c.json(status);
  });
}
