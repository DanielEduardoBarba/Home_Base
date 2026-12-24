/**
 * Operator MCP Factory tools. Reads plus create/start/advance (lifecycle).
 * Payloads call the same store/lifecycle functions as the Floor UI.
 */
import { HttpError } from "../auth";
import { listFloorBots } from "./bots";
import { getFloor, listFloors } from "./floors";
import { readClaims } from "./claims";
import { readEntries, verifyChain } from "./ledger";
import {
  advanceFactoryFloor,
  createFactoryFloor,
  danGateForStage,
  MCP_ACTOR,
  startFactoryFloor,
} from "./lifecycle";
import { getCursorJob } from "../cursor_jobs";
import { driveFloor, floorWork, setFloorWorkspace, startFloorStep } from "./driver";
import { pauseFloor, resumeFloor, type Actor } from "./floors";
import { getProgress } from "./progress";
import { latestStageRun, reviewProblem } from "./review_verdict";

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
  const team = listFloorBots(floor.id).map((b) => ({
    id: b.id,
    role: b.factoryRole || "",
    name: b.name,
  }));
  return {
    floor,
    team,
    progress: {
      percentVerified: progress.percentVerified,
      eta: progress.eta,
      drops: progress.drops,
    },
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

export function factoryFloorCreatePayload(input: {
  projectId: string;
  title: string;
  brief: string;
  actor?: Actor;
}) {
  const floor = createFactoryFloor({
    projectId: String(input.projectId || ""),
    title: String(input.title || ""),
    brief: String(input.brief || ""),
    actor: input.actor ?? MCP_ACTOR,
  });
  return {
    floor,
    work: floorWork(floor),
    manager: listFloorBots(floor.id).find((b) => b.factoryRole === "floor_manager") ?? null,
  };
}

/** What the Floor page shows: state, work, what is waiting on a human, and spend. */
export async function factoryFloorViewPayload(floorId: string) {
  const floor = getFloor(String(floorId || ""));
  if (!floor) throw new HttpError(404, "floor not found");
  const { floorView } = await import("./routes");
  return floorView(floor);
}

export async function factoryFloorStartPayload(floorId: string) {
  return startFactoryFloor({ floorId: String(floorId || ""), actor: MCP_ACTOR });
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
  return !readEntries(floor.id).some((e) => {
    if (e.kind !== "signoff") return false;
    const role = String((e.data as { role?: string } | undefined)?.role || "");
    return role === gate && e.actor?.type === "human";
  });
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
  return advanceFactoryFloor({
    floorId: String(floorId || ""),
    actor: opts?.actor ?? MCP_ACTOR,
    ...(opts?.toStage ? { toStage: opts.toStage as never } : {}),
  });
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
