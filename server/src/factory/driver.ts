/**
 * Moves a Floor forward. Each stage is one Cursor job in the Floor's workspace
 * project. When the job finishes, the Floor advances and the next job starts,
 * until something needs a human: a Dan gate, a diamond sign-off, the usage
 * pause line, Pause, or a failed step.
 *
 * Only a chain Dan started runs on by itself; a step started over MCP stops
 * when it finishes. A job over the Floor's token cap also stops until Dan says
 * to continue. The driver never records a gate or sign-off itself, and stage
 * jobs keep git writes off.
 */
import { getCursorJob, isActiveCursorJobStatus } from "../cursor_jobs";
import { HttpError } from "../auth";
import { loadProjects } from "../config";
import { appendTrace } from "../trace";
import {
  _replaceFloorRecord,
  assertNotBotWorkspace,
  getFloor,
  isHomeBaseTarget,
  listFloors,
  type Actor,
  type Floor,
} from "./floors";
import { appendEntry, readEntries } from "./ledger";
import { advanceFactoryFloor, danGateForStage, startFactoryFloor } from "./lifecycle";
import { STAGE_ORDER } from "./progress";
import { latestStageRun, reviewProblem } from "./review_verdict";
import { isExternalOperator, latestStageEvidence } from "./operator";
import { exceededTokenCap } from "./settings";
import { evaluateStageGate } from "./signoffs";

export type DriveTrigger =
  /** Dan pressed Start or Retry. */
  | "start"
  /** Dan approved a gate, recorded a sign-off or allowed usage. */
  | "approve"
  /** Dan pressed Resume. Only continues a Floor that had already started. */
  | "resume"
  /** A stage job finished. */
  | "job";

export type FloorWorkState =
  /** No workspace project to build in. */
  | "no_workspace"
  /** Nothing has run for this stage. */
  | "ready"
  | "running"
  | "failed"
  /** The step is finished; a gate or sign-off is waiting on a human. */
  | "waiting_you"
  /** The last stage is finished. */
  | "done";

export type FloorWork = {
  state: FloorWorkState;
  stage: string;
  jobId?: string;
  /** Workspace project the step job runs in, so the Floor page can open that job's chat. */
  projectId?: string;
  /** Cursor chat the step job writes to. Absent when the job record is gone. */
  chatId?: string;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  /** Why a finished step did not carry on by itself. */
  note?: string;
};

const DRIVER_ACTOR: Actor = { type: "system", id: "factory" };

/** Why the last start of a stage was refused (no API key, project busy, …). */
const startErrors = new Map<string, { stage: string; error: string }>();
/** One drive per Floor at a time, so two clicks cannot start two jobs. */
const driveTail = new Map<string, Promise<unknown>>();

function hasEverStarted(floorId: string): boolean {
  return readEntries(floorId).some((e) => {
    const data = e.data as { action?: string; jobId?: string } | undefined;
    return data?.action === "start" && Boolean(data.jobId);
  });
}

function hasWorkspace(floor: Floor): boolean {
  const id = String(floor.workspaceProjectId || "").trim();
  return Boolean(id && loadProjects().get(id));
}

/** A human still has to approve or sign before this stage can be left. */
function waitingOnHuman(floor: Floor): boolean {
  const gate = danGateForStage(floor.stage);
  if (gate) {
    const signed = readEntries(floor.id).some((e) => {
      const data = e.data as { role?: string; danGate?: boolean } | undefined;
      return e.kind === "signoff" && data?.danGate === true && data.role === gate;
    });
    if (!signed) return true;
  }
  return !evaluateStageGate(floor).allowed;
}

/** Set when the job used more than the Floor's "max tokens per job". */
function overTokenCap(floor: Floor, jobId: string): string {
  const used = getCursorJob(jobId)?.usage?.totalTokens;
  const cap = exceededTokenCap(floor.settings, used);
  if (cap === null) return "";
  return `It used ${used!.toLocaleString("en-US")} tokens, over your cap of ${cap.toLocaleString("en-US")} per job.`;
}

const isLastStage = (floor: Floor) => STAGE_ORDER.indexOf(floor.stage) >= STAGE_ORDER.length - 1;

/** Where this Floor's current step stands. Read-only. */
export function floorWork(floor: Floor): FloorWork {
  const stage = floor.stage;
  if (!hasWorkspace(floor)) return { state: "no_workspace", stage };
  const projectId = String(floor.workspaceProjectId || "").trim();
  if (isExternalOperator(floor)) {
    const evidence = latestStageEvidence(floor);
    const started = readEntries(floor.id).some((e) => {
      const data = e.data as { action?: string; executionMode?: string } | undefined;
      return e.stage === stage && data?.action === "start" && data.executionMode === "external";
    });
    const base = { stage, ...(projectId ? { projectId } : {}) };
    if (!evidence) {
      return started
        ? { ...base, state: "running" as const, note: "External operator is working this stage." }
        : { ...base, state: "ready" as const };
    }
    if (waitingOnHuman(floor)) return { ...base, state: "waiting_you" as const };
    if (isLastStage(floor)) return { ...base, state: "done" as const };
    return { ...base, state: "ready" as const, note: `Evidence submitted for ${evidence.commitSha}` };
  }
  const run = latestStageRun(floor);
  const refused = startErrors.get(floor.id);
  const refusedError = refused && refused.stage === stage ? refused.error : "";
  if (!run) {
    const ready = { stage, ...(projectId ? { projectId } : {}) };
    return refusedError
      ? { ...ready, state: "failed" as const, error: refusedError }
      : { ...ready, state: "ready" as const };
  }
  const job = getCursorJob(run.jobId);
  const base = {
    stage,
    jobId: run.jobId,
    ...(job?.projectId || projectId ? { projectId: job?.projectId || projectId } : {}),
    ...(job?.chatId ? { chatId: job.chatId } : {}),
    ...(job?.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job?.finishedAt ? { finishedAt: job.finishedAt } : {}),
  };
  if (job && isActiveCursorJobStatus(job.status)) return { ...base, state: "running" };
  if (refusedError) return { ...base, state: "failed", error: refusedError };
  if (!job) {
    return {
      ...base,
      state: "failed",
      error: `start-job record ${run.jobId} not found`,
    };
  }
  if (job.status !== "done") {
    const why =
      job.error ||
      (job.status === "needs_you"
        ? "The code-quality check needs a look."
        : `The job ended as ${job.status}.`);
    return { ...base, state: "failed", error: why.slice(0, 300) };
  }
  const problem = reviewProblem(floor);
  if (problem) return { ...base, state: "failed", error: problem };
  if (waitingOnHuman(floor)) return { ...base, state: "waiting_you" };
  if (isLastStage(floor)) return { ...base, state: "done" };
  const note = overTokenCap(floor, run.jobId);
  return { ...base, state: "ready", ...(note ? { note } : {}) };
}

async function startStage(floor: Floor, actor: Actor): Promise<void> {
  startErrors.delete(floor.id);
  try {
    await startFactoryFloor({ floorId: floor.id, actor });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    startErrors.set(floor.id, { stage: floor.stage, error: message.slice(0, 300) });
    appendTrace("warn", `factory floor ${floor.id} ${floor.stage} did not start: ${message}`, "factory");
  }
}

async function drive(floorId: string, trigger: DriveTrigger, actor: Actor): Promise<void> {
  let floor = getFloor(floorId);
  if (!floor || floor.status !== "active" || floor.paused || !hasWorkspace(floor)) return;
  if (isExternalOperator(floor)) return;
  if (trigger === "resume" && !hasEverStarted(floor.id)) return;

  const work = floorWork(floor);
  if (work.state === "running") return;
  // A failed step only runs again when Dan asks.
  if (work.state === "failed" && trigger !== "start") return;

  const run = latestStageRun(floor);
  // A review without a clear pass is not finished: Retry runs it again.
  const finished = run ? getCursorJob(run.jobId)?.status === "done" && !reviewProblem(floor) : false;
  if (!finished) {
    await startStage(floor, actor);
    return;
  }
  if (waitingOnHuman(floor) || isLastStage(floor)) return;
  // Carrying on without a click is only for Dan's own chain, within the cap.
  if (trigger === "job" && !run!.byDan) return;
  if (trigger !== "start" && overTokenCap(floor, run!.jobId)) return;

  const moved = advanceFactoryFloor({ floorId: floor.id, actor: DRIVER_ACTOR });
  if (moved.status !== "advanced") return;
  floor = moved.floor;
  // The chain stays Dan's: the next job is his, like the one that just finished.
  await startStage(floor, trigger === "job" ? run!.actor : actor);
}

/** Choose the project a Floor builds in. Refused while a step is running. */
export function setFloorWorkspace(idOrSlug: string, projectId: string, actor: Actor): Floor {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  const id = String(projectId || "").trim();
  const project = id ? loadProjects().get(id) : undefined;
  if (!project) throw new HttpError(404, "project not found");
  if (isHomeBaseTarget({ projectId: id, path: project.path, name: project.name })) {
    throw new HttpError(400, "a Floor may not target Home Base itself");
  }
  assertNotBotWorkspace(id);
  if (listFloors().some((f) => f.id !== floor.id && f.workspaceProjectId === id)) {
    throw new HttpError(409, "another Floor already builds in that project");
  }
  if (floorWork(floor).state === "running") {
    throw new HttpError(409, "a step is running; wait for it to finish");
  }
  startErrors.delete(floor.id);
  const entry = appendEntry({
    floorId: floor.id,
    kind: "note",
    actor,
    evidence: [],
    evidenceNote: `Builds in project ${id}`,
    stage: floor.stage,
    data: { action: "workspace", projectId: id },
    source: actor.type === "bot" ? "bot" : "human",
  });
  return _replaceFloorRecord({
    ...floor,
    workspaceProjectId: id,
    ledgerHead: { seq: entry.seq, hash: entry.hash },
    updatedAt: Date.now(),
  });
}

function queued<T>(floorId: string, fn: () => Promise<T>): Promise<T> {
  const prev = driveTail.get(floorId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  driveTail.set(floorId, next.catch(() => undefined));
  return next;
}

/** Do the next thing this Floor can do without a human. Safe to call any time. */
export function driveFloor(
  floorId: string,
  trigger: DriveTrigger,
  actor: Actor = DRIVER_ACTOR,
): Promise<void> {
  return queued(floorId, () => drive(floorId, trigger, actor)).catch((err) => {
    appendTrace(
      "warn",
      `factory drive ${floorId}: ${err instanceof Error ? err.message : String(err)}`,
      "factory",
    );
  });
}

/**
 * The Start / Retry / Continue button. A finished step moves on; otherwise the
 * current stage starts and any refusal reaches the caller.
 */
export async function startFloorStep(floorId: string, actor: Actor) {
  const floor = getFloor(floorId);
  if (floor && isExternalOperator(floor)) {
    return queued(floorId, async () => {
      const result = await startFactoryFloor({ floorId, actor });
      startErrors.delete(floorId);
      return result;
    });
  }
  const run = floor && floor.status === "active" && !floor.paused ? latestStageRun(floor) : null;
  if (floor && run && getCursorJob(run.jobId)?.status === "done" && !reviewProblem(floor)) {
    await driveFloor(floor.id, "start", actor);
    const now = getFloor(floor.id)!;
    return { status: "continued" as const, floor: now, work: floorWork(now) };
  }
  return queued(floorId, async () => {
    const result = await startFactoryFloor({ floorId, actor });
    startErrors.delete(floorId);
    return result;
  });
}

/** Called by the job runner when any job finishes. Ignores jobs that are not a Floor step. */
export async function onFactoryJobFinished(jobId: string, projectId: string): Promise<void> {
  for (const floor of listFloors()) {
    if (floor.workspaceProjectId !== projectId) continue;
    if (latestStageRun(floor)?.jobId !== jobId) continue;
    await driveFloor(floor.id, "job");
  }
}

export function _resetFactoryDriverForTests(): void {
  startErrors.clear();
  driveTail.clear();
}
