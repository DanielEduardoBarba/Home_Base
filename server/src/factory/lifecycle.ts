/**
 * Factory Floor create / start / advance — shared by the Floor UI routes and MCP.
 * Dan gates (brief, spec, plan) stay human-only; MCP has no approve path and no skip flag.
 */
import { HttpError } from "../auth";
import { loadProjects } from "../config";
import { startCursorJob, getCursorJob, type CursorJob } from "../cursor_jobs";
import { usageOverview } from "../usage_stats";
import {
  createFloor,
  getFloor,
  listFloors,
  _replaceFloorRecord,
  type Actor,
  type Floor,
  type FloorStage,
} from "./floors";
import { appendEntry, readEntries } from "./ledger";
import { STAGE_ORDER } from "./progress";

/** Jobs must never pin this branch when writes are off. */
export const DEFAULT_BRANCH = "development_grok";

/** Pause Floor start at or above this included-usage percent. */
export const USAGE_PAUSE_LINE = 40;

export type DanGate = "brief" | "spec" | "plan" | "usage";

export const MCP_ACTOR: Actor = { type: "system", id: "mcp", label: "mcp" };

const STAGE_FOR_GATE: Record<Exclude<DanGate, "usage">, FloorStage> = {
  brief: "feasibility",
  spec: "spec1",
  plan: "plan",
};

const GATE_FOR_STAGE: Partial<Record<FloorStage, Exclude<DanGate, "usage">>> = {
  feasibility: "brief",
  spec1: "spec",
  plan: "plan",
};

export type WaitingOnDan = {
  status: "waiting_on_dan";
  gate: DanGate | "usage";
  floorId: string;
  stage: FloorStage;
  reason?: string;
};

export type CreateFloorParams = {
  projectId: string;
  title: string;
  brief: string;
  actor: Actor;
  isDevcon1?: boolean;
};

export type StartFloorParams = {
  floorId: string;
  actor: Actor;
};

export type AdvanceFloorParams = {
  floorId: string;
  actor: Actor;
  /** Optional explicit next stage. Must be the immediate next; no skip/back. */
  toStage?: FloorStage;
};

function requireProject(projectId: string) {
  const id = String(projectId || "").trim();
  if (!id) throw new HttpError(400, "projectId required");
  const project = loadProjects().get(id);
  if (!project) throw new HttpError(404, "project not found");
  return project;
}

function activeFloorForProject(projectId: string): Floor | undefined {
  return listFloors().find(
    (f) => f.status === "active" && f.workspaceProjectId === projectId,
  );
}

function featureBranchFor(floor: Floor): string {
  const slug = String(floor.slug || "floor")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const branch = `feature/${slug || "floor"}`;
  if (
    !branch ||
    branch === DEFAULT_BRANCH ||
    branch === "development" ||
    branch === "main" ||
    branch === "master"
  ) {
    throw new HttpError(400, "feature branch could not be pinned");
  }
  return branch;
}

function hasDanSignoff(floorId: string, gate: DanGate): boolean {
  for (const e of readEntries(floorId)) {
    if (e.kind !== "signoff") continue;
    const role = String((e.data as { role?: string } | undefined)?.role || "");
    if (role === gate && e.actor?.type === "human") return true;
  }
  return false;
}

/** Per-Floor usage pause override — human UI sign-off only. */
export function hasUsageOverride(floorId: string): boolean {
  return hasDanSignoff(floorId, "usage");
}

function appendMcpNote(
  floor: Floor,
  actor: Actor,
  note: string,
  data?: Record<string, unknown>,
): Floor {
  const entry = appendEntry({
    floorId: floor.id,
    kind: "note",
    actor,
    evidence: [],
    evidenceNote: note,
    stage: floor.stage,
    data: { ...(data || {}), via: "lifecycle" },
    source: actor.type === "bot" ? "bot" : "human",
  });
  return _replaceFloorRecord({
    ...floor,
    ledgerHead: { seq: entry.seq, hash: entry.hash },
    updatedAt: Date.now(),
  });
}

/**
 * MCP refusal ledger row only — does not touch Floor state (ledgerHead / updatedAt).
 */
function appendMcpRefusalRow(
  floor: Floor,
  actor: Actor,
  note: string,
  data?: Record<string, unknown>,
): void {
  appendEntry({
    floorId: floor.id,
    kind: "note",
    actor,
    evidence: [],
    evidenceNote: note,
    stage: floor.stage,
    data: { ...(data || {}), refused: true, via: "lifecycle" },
    source: actor.type === "bot" ? "bot" : "human",
  });
}

/** Included-usage percent for the pause line, or UNKNOWN. */
export async function readUsagePausePercent(opts?: {
  force?: boolean;
}): Promise<
  | { status: "ok"; percent: number }
  | { status: "UNKNOWN"; reason: string }
> {
  try {
    const overview = await usageOverview({ force: opts?.force === true });
    if (!overview || typeof overview !== "object") {
      return { status: "UNKNOWN", reason: "usage overview returned nothing" };
    }
    const spending = overview.spending;
    if (!spending || spending.ok !== true) {
      return {
        status: "UNKNOWN",
        reason: String(spending?.error || "usage unavailable"),
      };
    }
    const a = spending.cursorModels?.percent;
    const b = spending.otherModels?.percent;
    if (a == null && b == null) {
      return { status: "UNKNOWN", reason: "usage percent unavailable" };
    }
    return { status: "ok", percent: Math.max(a ?? 0, b ?? 0) };
  } catch (e) {
    return {
      status: "UNKNOWN",
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Create a Floor targeting a registered project (UI + MCP).
 * Refuses unknown projectId and a second active Floor on the same project.
 */
export function createFactoryFloor(input: CreateFloorParams): Floor {
  const project = requireProject(input.projectId);
  if (activeFloorForProject(project.id)) {
    throw new HttpError(409, "floor already exists for project");
  }
  const title = String(input.title || "").trim();
  const brief = String(input.brief || "").trim();
  if (!title || !brief) throw new HttpError(400, "title and brief are required");
  return createFloor({
    name: title,
    idea: brief,
    createdBy: input.actor,
    workspaceProjectId: project.id,
    workspacePath: project.path,
    workspaceName: project.name,
    ...(typeof input.isDevcon1 === "boolean" ? { isDevcon1: input.isDevcon1 } : {}),
  });
}

/**
 * Start Floor work: pause when usage is UNKNOWN or >= pause line (unless Dan
 * set a per-Floor UI usage override); otherwise launch a Cursor job with git
 * writes off and the feature branch pinned.
 */
export async function startFactoryFloor(
  input: StartFloorParams,
): Promise<
  | { status: "started"; floor: Floor; job: CursorJob; branch: string }
  | WaitingOnDan
> {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  const projectId = String(floor.workspaceProjectId || "").trim();
  if (!projectId) throw new HttpError(400, "floor has no workspace project");
  requireProject(projectId);

  const usage = await readUsagePausePercent({ force: true });
  const overPause =
    usage.status === "UNKNOWN" || usage.percent >= USAGE_PAUSE_LINE;
  if (overPause && !hasUsageOverride(floor.id)) {
    const gate = "usage" as const;
    // Refused start: ledger gets an mcp refusal row only — Floor unchanged.
    appendMcpRefusalRow(floor, input.actor, "Start refused: waiting on Dan (usage)", {
      action: "start",
      gate,
      usage,
    });
    return {
      status: "waiting_on_dan",
      gate,
      floorId: floor.id,
      stage: floor.stage,
      reason:
        usage.status === "UNKNOWN"
          ? usage.reason
          : `usage ${usage.percent}% at or above pause line ${USAGE_PAUSE_LINE}%`,
    };
  }

  const branch = featureBranchFor(floor);
  const job = await startCursorJob({
    projectId,
    prompt: `Factory Floor "${floor.name}": ${floor.idea}`.slice(0, 4000),
    title: `Floor · ${floor.name}`.slice(0, 80),
    branch,
    // git writes stay off — never allowGitWrites, never DEFAULT_BRANCH
    source: "mcp",
    cwd: loadProjects().get(projectId)?.path,
  });

  if (job.allowGitWrites === true) {
    throw new HttpError(500, "Floor start must not enable git writes");
  }
  if (!job.branch || job.branch === DEFAULT_BRANCH) {
    throw new HttpError(500, "Floor start must pin a feature branch");
  }

  const updated = appendMcpNote(floor, input.actor, `Floor started on ${branch}`, {
    action: "start",
    jobId: job.id,
    branch,
  });
  return { status: "started", floor: updated, job, branch };
}

/**
 * Advance one stage. Refuses skip/back. At brief/spec/plan without a human
 * sign-off, returns waiting_on_dan and leaves the stage unchanged.
 */
export function advanceFactoryFloor(
  input: AdvanceFloorParams,
):
  | { status: "advanced"; floor: Floor; from: FloorStage; to: FloorStage }
  | WaitingOnDan
  | { status: "refused"; reason: string; floor: Floor } {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");

  const idx = STAGE_ORDER.indexOf(floor.stage);
  if (idx < 0 || idx >= STAGE_ORDER.length - 1) {
    const updated = appendMcpNote(floor, input.actor, "Advance refused: no next stage", {
      action: "advance",
      refused: "terminal",
    });
    return { status: "refused", reason: "no next stage", floor: updated };
  }
  const next = STAGE_ORDER[idx + 1]!;
  const wanted = input.toStage ? (String(input.toStage).trim() as FloorStage) : next;

  if (input.toStage) {
    const wantIdx = STAGE_ORDER.indexOf(wanted);
    if (wantIdx < 0) {
      const updated = appendMcpNote(floor, input.actor, "Advance refused: unknown stage", {
        action: "advance",
        refused: "unknown_stage",
        toStage: wanted,
      });
      return { status: "refused", reason: "unknown stage", floor: updated };
    }
    if (wantIdx < idx) {
      const updated = appendMcpNote(floor, input.actor, "Advance refused: backward stage", {
        action: "advance",
        refused: "backward",
        toStage: wanted,
      });
      return { status: "refused", reason: "backward stage move refused", floor: updated };
    }
    if (wantIdx > idx + 1) {
      const updated = appendMcpNote(floor, input.actor, "Advance refused: skipped stage", {
        action: "advance",
        refused: "skip",
        toStage: wanted,
      });
      return { status: "refused", reason: "skipped stage move refused", floor: updated };
    }
  }

  const gate = GATE_FOR_STAGE[floor.stage];
  if (gate && !hasDanSignoff(floor.id, gate)) {
    const updated = appendMcpNote(
      floor,
      input.actor,
      `Advance waiting on Dan gate: ${gate}`,
      { action: "advance", gate },
    );
    return {
      status: "waiting_on_dan",
      gate,
      floorId: updated.id,
      stage: updated.stage,
      reason: `Dan approval required for ${gate}`,
    };
  }

  // Leaving a gated stage after human sign-off — still never auto-approve.
  const from = floor.stage;
  const to = wanted;
  const entry = appendEntry({
    floorId: floor.id,
    kind: "note",
    actor: input.actor,
    evidence: [],
    evidenceNote: `Advanced ${from} → ${to}`,
    stage: to,
    data: { action: "advance", from, to, via: "lifecycle" },
    source: input.actor.type === "bot" ? "bot" : "human",
  });
  const updated = _replaceFloorRecord({
    ...floor,
    stage: to,
    ledgerHead: { seq: entry.seq, hash: entry.hash },
    updatedAt: Date.now(),
  });
  return { status: "advanced", floor: updated, from, to };
}

/** Human-only Dan gate / usage override approval (UI). No MCP tool exposes this. */
export function approveDanGate(input: {
  floorId: string;
  gate: DanGate;
  actor: Actor;
}): { ok: true; gate: DanGate; floorId: string } {
  if (input.actor?.type !== "human") {
    throw new HttpError(403, "verified human session required");
  }
  if (input.actor.id === "mcp") {
    throw new HttpError(403, "mcp cannot approve Dan gates");
  }
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const gate = input.gate;
  if (gate !== "brief" && gate !== "spec" && gate !== "plan" && gate !== "usage") {
    throw new HttpError(400, "gate must be brief, spec, plan, or usage");
  }
  if (gate !== "usage" && STAGE_FOR_GATE[gate] !== floor.stage) {
    throw new HttpError(409, `floor is not on the ${gate} gate stage`);
  }
  if (hasDanSignoff(floor.id, gate)) {
    throw new HttpError(409, `${gate} already approved`);
  }
  const entry = appendEntry({
    floorId: floor.id,
    kind: "signoff",
    actor: { type: "human", id: input.actor.id },
    evidence: [
      { type: "report", kind: "ops_report", ref: `dan-gate/${gate}` },
    ],
    evidenceNote:
      gate === "usage"
        ? "Dan usage pause override approved"
        : `Dan gate approved: ${gate}`,
    stage: floor.stage,
    data: {
      role: gate,
      danGate: true,
      ...(gate === "usage" ? { usageOverride: true } : {}),
    },
    source: "human",
  });
  _replaceFloorRecord({
    ...floor,
    ledgerHead: { seq: entry.seq, hash: entry.hash },
    updatedAt: Date.now(),
  });
  return { ok: true, gate, floorId: floor.id };
}

export function danGateForStage(stage: FloorStage): Exclude<DanGate, "usage"> | undefined {
  return GATE_FOR_STAGE[stage];
}

/** Test helper — re-read a job started by Floor start. */
export function floorStartJob(jobId: string): CursorJob | null {
  return getCursorJob(jobId);
}
