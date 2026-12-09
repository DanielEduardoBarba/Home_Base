/**
 * Human HTTP API for phase 4 Factory secrets.
 * Writes use the same cookie session, CSRF, and same-origin rule as the rest
 * of Factory. No route returns a secret value. Injection and provider copy
 * are not HTTP endpoints.
 */
import type { Context, Hono } from "hono";
import { HttpError, bearerFromHeader } from "../auth";
import { assertSameOrigin, requireAuth } from "../http";
import { forbiddenMcpBearerReason } from "../mcp_admin";
import { assertCsrf, csrfRequired } from "../session_cookie";
import type { Actor } from "./floors";
import {
  generateFactorySecret,
  listFactorySecrets,
  rotateFactorySecret,
  setFactorySecret,
} from "./secrets";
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

/**
 * Factory secret routes do not accept an Authorization bearer. A cookie
 * session is required. Writes also require CSRF and a same-origin Origin.
 */
async function sessionActor(c: Ctx): Promise<VerifiedHumanActor> {
  const authorization = c.req.header("authorization");
  if (authorization && authorization.trim()) {
    throw new HttpError(403, {
      message: "Factory secrets do not accept an Authorization bearer",
      code: "bearer_not_for_factory_secrets",
    });
  }
  return humanActor(c);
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

export function registerFactorySecretRoutes(app: Hono): void {
  app.get("/api/factory/floors/:id/secrets", async (c) => {
    const human = await sessionActor(c);
    const environment = c.req.query("environment");
    const result = listFactorySecrets({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      ...(environment != null && environment !== "" ? { environment } : {}),
    });
    return c.json(result);
  });

  app.post("/api/factory/floors/:id/secrets/generate", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const result = generateFactorySecret({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      name: body.name,
      environment: body.environment,
      kind: body.kind,
    });
    return c.json(result);
  });

  app.post("/api/factory/floors/:id/secrets/rotate", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const result = rotateFactorySecret({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      name: body.name,
      environment: body.environment,
    });
    return c.json(result);
  });

  app.post("/api/factory/floors/:id/secrets", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const result = setFactorySecret({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      name: body.name,
      environment: body.environment,
      value: body.value,
    });
    return c.json(result);
  });
}
