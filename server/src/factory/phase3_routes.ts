/**
 * Human HTTP API for spec, design, the style playground, and the screenshot judge.
 * Actor is the session subject. Bots cannot approve a design lock.
 */
import type { Context, Hono } from "hono";
import { HttpError, bearerFromHeader } from "../auth";
import { assertSameOrigin, requireAuth } from "../http";
import { forbiddenMcpBearerReason } from "../mcp_admin";
import { assertCsrf, csrfRequired } from "../session_cookie";
import { verifiedHumanFromSession, type VerifiedHumanActor } from "./session_actor";
import { getFloor } from "./floors";
import { latestDesignPack, proposeDesignPack, saveDesignPack } from "./phase3_design";
import { addDanUiCheck, listDanChecks } from "./phase3_checks";
import { countScreenshotRuns, runScreenshotJudge } from "./phase3_judge";
import { activeKit, approveDesignLock, styleOptionFromKit } from "./phase3_lock";
import { renderStylePlayground } from "./phase3_playground";
import {
  getPhase3Settings,
  patchPhase3Settings,
  phase3DefaultsOff,
  type Phase3Caps,
  type Phase3SettingsPatch,
} from "./phase3_settings";
import {
  latestSpec,
  latestSpike,
  listSpecVersions,
  saveSpecPart1,
  saveSpike,
  specAt,
  validateSpecPart1,
} from "./phase3_specs";

type Ctx = Context;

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
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    /* empty */
  }
  return {};
}

function requireFloorId(id: string): string {
  const floor = getFloor(id);
  if (!floor) throw new HttpError(404, "floor not found");
  return floor.id;
}

export function registerFactoryPhase3Routes(app: Hono): void {
  app.get("/api/factory/floors/:id/phase3-settings", async (c) => {
    await humanActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const settings = getPhase3Settings(floorId);
    return c.json({
      settings,
      defaultsOff: phase3DefaultsOff(settings),
      usage: { screenshotRuns: countScreenshotRuns(floorId) },
    });
  });

  app.post("/api/factory/floors/:id/phase3-settings", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const body = await readBody(c);
    const patch: Phase3SettingsPatch = {};
    for (const key of ["specStage", "designPack", "stylePlayground", "screenshotJudge", "visionModelJudge"] as const) {
      if (typeof body[key] === "boolean") patch[key] = body[key];
    }
    if (body.caps && typeof body.caps === "object" && !Array.isArray(body.caps)) {
      const caps = body.caps as Partial<Phase3Caps>;
      patch.caps = {};
      for (const key of ["specRevisions", "designRevisions", "screenshotRuns", "visionJudgeRuns"] as const) {
        if (typeof caps[key] === "number") patch.caps[key] = caps[key];
      }
    }
    const settings = patchPhase3Settings(floorId, patch, human);
    return c.json({ settings, defaultsOff: phase3DefaultsOff(settings) });
  });

  app.get("/api/factory/floors/:id/spec", async (c) => {
    await humanActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const version = Number(c.req.query("version") || 0);
    const latest = latestSpec(floorId);
    const spec = version ? specAt(floorId, version) : latest?.record ?? null;
    return c.json({
      version: version || latest?.version || 0,
      versionCount: listSpecVersions(floorId).length,
      spec,
      validation: spec ? validateSpecPart1(spec) : null,
    });
  });

  app.post("/api/factory/floors/:id/spec", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const body = await readBody(c);
    const saved = saveSpecPart1(floorId, body.spec ?? body, human);
    return c.json({ version: saved.row.version, spec: saved.row.record, validation: saved.validation });
  });

  app.get("/api/factory/floors/:id/feasibility", async (c) => {
    await humanActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const row = latestSpike(floorId);
    return c.json({ version: row?.version || 0, spike: row?.record ?? null });
  });

  app.post("/api/factory/floors/:id/feasibility", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const body = await readBody(c);
    const saved = saveSpike(floorId, body.spike ?? body, human);
    return c.json({ version: saved.row.version, spike: saved.row.record, report: saved.report });
  });

  app.get("/api/factory/floors/:id/design", async (c) => {
    await humanActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const row = latestDesignPack(floorId);
    const names = latestSpec(floorId)?.record.screens.map((screen) => screen.name) ?? [];
    return c.json({
      version: row?.version || 0,
      pack: row?.record ?? null,
      proposal: proposeDesignPack(names),
      kit: activeKit(floorId),
    });
  });

  app.post("/api/factory/floors/:id/design", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const body = await readBody(c);
    const names = latestSpec(floorId)?.record.screens.map((screen) => screen.name) ?? [];
    const saved = saveDesignPack(floorId, body.pack ?? body, human, names);
    return c.json({ version: saved.row.version, pack: saved.row.record, check: saved.check });
  });

  app.get("/api/factory/floors/:id/playground/:optionId", async (c) => {
    await humanActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const settings = getPhase3Settings(floorId);
    if (!settings.stylePlayground) throw new HttpError(403, "stylePlayground is off for this Floor");
    const optionId = c.req.param("optionId");
    const kit = activeKit(floorId);
    const option =
      kit && kit.optionId === optionId
        ? styleOptionFromKit(kit)
        : latestDesignPack(floorId)?.record.options.find((item) => item.id === optionId);
    if (!option) throw new HttpError(404, "style option not found");
    const html = renderStylePlayground(option);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  });

  app.get("/api/factory/floors/:id/dan-checks", async (c) => {
    await humanActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    return c.json({ checks: listDanChecks(floorId) });
  });

  app.post("/api/factory/floors/:id/dan-checks", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const body = await readBody(c);
    const row = addDanUiCheck(floorId, String(body.text || ""), human);
    return c.json({ check: row.record });
  });

  app.post("/api/factory/floors/:id/design-lock", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const body = await readBody(c);
    const kit = approveDesignLock(
      floorId,
      {
        specVersion: Number(body.specVersion),
        designVersion: Number(body.designVersion),
        chosenOptionId: String(body.chosenOptionId || ""),
        referenceScreenshots: body.referenceScreenshots,
      },
      human,
    );
    return c.json({ kit });
  });

  app.post("/api/factory/floors/:id/screenshot-judge", async (c) => {
    const human = await mutationActor(c);
    const floorId = requireFloorId(c.req.param("id"));
    const report = await runScreenshotJudge({ floorId, actor: human });
    return c.json(report);
  });
}
