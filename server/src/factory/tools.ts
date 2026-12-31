/**
 * Operator MCP Factory tools. Reads plus create/start/advance (lifecycle).
 * Payloads call the same store/lifecycle functions as the Floor UI.
 */
import { HttpError } from "../auth";
import { getMcpRequestContext } from "../mcp_context";
import { listFloorBots, listFloorTeam } from "./bots";
import { getFloor, listFloors } from "./floors";
import { readClaims } from "./claims";
import { readEntries, verifyChain } from "./ledger";
import {
  advanceFactoryFloor,
  createFactoryFloor,
  danGateForStage,
  hasDanSignoff,
  hasUsageOverride,
  isUsageStartGated,
  MCP_ACTOR,
  pendingGatesFor,
  startFactoryFloor,
} from "./lifecycle";
import { getCursorJob } from "../cursor_jobs";
import { driveFloor, floorWork, setFloorWorkspace, startFloorStep } from "./driver";
import { pauseFloor, resumeFloor, type Actor } from "./floors";
import { getProgress } from "./progress";
import { latestStageRun, reviewProblem } from "./review_verdict";
import {
  assertOperatorStoreReadable,
  attestItem,
  floorRefWarnings,
  isExternalOperator,
  missingJobNote,
  normalizePrincipalId,
  operatorSnapshot,
  recordFloorOperator,
  registerItemsFromOperator,
  stageJobRecord,
  submitItemEvidence,
  submitStageEvidence,
} from "./operator";
import { loadUsagePause } from "./usage_pause";
import { evaluateStageGate } from "./signoffs";

export function factoryFloorListPayload(opts?: { includeArchived?: boolean }) {
  const floors = listFloors({ includeArchived: opts?.includeArchived === true }).map((floor) => {
    const progress = getProgress(floor.id);
    return {
      id: floor.id,
      name: floor.name,
      slug: floor.slug,
      status: floor.status,
      isDevcon1: floor.isDevcon1,
      stage: floor.stage,
      spendCap: floor.spendCap ?? null,
      progress: {
        percentVerified: progress.percentVerified,
        eta: progress.eta,
      },
    };
  });
  return { floors };
}

export function factoryFloorGetPayload(idOrSlug: string) {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  const progress = getProgress(floor.id);
  const team = listFloorTeam(floor.id).map((b) => ({
    id: b.id,
    role: b.factoryRole || "",
    name: b.name,
  }));
  const jobRecord = stageJobRecord(floor);
  return {
    floor,
    team,
    progress: {
      percentVerified: progress.percentVerified,
      eta: progress.eta,
      drops: progress.drops,
      items: progress.items,
    },
    work: floorWork(floor),
    jobRecord,
    ...(jobRecord.status === "missing" ? { jobMissing: jobRecord } : {}),
    executionMode: isExternalOperator(floor) ? "external" : "job",
    warnings: floorRefWarnings(floor),
    ledgerIntegrity: verifyChain(floor.id),
    spendCap: floor.spendCap ?? null,
  };
}

export function factoryLedgerReadPayload(
  idOrSlug: string,
  opts?: { afterSeq?: number; limit?: number; kind?: string; stage?: string; actor?: string },
) {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  const afterSeq = Number(opts?.afterSeq || 0) || 0;
  const limit = Math.min(Math.max(Number(opts?.limit || 50) || 50, 1), 200);
  const kind = String(opts?.kind || "").trim();
  const stage = String(opts?.stage || "").trim();
  const actor = String(opts?.actor || "").trim();
  let entries = readEntries(floor.id).filter((e) => e.seq > afterSeq);
  if (kind) entries = entries.filter((e) => e.kind === kind);
  if (stage) entries = entries.filter((e) => e.stage === stage);
  if (actor) entries = entries.filter((e) => e.actor.id === actor || e.actor.type === actor);
  return { floorId: floor.id, entries: entries.slice(0, limit), ledgerIntegrity: verifyChain(floor.id) };
}

export function factoryClaimsReadPayload(
  idOrSlug: string,
  opts?: { afterSeq?: number; limit?: number; step?: string; verdict?: string },
) {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  const afterSeq = Number(opts?.afterSeq || 0) || 0;
  const limit = Math.min(Math.max(Number(opts?.limit || 50) || 50, 1), 200);
  const step = String(opts?.step || "").trim();
  const verdict = String(opts?.verdict || "").trim();
  let claims = readClaims(floor.id).filter((row) => row.seq > afterSeq);
  if (step) claims = claims.filter((row) => row.step === step);
  if (verdict) claims = claims.filter((row) => row.verdict === verdict);
  return { floorId: floor.id, claims: claims.slice(0, limit) };
}

/** The authenticated MCP token id from the server-side request context. */
function mcpPrincipal(): string {
  const id = String(getMcpRequestContext()?.actorId || "").trim();
  if (!normalizePrincipalId(id)) throw new HttpError(403, "authenticated MCP principal required");
  return id;
}

function mcpProducer(): Actor {
  return { type: "system", id: mcpPrincipal(), label: MCP_ACTOR.label };
}

function lifecycleOperator(): string {
  const id = String(getMcpRequestContext()?.actorId || "").trim();
  if (id) assertOperatorStoreReadable();
  return id;
}

export function factoryFloorCreatePayload(input: {
  projectId: string;
  title: string;
  brief: string;
  actor?: Actor;
  executionMode?: string;
}) {
  const operator = input.actor ? "" : lifecycleOperator();
  const floor = createFactoryFloor({
    projectId: String(input.projectId || ""),
    title: String(input.title || ""),
    brief: String(input.brief || ""),
    actor: input.actor ?? MCP_ACTOR,
    ...(input.executionMode === "external" || input.executionMode === "job"
      ? { executionMode: input.executionMode }
      : {}),
  });
  if (operator) recordFloorOperator(floor.id, operator);
  return {
    floor,
    work: floorWork(floor),
    executionMode: isExternalOperator(floor) ? "external" : "job",
    warnings: floorRefWarnings(floor),
    manager: listFloorBots(floor.id).find((b) => b.factoryRole === "floor_manager") ?? null,
  };
}

/** Operator read: work state, pending approvals, usage gate, pause, override. */
export async function factoryFloorStatePayload(floorId: string) {
  const floor = getFloor(String(floorId || ""));
  if (!floor) throw new HttpError(404, "floor not found");
  const usageStartGated = await isUsageStartGated({ force: false });
  const pause = loadUsagePause();
  const stageGate = evaluateStageGate(floor);
  const missingDiamond = (stageGate.missing ?? []).filter((m) => m === "diamond1" || m === "diamond2");
  const pendingGates = pendingGatesFor(floor, { usageStartGated, missingDiamond });
  const { ensureOwnerApprovalRequest } = await import("./owner_approval");
  const ownerApproval = ensureOwnerApprovalRequest(floor);
  const jobRecord = stageJobRecord(floor);
  const progress = getProgress(floor.id);
  return {
    floorId: floor.id,
    stage: floor.stage,
    status: floor.status,
    paused: Boolean(floor.paused),
    executionMode: isExternalOperator(floor) ? "external" : "job",
    work: floorWork(floor),
    pendingApprovals: pendingGates,
    ownerApproval,
    usageGate: {
      gated: usageStartGated,
      pauseLine: pause.status === "ok" ? pause.percent : null,
      pause,
    },
    usageOverrideOpen: hasUsageOverride(floor.id),
    jobRecord,
    ...(jobRecord.status === "missing" ? { jobMissing: jobRecord, error: missingJobNote(floor) } : {}),
    progress: {
      percentVerified: progress.percentVerified,
      items: progress.items,
    },
    operator: operatorSnapshot(floor.id),
    warnings: floorRefWarnings(floor),
    ledgerIntegrity: verifyChain(floor.id),
    team: listFloorTeam(floor.id).map((b) => ({
      id: b.id,
      role: b.factoryRole || "",
      name: b.name,
    })),
  };
}

export function factoryItemsRegisterPayload(input: {
  floorId: string;
  stage?: string;
  items: Array<{ id?: string; label: string; weight?: number }>;
}) {
  const floor = getFloor(String(input.floorId || ""));
  if (!floor) throw new HttpError(404, "floor not found");
  const stage = (String(input.stage || floor.stage).trim() || floor.stage) as typeof floor.stage;
  const producer = mcpProducer();
  const items = registerItemsFromOperator({
    floorId: floor.id,
    stage,
    actor: producer,
    items: (input.items || []).map((item) => ({
      ...(item.id ? { id: String(item.id) } : {}),
      label: String(item.label || item.id || ""),
      weight: Number(item.weight ?? 1),
    })),
  });
  return { items, registrar: "mcp", producerId: producer.id };
}

export function factoryItemEvidencePayload(input: {
  floorId: string;
  itemId: string;
  commitSha: string;
  testName: string;
  logExcerpt: string;
  artifactLink: string;
}) {
  return submitItemEvidence({
    floorId: String(input.floorId || ""),
    itemId: String(input.itemId || ""),
    actor: mcpProducer(),
    commitSha: String(input.commitSha || ""),
    testName: String(input.testName || ""),
    logExcerpt: String(input.logExcerpt || ""),
    artifactLink: String(input.artifactLink || ""),
  });
}

export function factoryStageEvidencePayload(input: {
  floorId: string;
  repo: string;
  branch: string;
  commitSha: string;
  testResults: string;
  notes?: string;
}) {
  return submitStageEvidence({
    floorId: String(input.floorId || ""),
    actor: mcpProducer(),
    repo: String(input.repo || ""),
    branch: String(input.branch || ""),
    commitSha: String(input.commitSha || ""),
    testResults: String(input.testResults || ""),
    notes: input.notes != null ? String(input.notes) : "",
  });
}

export function factoryItemAttestPayload(input: {
  floorId: string;
  itemId: string;
  note?: string;
}) {
  return attestItem({
    floorId: String(input.floorId || ""),
    itemId: String(input.itemId || ""),
    actor: MCP_ACTOR,
    principalId: mcpPrincipal(),
    note: input.note != null ? String(input.note) : "",
  });
}

/** What the Floor page shows: state, work, what is waiting on a human, and spend. */
export async function factoryFloorViewPayload(floorId: string) {
  const floor = getFloor(String(floorId || ""));
  if (!floor) throw new HttpError(404, "floor not found");
  const { floorView } = await import("./routes");
  return floorView(floor);
}

export async function factoryFloorStartPayload(floorId: string) {
  const operator = lifecycleOperator();
  const result = await startFactoryFloor({ floorId: String(floorId || ""), actor: MCP_ACTOR });
  if (operator && result.status === "started") recordFloorOperator(result.floor.id, operator);
  return result;
}

const BOT_CARRY_ON =
  "This step is finished. A bot does not carry the Floor on; Dan continues it.";
const BOT_SKIP =
  "This step has not finished. A bot does not skip it; start the step first.";

/**
 * A finished step with no gate or sign-off waiting is ready to leave. A bot
 * Start is already refused then; Advance and Resume must not carry it on either.
 */
function finishedStepReadyToLeave(floorId: string): boolean {
  const floor = getFloor(String(floorId || ""));
  if (!floor || floor.status !== "active") return false;
  const run = latestStageRun(floor);
  if (!run || getCursorJob(run.jobId)?.status !== "done" || reviewProblem(floor)) return false;
  return floorWork(floor).state === "ready";
}

function refuseBotCarryOn(floorId: string, actor: Actor | undefined) {
  if (!actor || actor.type === "human") return;
  if (finishedStepReadyToLeave(floorId)) throw new HttpError(409, BOT_CARRY_ON);
}

/** A Dan gate still waiting is not a skip: Advance stays waiting_on_dan. */
function danGateWaiting(floor: NonNullable<ReturnType<typeof getFloor>>): boolean {
  const gate = danGateForStage(floor.stage);
  if (!gate) return false;
  return !hasDanSignoff(floor.id, gate);
}

function stageHasFinishedRun(floorId: string): boolean {
  const floor = getFloor(String(floorId || ""));
  if (!floor) return false;
  const run = latestStageRun(floor);
  return Boolean(run && getCursorJob(run.jobId)?.status === "done");
}

function refuseBotSkip(floorId: string, actor: Actor | undefined) {
  if (!actor || actor.type === "human") return;
  const floor = getFloor(String(floorId || ""));
  if (!floor || floor.status !== "active" || floor.paused) return;
  if (danGateWaiting(floor)) return;
  if (!stageHasFinishedRun(floorId)) throw new HttpError(409, BOT_SKIP);
}

export function factoryFloorAdvancePayload(
  floorId: string,
  opts?: { toStage?: string; actor?: Actor },
) {
  const floor = getFloor(String(floorId || ""));
  // Paused Floors still refuse advance as paused, same as the Floor page.
  if (floor && !floor.paused) {
    refuseBotCarryOn(floorId, opts?.actor);
    refuseBotSkip(floorId, opts?.actor);
  }
  const operator = opts?.actor ? "" : lifecycleOperator();
  const result = advanceFactoryFloor({
    floorId: String(floorId || ""),
    actor: opts?.actor ?? MCP_ACTOR,
    ...(opts?.toStage ? { toStage: opts.toStage as never } : {}),
  });
  if (operator && result.status === "advanced") recordFloorOperator(result.floor.id, operator);
  return result;
}

// Same functions as the Floor page buttons, for Home Base bots.

function requireActiveFloor(floorId: string) {
  const floor = getFloor(String(floorId || ""));
  if (!floor) throw new HttpError(404, "floor not found");
  return floor;
}

/**
 * Start or Retry, whichever the Floor page would offer. A bot does not get
 * Continue: once its step has finished, only Dan carries the Floor on.
 */
export async function factoryFloorRunPayload(floorId: string, actor: Actor) {
  const id = String(floorId || "");
  const before = getFloor(id);
  const run = before && before.status === "active" && !before.paused ? latestStageRun(before) : null;
  if (
    actor.type !== "human" &&
    run &&
    getCursorJob(run.jobId)?.status === "done" &&
    before &&
    !reviewProblem(before)
  ) {
    throw new HttpError(409, BOT_CARRY_ON);
  }
  const result = await startFloorStep(id, actor);
  const floor = requireActiveFloor(floorId);
  return { ...result, paused: Boolean(floor.paused), needsYou: (await factoryFloorViewPayload(floor.id)).needsYou };
}

export async function factoryFloorWorkspacePayload(floorId: string, projectId: string, actor: Actor) {
  const floor = setFloorWorkspace(String(floorId || ""), String(projectId || ""), actor);
  return { floor, work: floorWork(floor) };
}

export async function factoryFloorPausePayload(floorId: string, actor: Actor) {
  const floor = pauseFloor(String(floorId || ""), actor);
  return { floor, paused: true, work: floorWork(floor) };
}

export async function factoryFloorResumePayload(floorId: string, actor: Actor) {
  // Refuse before unpausing, so a finished step stays where Pause left it.
  refuseBotCarryOn(floorId, actor);
  const floor = resumeFloor(String(floorId || ""), actor);
  await driveFloor(floor.id, "resume", actor);
  const now = requireActiveFloor(floor.id);
  return { floor: now, paused: false, work: floorWork(now) };
}
