/**
 * Human HTTP API for the phase 4 release plan.
 * Writes use the same cookie session, CSRF, and same-origin rule as the rest of Factory.
 */
import type { Context, Hono } from "hono";
import { HttpError, bearerFromHeader } from "../auth";
import { assertSameOrigin, requireAuth } from "../http";
import { forbiddenMcpBearerReason } from "../mcp_admin";
import { assertCsrf, csrfRequired } from "../session_cookie";
import type { Actor } from "./floors";
import { PHASE4_DRY_RUN_DETAIL, planRelease, readReleasePlan } from "./phase4";
import { verifiedHumanFromSession, type VerifiedHumanActor } from "./session_actor";

type Ctx = Context;

function plainHuman(human: VerifiedHumanActor): Actor {
  return { type: "human", id: human.id };
}

async function humanActor(c: Ctx): Promise<VerifiedHumanActor> {
  const token = bearerFromHeader(c.req.header("authorization"));
  if (token) {
    const why = forbiddenMcpBearerReason(token);
    if (why) throw new HttpError(403, { message: why, code: "forbidden" });
  }
  const claims = await requireAuth(c);
  return verifiedHumanFromSession({ sub: String(claims.sub ?? "") });
}

async function mutationActor(c: Ctx): Promise<VerifiedHumanActor> {
  const authorization = c.req.header("authorization");
  if (authorization && authorization.trim()) {
    throw new HttpError(403, {
      message: "Factory writes do not accept an Authorization bearer",
      code: "bearer_not_for_factory_write",
    });
  }
  if (!csrfRequired(c, false)) {
    throw new HttpError(401, {
      message: "Factory writes require a cookie session",
      code: "missing_token",
    });
  }
  const origin = (c.req.header("origin") || "").trim();
  if (!origin) throw new HttpError(403, { code: "csrf_origin", message: "Origin required" });
  assertSameOrigin(c);
  assertCsrf(c);
  return humanActor(c);
}

async function readBody(c: Ctx): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (body && typeof body === "object" && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
  } catch {
    /* empty or non-json */
  }
  return {};
}

export function registerFactoryPhase4Routes(app: Hono): void {
  app.get("/api/factory/floors/:id/release-plan", async (c) => {
    await humanActor(c);
    const plan = readReleasePlan(c.req.param("id"));
    return c.json({
      plan,
      enabled: true,
      dryRun: true,
      executed: false,
      git: { push: false, merge: false, tag: false, deploy: false },
      detail: PHASE4_DRY_RUN_DETAIL,
    });
  });

  app.post("/api/factory/floors/:id/release-plan", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const result = planRelease({
      ...body,
      floorId: c.req.param("id"),
      actor: plainHuman(human),
    });
    return c.json(result);
  });
}
