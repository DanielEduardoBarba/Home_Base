/**
 * Human HTTP API for final proving and change lanes.
 * Writes use the same cookie session, CSRF, and same-origin rule as the rest of Factory.
 */
import type { Context, Hono } from "hono";
import { HttpError, bearerFromHeader } from "./auth";
import { assertSameOrigin, requireAuth } from "./http";
import { forbiddenMcpBearerReason } from "./mcp_admin";
import { assertCsrf, csrfRequired } from "./session_cookie";
import { verifiedHumanFromSession, type VerifiedHumanActor } from "./factory/session_actor";
import type { Actor } from "./factory/floors";
import { listChangeLanes, createChangeRequest, decideMiniDiamond, runPartialProving } from "./factory_lanes";
import { approveDiamond2, listProvingRuns, startFinalProving } from "./factory_proving";
import { getFloor } from "./factory/floors";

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
  if (!origin) {
    throw new HttpError(403, { code: "csrf_origin", message: "Origin required" });
  }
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

function enabled(settings: Record<string, unknown> | undefined, key: string): boolean {
  return settings?.[key] === true;
}

export function registerFactoryPhase5Routes(app: Hono): void {
  app.get("/api/factory/floors/:id/proving", async (c) => {
    await humanActor(c);
    const floor = getFloor(c.req.param("id"));
    if (!floor) throw new HttpError(404, "floor not found");
    return c.json({
      enabled: enabled(floor.settings as unknown as Record<string, unknown>, "finalProvingEnabled"),
      runs: listProvingRuns(floor.id),
    });
  });

  app.post("/api/factory/floors/:id/proving", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const run = startFinalProving({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      floorDone: body.floorDone === true,
      environment: body.environment,
      personas: body.personas,
      journeys: body.journeys,
      criteria: body.criteria,
      screens: body.screens,
      passBar: body.passBar,
      useVisionJudge: body.useVisionJudge === true,
      accessibility: body.accessibility,
      speed: body.speed,
      crashes: body.crashes,
      flows: body.flows,
      openBugs: body.openBugs,
    });
    return c.json({ run });
  });

  app.post("/api/factory/floors/:id/proving/diamond2", async (c) => {
    const human = await mutationActor(c);
    approveDiamond2(plainHuman(human));
  });

  app.get("/api/factory/floors/:id/lanes", async (c) => {
    await humanActor(c);
    const floor = getFloor(c.req.param("id"));
    if (!floor) throw new HttpError(404, "floor not found");
    const listed = listChangeLanes(floor.id);
    return c.json({
      enabled: enabled(floor.settings as unknown as Record<string, unknown>, "changeLanesEnabled"),
      ...listed,
    });
  });

  app.post("/api/factory/floors/:id/lanes", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const lane = createChangeRequest({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      kind: body.kind,
      title: body.title,
      summary: body.summary,
      questions: body.questions,
      impact: body.impact,
      files: body.files,
    });
    return c.json({ lane });
  });

  app.post("/api/factory/floors/:id/lanes/:laneId/diamond", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const decision = String(body.decision || "");
    if (decision !== "approve" && decision !== "reject") {
      throw new HttpError(400, "decision must be approve or reject");
    }
    const lane = decideMiniDiamond({
      floorId: c.req.param("id"),
      laneId: c.req.param("laneId"),
      actor: plainHuman(human),
      decision,
      reason: body.reason,
    });
    return c.json({ lane });
  });

  app.post("/api/factory/floors/:id/lanes/:laneId/proving", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const lane = runPartialProving({
      floorId: c.req.param("id"),
      laneId: c.req.param("laneId"),
      actor: plainHuman(human),
      changedJourneys: body.changedJourneys,
      regression: body.regression,
    });
    return c.json({ lane });
  });
}
