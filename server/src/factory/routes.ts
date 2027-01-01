/**
 * Human Factory HTTP API (phase 1 J5).
 * Every handler calls the store. Actor is the session subject, never a body field.
 */
import type { Context, Hono } from "hono";
import { HttpError, bearerFromHeader } from "../auth";
import { botChatSend, findFactoryBot, resolveBotChatMode, resolveBotModel } from "../bots";
import { driveFloor, floorWork, setFloorWorkspace, startFloorStep } from "./driver";
import { getBotSpend } from "../bot_spend";
import { assertSameOrigin, requireAuth } from "../http";
import { verifyRunHookSecret } from "../internal_secrets";
import { forbiddenMcpBearerReason } from "../mcp_admin";
import { assertCsrf, csrfRequired, readSessionCookie } from "../session_cookie";
import { verifiedHumanFromSession, type VerifiedHumanActor } from "./session_actor";
import { addFactoryBot, getFloorAuditor, listFloorBots, listFloorTeam } from "./bots";
import { verifiedFactoryBotFromCredential } from "./bot_actor";
import {
  archiveFloor,
  getFloor,
  listFloors,
  pauseFloor,
  restoreFloor,
  resumeFloor,
  _replaceFloorRecord,
  type Actor,
  type Floor,
  type FloorStage,
} from "./floors";
import {
  advanceFactoryFloor,
  approveDanGate,
  createFactoryFloor,
  hasUsageOverride,
  isUsageStartGated,
  pendingGatesFor,
  type DanGate,
} from "./lifecycle";
import {
  DEFAULT_USAGE_PAUSE_PERCENT,
  USAGE_PAUSE_FILE_UNREADABLE_NOTE,
  loadUsagePause,
  saveUsagePausePercent,
} from "./usage_pause";
import { isDevcon1Instance } from "./instance";
import { appendEntry, readEntries, verifyChain, type EvidenceRef } from "./ledger";
import { evaluateFloorAction } from "./policy";
import { recordAuditorClaim, registerItemsFromAuditor } from "./auditor";
import { inspectClaimsLedger, readClaims } from "./claims";
import { failItem, getProgress, registerItems, reopenItem, verifyItem } from "./progress";
import {
  FLOOR_PRESETS,
  PRESET_ALLOWED_KEYS,
  applyFloorPreset,
  applySettingsPatch,
  assertKnownModels,
  matchFloorPreset,
  type SettingsPatch,
} from "./settings";
import { evaluateStageGate, recordSignoff } from "./signoffs";
import { scrubData } from "./scrub";
import { registerFactoryPhase4Routes } from "./phase4_routes";
import { registerFactoryPhase5Routes } from "../factory_phase5_routes";
import { registerFactorySecretRoutes } from "./secrets_routes";
import { repairFloorClaimsLedger } from "../factory_proving";
import { aggregateJobsUsageBySource } from "../cursor_job_usage";
import { listProjectCursorJobs, acceptCodeQualityFindings } from "../cursor_jobs";

const STAGES = new Set<FloorStage>([
  "feasibility",
  "spec1",
  "spec2",
  "diamond1",
  "plan",
  "build",
  "qa",
  "ui_judge",
  "release",
  "final_proving",
  "diamond2",
]);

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
 * Spec review is a human web read: session required, MCP tokens refused,
 * foreign Origin refused. CSRF is not required on GET (same as other Factory reads).
 */
async function specReadActor(c: Ctx): Promise<VerifiedHumanActor> {
  const token = bearerFromHeader(c.req.header("authorization"));
  if (token && /^hb_mcp_/i.test(token)) {
    throw new HttpError(403, { message: "MCP tokens cannot read the web spec review", code: "forbidden" });
  }
  const origin = (c.req.header("origin") || "").trim();
  if (origin) assertSameOrigin(c);
  return humanActor(c);
}

/**
 * Factory writes use Dan's web/Tunnel path only: cookie session, CSRF, and a
 * same-origin Origin. Any Authorization header is refused, including a session
 * JWT, an MCP token, a bot runtime token, a job env token, or a callback Bearer.
 */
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
    throw new HttpError(403, {
      code: "csrf_origin",
      message: "Origin required",
    });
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

function requireFloor(id: string): Floor {
  const floor = getFloor(id);
  if (!floor) throw new HttpError(404, "floor not found");
  return floor;
}

function stageOf(raw: unknown): FloorStage {
  const stage = String(raw || "").trim() as FloorStage;
  if (!STAGES.has(stage)) throw new HttpError(400, "stage required");
  return stage;
}

function floorSpend(floorId: string): { tokens: number; turns: number } {
  let tokens = 0;
  let turns = 0;
  for (const bot of listFloorBots(floorId)) {
    const spend = getBotSpend(bot.id);
    tokens += Number(spend.usage.tokens) || 0;
    turns += Number(spend.usage.turns) || 0;
  }
  return { tokens, turns };
}

function floorJobUsage(floorId: string) {
  const jobs = listFloorBots(floorId).flatMap((b) => listProjectCursorJobs(b.projectId));
  return aggregateJobsUsageBySource(jobs);
}

function floorCodeQuality(floorId: string): { status: "pass" | "needs_you"; reasons: string[] } {
  const jobs = listFloorBots(floorId).flatMap((b) => listProjectCursorJobs(b.projectId));
  const latest = jobs.find((j) => j.codeQuality);
  if (!latest?.codeQuality || latest.codeQuality.ok) return { status: "pass", reasons: [] };
  const reasons = [
    latest.codeQuality.reason,
    ...latest.codeQuality.secrets.map((f) => `${f.path}:${f.line} ${f.rule}`),
    ...latest.codeQuality.slop.map((f) => `${f.path}:${f.line} ${f.rule}`),
  ];
  return { status: "needs_you", reasons };
}

/** Floor bots with the face the Bots list draws for them (avatar chip, color, form). */
function floorTeamRow(
  b: ReturnType<typeof listFloorBots>[number],
  chat: boolean,
) {
  return {
    id: b.id,
    name: b.name,
    role: b.factoryRole || "",
    hidden: b.hidden === true,
    avatar: b.avatar,
    color: b.color,
    ...(b.form ? { form: b.form } : {}),
    ...(chat
      ? {
          projectId: b.projectId,
          primaryChatId: b.primaryChatId,
          model: resolveBotModel(b),
          chatMode: resolveBotChatMode(b),
        }
      : {}),
  };
}

function floorTeam(floorId: string) {
  return listFloorTeam(floorId).map((b) => floorTeamRow(b, false));
}

/** Human Floor page: same team, plus the chat ids BotChatPanel needs. */
function floorTeamChat(floorId: string) {
  return listFloorTeam(floorId).map((b) => floorTeamRow(b, true));
}

export async function floorView(floor: Floor) {
  const progress = getProgress(floor.id);
  const ledgerIntegrity = verifyChain(floor.id);
  const openEscalation = readEntries(floor.id).some((e) => e.kind === "escalation");
  // Spend cap is display-only. Crossing it does not mark the Floor blocked.
  const blocked = !ledgerIntegrity.ok || openEscalation;
  const attention = claimsNeedsYou(floor.id);
  const team = floorTeamChat(floor.id);
  // Same gate as start (UNKNOWN / stale / at-or-over line); no forced refresh on GET.
  const usageStartGated = await isUsageStartGated({ force: false });
  const stageGate = evaluateStageGate(floor);
  const missingDiamond = (stageGate.missing ?? []).filter((m) => m === "diamond1" || m === "diamond2");
  const pendingGates = scrubData(pendingGatesFor(floor, { usageStartGated, missingDiamond }));
  const { ensureOwnerApprovalRequest } = await import("./owner_approval");
  const ownerApproval = ensureOwnerApprovalRequest(floor);
  return {
    floor,
    work: floorWork(floor),
    paused: Boolean(floor.paused),
    pendingGates,
    ownerApproval,
    preset: matchFloorPreset(floor.settings),
    team,
    spend: floorSpend(floor.id),
    jobUsage: floorJobUsage(floor.id),
    codeQuality: floorCodeQuality(floor.id),
    spendCap: floor.spendCap ?? null,
    usageOverride: hasUsageOverride(floor.id),
    usageStartGated,
    blocked,
    needsYou: attention.needsYou,
    needsYouMessage: attention.needsYouMessage,
    ledgerIntegrity,
    progress,
  };
}

function signoffEvidence(raw: unknown): EvidenceRef[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, "sign-off requires a QA or Ops report");
  }
  const evidence = raw.filter((ev): ev is EvidenceRef => Boolean(ev) && typeof ev === "object");
  const ok = evidence.some(
    (ev) =>
      ev.type === "report" &&
      (ev.kind === "qa_report" || ev.kind === "ops_report") &&
      String(ev.ref || "").trim().length > 0,
  );
  if (!ok) throw new HttpError(400, "sign-off requires a QA or Ops report");
  return evidence;
}

const EVIDENCE_TYPES = new Set<EvidenceRef["type"]>([
  "file",
  "url",
  "commit",
  "job",
  "run",
  "log",
  "ledger",
  "screenshot",
  "report",
]);

/**
 * The Floor Auditor's run credential. The bot id is the one stored when the
 * server minted that credential. Role, auditorId, bot id, and secret in the
 * body are not read. A human session cookie and an MCP token are not this
 * credential.
 *
 * A Bearer run credential is not sent by browsers on their own, so a missing
 * Origin is not CSRF. A foreign Origin is still rejected. Cookie sessions
 * keep the Origin and CSRF checks, then are refused.
 */
function auditorCaller(c: Ctx) {
  const token = bearerFromHeader(c.req.header("authorization"));
  const run = token ? verifyRunHookSecret(token) : null;
  if (run?.botId) {
    const origin = (c.req.header("origin") || "").trim();
    if (origin) assertSameOrigin(c);
    return verifiedFactoryBotFromCredential(run);
  }
  if (token && /^hb_mcp_/i.test(token)) {
    throw new HttpError(403, "only the Floor Auditor can record a claim");
  }
  if (readSessionCookie(c)) {
    const origin = (c.req.header("origin") || "").trim();
    if (!origin) {
      throw new HttpError(403, { code: "csrf_origin", message: "Origin required" });
    }
    assertSameOrigin(c);
    assertCsrf(c);
  }
  throw new HttpError(403, "only the Floor Auditor can record a claim");
}

function claimEvidence(raw: unknown): EvidenceRef[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw new HttpError(400, "evidence must be a list");
  const out: EvidenceRef[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const rec = row as { type?: unknown; ref?: unknown };
    const ref = String(rec.ref ?? "").trim();
    if (!ref) continue;
    const kind = String(rec.type || "");
    const type = EVIDENCE_TYPES.has(kind as EvidenceRef["type"]) ? (kind as EvidenceRef["type"]) : "file";
    out.push({ type, ref });
  }
  return out;
}

function objectField(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

function claimsNeedsYou(floorId: string): { needsYou: boolean; needsYouMessage: string | null } {
  try {
    const health = inspectClaimsLedger(floorId);
    if (!health.ok && health.reason === "damaged") {
      return { needsYou: true, needsYouMessage: health.message };
    }
  } catch {
    /* an invalid id is not a damaged ledger */
  }
  return { needsYou: false, needsYouMessage: null };
}

function progressSummary(floor: Floor) {
  const progress = getProgress(floor.id);
  return {
    percentVerified: progress.percentVerified,
    eta: progress.eta,
    drops: progress.drops.slice(-1),
  };
}

export function registerFactoryRoutes(app: Hono): void {
  app.get("/api/factory/instance", async (c) => {
    await humanActor(c);
    return c.json({ isDevcon1Instance: isDevcon1Instance() });
  });

  app.get("/api/factory/floors", async (c) => {
    await humanActor(c);
    const includeArchived =
      c.req.query("includeArchived") === "1" || c.req.query("includeArchived") === "true";
    const { ensureOwnerApprovalRequest } = await import("./owner_approval");
    const floors = listFloors({ includeArchived }).map((floor) => {
      const chain = verifyChain(floor.id);
      const openEscalation = readEntries(floor.id).some((e) => e.kind === "escalation");
      const attention = claimsNeedsYou(floor.id);
      const ownerApproval = ensureOwnerApprovalRequest(floor);
      return {
        ...floor,
        progress: progressSummary(floor),
        spend: floorSpend(floor.id),
        spendCap: floor.spendCap ?? null,
        blocked: !chain.ok || openEscalation,
        needsYou: attention.needsYou,
        needsYouMessage: attention.needsYouMessage,
        team: floorTeam(floor.id),
        ownerApproval,
      };
    });
    return c.json({ floors });
  });

  app.get("/api/factory/owner-approvals", async (c) => {
    await humanActor(c);
    const { listOwnerApprovalRequests } = await import("./owner_approval");
    const statusRaw = String(c.req.query("status") || "").trim();
    const status =
      statusRaw === "pending" || statusRaw === "approved" || statusRaw === "rejected"
        ? statusRaw
        : undefined;
    const floorId = String(c.req.query("floorId") || "").trim();
    return c.json({
      requests: listOwnerApprovalRequests({
        ...(floorId ? { floorId } : {}),
        ...(status ? { status } : {}),
      }),
    });
  });

  app.get("/api/factory/owner-approvals/:id", async (c) => {
    await specReadActor(c);
    const { ownerApprovalDetail } = await import("./spec_review");
    return c.json(
      ownerApprovalDetail(c.req.param("id"), {
        sha: c.req.query("sha"),
        path: c.req.query("path"),
      }),
    );
  });

  app.get("/api/factory/usage-pause", async (c) => {
    await humanActor(c);
    const loaded = loadUsagePause();
    if (loaded.status === "UNKNOWN") {
      return c.json({
        status: "UNKNOWN",
        note: USAGE_PAUSE_FILE_UNREADABLE_NOTE,
        default: DEFAULT_USAGE_PAUSE_PERCENT,
      });
    }
    return c.json({
      status: "ok",
      percent: loaded.percent,
      default: DEFAULT_USAGE_PAUSE_PERCENT,
    });
  });

  app.put("/api/factory/usage-pause", async (c) => {
    await mutationActor(c);
    const body = await readBody(c);
    const percent = saveUsagePausePercent(Number(body.percent));
    return c.json({
      status: "ok",
      percent,
      default: DEFAULT_USAGE_PAUSE_PERCENT,
    });
  });

  app.post("/api/factory/floors", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const projectId = body.workspaceProjectId
      ? String(body.workspaceProjectId)
      : body.projectId
        ? String(body.projectId)
        : "";
    // Single create path (UI + MCP share createFactoryFloor).
    const floor = createFactoryFloor({
      ...(projectId ? { projectId } : {}),
      title: String(body.title ?? body.name ?? ""),
      brief: String(body.brief ?? body.idea ?? ""),
      actor: plainHuman(human),
      ...(typeof body.isDevcon1 === "boolean" ? { isDevcon1: body.isDevcon1 } : {}),
      ...(body.settings && typeof body.settings === "object" && !Array.isArray(body.settings)
        ? { settings: body.settings as Record<string, unknown> }
        : {}),
      ...(body.spendCap && typeof body.spendCap === "object"
        ? { spendCap: body.spendCap as Floor["spendCap"] }
        : {}),
      ...(body.workspacePath ? { workspacePath: String(body.workspacePath) } : {}),
      ...(body.workspaceRemoteUrl
        ? { workspaceRemoteUrl: String(body.workspaceRemoteUrl) }
        : {}),
      ...(body.workspaceName ? { workspaceName: String(body.workspaceName) } : {}),
      ...(body.wantToSee != null ? { wantToSee: String(body.wantToSee) } : {}),
      ...(body.executionMode === "external" || body.executionMode === "job"
        ? { executionMode: body.executionMode }
        : {}),
    });
    return c.json({
      floor,
      manager: listFloorBots(floor.id).find((b) => b.factoryRole === "floor_manager") ?? null,
    });
  });

  app.post("/api/factory/floors/:id/start", async (c) => {
    const human = await mutationActor(c);
    const result = await startFloorStep(c.req.param("id"), plainHuman(human));
    return c.json(result);
  });

  app.post("/api/factory/floors/:id/workspace", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const floor = setFloorWorkspace(
      c.req.param("id"),
      String(body.projectId || ""),
      plainHuman(human),
    );
    return c.json({ floor, work: floorWork(floor) });
  });

  app.post("/api/factory/floors/:id/advance", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const result = advanceFactoryFloor({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
      ...(body.toStage || body.stage
        ? { toStage: stageOf(body.toStage ?? body.stage) }
        : {}),
    });
    return c.json(result);
  });

  app.post("/api/factory/floors/:id/dan-gates/:gate", async (c) => {
    const human = await mutationActor(c);
    const gate = String(c.req.param("gate") || "").trim() as DanGate;
    const body = await readBody(c);
    if (gate === "spec") {
      const floor = requireFloor(c.req.param("id"));
      const { assertShownSpecSha } = await import("./spec_review");
      assertShownSpecSha(floor, body.sha);
    }
    const approved = approveDanGate({
      floorId: c.req.param("id"),
      gate,
      actor: plainHuman(human),
    });
    if (gate === "spec") {
      const { recordOwnerApprovalFromExistingGate } = await import("./owner_approval");
      recordOwnerApprovalFromExistingGate({
        floorId: approved.floorId,
        actor: plainHuman(human),
      });
    }
    await driveFloor(approved.floorId, "approve", plainHuman(human));
    return c.json(approved);
  });

  app.post("/api/factory/owner-approvals/:id/decide", async (c) => {
    const human = await mutationActor(c);
    if (human.id !== "homebase") {
      throw new HttpError(403, "only the owner can approve or reject a spec request");
    }
    const body = await readBody(c);
    const decision = String(body.decision || "").trim();
    if (decision !== "approve" && decision !== "reject") {
      throw new HttpError(400, "decision must be approve or reject");
    }
    const { decideOwnerApproval } = await import("./owner_approval");
    const result = await decideOwnerApproval({
      requestId: c.req.param("id"),
      decision,
      note: body.note != null ? String(body.note) : "",
      sha: body.sha != null ? String(body.sha) : "",
      actor: plainHuman(human),
    });
    return c.json(result);
  });

  app.get("/api/factory/floors/:id", async (c) => {
    await humanActor(c);
    return c.json(await floorView(requireFloor(c.req.param("id"))));
  });

  app.post("/api/factory/floors/:id/archive", async (c) => {
    const human = await mutationActor(c);
    const floor = archiveFloor(c.req.param("id"), plainHuman(human));
    return c.json({ floor });
  });

  app.post("/api/factory/floors/:id/restore", async (c) => {
    const human = await mutationActor(c);
    const floor = restoreFloor(c.req.param("id"), plainHuman(human));
    return c.json({ floor });
  });

  app.post("/api/factory/floors/:id/pause", async (c) => {
    const human = await mutationActor(c);
    const floor = pauseFloor(c.req.param("id"), plainHuman(human));
    return c.json({ floor, paused: true });
  });

  app.post("/api/factory/floors/:id/resume", async (c) => {
    const human = await mutationActor(c);
    const floor = resumeFloor(c.req.param("id"), plainHuman(human));
    await driveFloor(floor.id, "resume", plainHuman(human));
    return c.json({ floor, paused: false });
  });

  app.post("/api/factory/floors/:id/preset", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    return c.json(await applyFloorPreset(c.req.param("id"), body, { actor: plainHuman(human) }));
  });

  app.get("/api/factory/floors/:id/settings", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    return c.json({
      floorId: floor.id,
      isDevcon1: floor.isDevcon1,
      isDevcon1Instance: isDevcon1Instance(),
      settings: floor.settings,
      spendCap: floor.spendCap ?? null,
      preset: matchFloorPreset(floor.settings),
      presets: FLOOR_PRESETS,
      presetKeys: PRESET_ALLOWED_KEYS,
    });
  });

  app.patch("/api/factory/floors/:id/settings", async (c) => {
    const human = await mutationActor(c);
    const body = await readBody(c);
    const patch: SettingsPatch = {};
    if (body.settings && typeof body.settings === "object" && !Array.isArray(body.settings)) {
      Object.assign(patch, body.settings);
    }
    if (typeof body.isDevcon1 === "boolean") patch.isDevcon1 = body.isDevcon1;
    if (patch.stageModels && typeof patch.stageModels === "object" && !Array.isArray(patch.stageModels)) {
      await assertKnownModels(Object.values(patch.stageModels).map((m) => String(m ?? "")));
    }
    const confirmation = String(body.confirmation || "").trim();
    const floor = applySettingsPatch(c.req.param("id"), patch, {
      actor: plainHuman(human),
      confirmRestricted: body.confirmRestricted === true,
      confirmAutoMergeDevelopmentGrok:
        body.confirmAutoMergeDevelopmentGrok === true || confirmation === "development_grok",
    });
    return c.json({ floor });
  });

  app.get("/api/factory/floors/:id/policy", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    const result = evaluateFloorAction(floor, {
      action: c.req.query("action") || "",
      env: c.req.query("env") || "",
      accountKind: c.req.query("accountKind") || "",
      target: {
        projectId: c.req.query("projectId"),
        path: c.req.query("path"),
        name: c.req.query("name"),
        remoteUrl: c.req.query("remoteUrl"),
      },
    });
    return c.json(result);
  });

  app.get("/api/factory/floors/:id/bots", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    return c.json({
      bots: listFloorBots(floor.id).map((b) => ({
        id: b.id,
        name: b.name,
        role: b.factoryRole || "",
        hidden: b.hidden === true,
      })),
    });
  });

  app.post("/api/factory/floors/:id/verifier", async (c) => {
    const human = await mutationActor(c);
    const floor = requireFloor(c.req.param("id"));
    const body = await readBody(c);
    const { registerFloorVerifier } = await import("./operator");
    const verifier = registerFloorVerifier({
      floorId: floor.id,
      tokenId: String(body.tokenId || ""),
      botId: String(body.botId || ""),
      actor: plainHuman(human),
    });
    return c.json({ verifier });
  });

  app.post("/api/factory/floors/:id/bots", async (c) => {
    await mutationActor(c);
    const floor = requireFloor(c.req.param("id"));
    const body = await readBody(c);
    const bot = await addFactoryBot(floor, String(body.role || ""), {
      ...(body.name ? { name: String(body.name) } : {}),
    });
    return c.json({ bot: { id: bot.id, name: bot.name, role: bot.factoryRole, hidden: bot.hidden } });
  });

  app.get("/api/factory/floors/:id/bots/:botId", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    const bot = findFactoryBot(c.req.param("botId"));
    if (!bot || bot.factoryFloorId !== floor.id) throw new HttpError(404, "bot not found");
    return c.json({
      bot: { id: bot.id, name: bot.name, role: bot.factoryRole || "", hidden: bot.hidden === true },
    });
  });

  app.get("/api/factory/floors/:id/bots/:botId/chat", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    const bot = findFactoryBot(c.req.param("botId"));
    if (!bot || bot.factoryFloorId !== floor.id) throw new HttpError(404, "bot not found");
    const { getWorkspace } = await import("../cursor");
    const chatId = bot.primaryChatId;
    const tab = getWorkspace(bot.projectId).tabs.find((t) => t.id === chatId);
    const messages = (tab?.messages || []).slice(-50);
    return c.json({
      botId: bot.id,
      projectId: bot.projectId,
      chatId,
      messages,
      running: Boolean(tab?.running),
    });
  });

  app.post("/api/factory/floors/:id/bots/:botId/chat", async (c) => {
    await mutationActor(c);
    const floor = requireFloor(c.req.param("id"));
    const bot = findFactoryBot(c.req.param("botId"));
    if (!bot || bot.factoryFloorId !== floor.id) throw new HttpError(404, "bot not found");
    const body = await readBody(c);
    const result = await botChatSend({
      botId: bot.id,
      prompt: String(body.prompt || ""),
      sourceLabel: "factory",
      factoryInternal: true,
      mode: body.mode != null ? String(body.mode) : undefined,
      recursive: body.recursive,
    });
    return c.json(result);
  });

  app.get("/api/factory/floors/:id/claims", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    const afterSeq = Number(c.req.query("afterSeq") || 0) || 0;
    const limit = Math.min(Math.max(Number(c.req.query("limit") || 50) || 50, 1), 200);
    const step = String(c.req.query("step") || "").trim();
    const verdict = String(c.req.query("verdict") || "").trim();
    let rows = readClaims(floor.id).filter((row) => row.seq > afterSeq);
    if (step) rows = rows.filter((row) => row.step === step);
    if (verdict) rows = rows.filter((row) => row.verdict === verdict);
    return c.json({ floorId: floor.id, claims: rows.slice(0, limit) });
  });

  app.post("/api/factory/floors/:id/claims", async (c) => {
    const caller = auditorCaller(c);
    const floor = getFloor(c.req.param("id"));
    const auditor = floor ? getFloorAuditor(floor.id) : null;
    if (!floor || !auditor || auditor.id !== caller.id) {
      throw new HttpError(403, "only the Floor Auditor can record a claim");
    }
    const body = await readBody(c);
    // auditor, role, actor, auditorId, and auditorBotId in the body are not
    // the caller. recordAuditorClaim stores the verified run credential's bot id.
    const evidence = claimEvidence(body.evidence);
    const result = await recordAuditorClaim({
      floorId: floor.id,
      caller,
      commit: body.commit,
      step: String(body.step ?? ""),
      ask: String(body.ask ?? ""),
      claim: String(body.claim ?? ""),
      ...(evidence ? { evidence } : {}),
      ...(objectField(body.dev) ? { dev: objectField(body.dev) } : {}),
      ...(objectField(body.qa) ? { qa: objectField(body.qa) } : {}),
      ...(body.producerBotId != null ? { producerBotId: String(body.producerBotId) } : {}),
      ...(body.itemId != null ? { itemId: String(body.itemId) } : {}),
    });
    if (result.skipped) {
      return c.json({
        skipped: true,
        recorded: false,
        reason: result.reason || "auditor is off",
      });
    }
    return c.json({
      skipped: false,
      recorded: true,
      record: result.record,
      escalated: result.escalated,
    });
  });

  app.post("/api/factory/floors/:id/claims/repair", async (c) => {
    const human = await mutationActor(c);
    const repaired = repairFloorClaimsLedger({
      floorId: c.req.param("id"),
      actor: plainHuman(human),
    });
    return c.json(repaired);
  });

  app.get("/api/factory/floors/:id/ledger", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    const afterSeq = Number(c.req.query("afterSeq") || 0) || 0;
    const limit = Math.min(Math.max(Number(c.req.query("limit") || 50) || 50, 1), 200);
    const kind = String(c.req.query("kind") || "").trim();
    const stage = String(c.req.query("stage") || "").trim();
    const actor = String(c.req.query("actor") || "").trim();
    let entries = readEntries(floor.id).filter((e) => e.seq > afterSeq);
    if (kind) entries = entries.filter((e) => e.kind === kind);
    if (stage) entries = entries.filter((e) => e.stage === stage);
    if (actor) entries = entries.filter((e) => e.actor.id === actor || e.actor.type === actor);
    return c.json({ entries: entries.slice(0, limit), ledgerIntegrity: verifyChain(floor.id) });
  });

  app.post("/api/factory/floors/:id/ledger/notes", async (c) => {
    const human = await mutationActor(c);
    const floor = requireFloor(c.req.param("id"));
    const body = await readBody(c);
    const text = String(body.text ?? body.note ?? "").trim();
    if (!text) throw new HttpError(400, "note text required");
    const entry = appendEntry({
      floorId: floor.id,
      kind: "note",
      actor: plainHuman(human),
      evidence: [],
      evidenceNote: text,
      source: "human",
    });
    _replaceFloorRecord({
      ...floor,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    });
    return c.json({ entry });
  });

  app.post("/api/factory/floors/:id/items", async (c) => {
    const human = await mutationActor(c);
    const floor = requireFloor(c.req.param("id"));
    const body = await readBody(c);
    const stage = stageOf(body.stage);
    let raw = body.items;
    if (!Array.isArray(raw) && Array.isArray(body.itemIds)) {
      raw = (body.itemIds as unknown[]).map((id) => ({
        id: String(id),
        label: String(id),
        weight: 1,
      }));
    }
    if (!Array.isArray(raw)) throw new HttpError(400, "items required");
    const itemsIn = raw.map((row) => {
      const item = row as { label?: unknown; weight?: unknown; id?: unknown; producerBotId?: unknown };
      return {
        label: String(item.label || ""),
        weight: Number(item.weight),
        ...(item.id ? { id: String(item.id) } : {}),
        ...(item.producerBotId ? { producerBotId: String(item.producerBotId) } : {}),
      };
    });
    const posted = body.actor;
    if (posted && typeof posted === "object" && !Array.isArray(posted)) {
      const kind = String((posted as { type?: unknown }).type || "");
      if (kind === "bot") {
        const items = registerItemsFromAuditor({
          floorId: floor.id,
          stage,
          auditorId: String((posted as { id?: unknown }).id || ""),
          items: itemsIn,
        });
        return c.json({ items, registrar: "auditor" });
      }
      if (kind && kind !== "human") {
        throw new HttpError(403, "only a human or the Auditor can register items");
      }
    }
    const items = registerItems({
      floorId: floor.id,
      stage,
      actor: plainHuman(human),
      items: itemsIn,
    });
    return c.json({ items });
  });

  app.post("/api/factory/floors/:id/signoffs", async (c) => {
    const human = await mutationActor(c);
    const floor = requireFloor(c.req.param("id"));
    const body = await readBody(c);
    const roleEarly = String(body.role || "").trim();
    if (roleEarly === "spec") {
      const { assertShownSpecSha } = await import("./spec_review");
      assertShownSpecSha(floor, body.sha);
    }
    const verdict = String(body.verdict || "").trim().toLowerCase();
    const itemId = String(body.itemId || "").trim();
    if (verdict) {
      if (verdict !== "pass" && verdict !== "fail" && verdict !== "reopen") {
        throw new HttpError(400, "verdict must be pass, fail, or reopen");
      }
      const role = String(body.role || "").trim();
      if (role !== "qa" && role !== "ops") {
        throw new HttpError(400, "role must be qa or ops");
      }
      const evidence = signoffEvidence(body.evidence);
      if (verdict === "fail" || verdict === "reopen") {
        const reason = String(body.reason || "").trim();
        if (!reason) throw new HttpError(400, "reason required");
        if (!itemId) throw new HttpError(400, "itemId required");
        const item =
          verdict === "fail"
            ? failItem({ floorId: floor.id, itemId, actor: human, reason })
            : reopenItem({ floorId: floor.id, itemId, actor: human, reason });
        const signed = recordSignoff({
          floorId: floor.id,
          role,
          actor: human,
          stage: item.stage,
          evidence,
          evidenceNote: reason,
          verdict: verdict === "reopen" ? "reopen" : "fail",
        });
        return c.json({ ...signed, verdict, item });
      }
      if (itemId) {
        const item = verifyItem({
          floorId: floor.id,
          itemId,
          actor: human,
          evidence,
          ...(body.evidenceNote != null ? { evidenceNote: String(body.evidenceNote) } : {}),
        });
        const signed = recordSignoff({
          floorId: floor.id,
          role,
          actor: human,
          stage: item.stage,
          evidence,
          verdict: "pass",
          ...(body.evidenceNote != null ? { evidenceNote: String(body.evidenceNote) } : {}),
        });
        return c.json({ ...signed, verdict: "pass", item });
      }
      const signed = recordSignoff({
        floorId: floor.id,
        role,
        actor: human,
        ...(body.stage ? { stage: stageOf(body.stage) } : {}),
        evidence,
        verdict: "pass",
        ...(body.evidenceNote != null ? { evidenceNote: String(body.evidenceNote) } : {}),
      });
      return c.json({ ...signed, verdict: "pass" });
    }
    const result = recordSignoff({
      floorId: floor.id,
      role: String(body.role || ""),
      actor: human,
      ...(body.stage ? { stage: stageOf(body.stage) } : {}),
      ...(Array.isArray(body.evidence) ? { evidence: body.evidence as never } : {}),
      ...(body.evidenceNote != null ? { evidenceNote: String(body.evidenceNote) } : {}),
    });
    await driveFloor(floor.id, "approve", plainHuman(human));
    return c.json(result);
  });

  app.get("/api/factory/floors/:id/progress", async (c) => {
    await humanActor(c);
    const floor = requireFloor(c.req.param("id"));
    const stageRaw = String(c.req.query("stage") || "").trim();
    const progress = getProgress(floor.id, stageRaw ? { stage: stageOf(stageRaw) } : {});
    return c.json(progress);
  });

  registerFactoryPhase5Routes(app);
  app.post("/api/projects/:projectId/cursor-jobs/:jobId/code-quality/accept", async (c) => {
    await mutationActor(c);
    const body = await readBody(c);
    const ids = Array.isArray(body.ids) ? body.ids.map((id) => String(id)) : [];
    const res = acceptCodeQualityFindings(c.req.param("projectId"), c.req.param("jobId"), ids);
    if (!res.ok) throw new HttpError(res.httpStatus, res.error);
    return c.json({ ok: true, job: res.job });
  });

  registerFactoryPhase4Routes(app);
  registerFactorySecretRoutes(app);

  app.on(["PUT", "DELETE"], "/api/factory", (c) =>
    c.json({ detail: "method not allowed" }, 405),
  );
  app.on(["PUT", "DELETE"], "/api/factory/*", (c) =>
    c.json({ detail: "method not allowed" }, 405),
  );
}
