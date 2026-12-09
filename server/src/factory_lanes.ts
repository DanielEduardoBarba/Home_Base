/**
 * Change lanes after a lock: add, change, or remove one part.
 * Mini Diamond is human-only. A pass records an integration merge and does not run git.
 * Older spec revisions stay in the ledger, including after a removal.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./auth";
import type { Actor } from "./factory/floors";
import { currentDesignSpecVersion } from "./factory_proving";
import {
  assertCapsStayZero,
  assertFeatureOn,
  assertHumanActor,
  cleanEvidenceList,
  cleanPlain,
  cleanToken,
  evidenceCounts,
  phase5Root,
  recordPhase5Note,
  requireActiveFloor,
  writePrivateJson,
  type EvidenceItem,
} from "./factory_phase5";

export const RECORDED_INTEGRATION_BRANCH = "integration";

export type ChangeKind = "add" | "change" | "remove";

export type ImpactCheck = {
  criteria: string[];
  screens: string[];
  data: string[];
  features: string[];
};

export type MiniSpec = {
  summary: string;
  questions: string[];
};

export type DropLog = {
  at: number;
  actorId: string;
  reason: string;
};

export type LaneIntegration = {
  recorded: true;
  performed: false;
  integrationBranch: typeof RECORDED_INTEGRATION_BRANCH;
  laneBranch: string;
  at: number;
};

export type PartialJourney = {
  id: string;
  name: string;
  evidenced: boolean;
  status: "passed" | "rerun";
};

export type PartialProving = {
  pass: boolean;
  gaps: string[];
  changedJourneys: PartialJourney[];
  regression: { required: true; pass: boolean; openBugs: string[]; gaps: string[] };
  managerNotice: { to: "floor_manager"; gaps: string[]; journeyIds: string[] } | null;
};

export type ChangeLane = {
  id: string;
  floorId: string;
  order: number;
  kind: ChangeKind;
  title: string;
  impact: ImpactCheck;
  miniSpec: MiniSpec;
  files: string[];
  status: "draft" | "open" | "queued" | "dropped" | "passed";
  diamond: "pending" | "approved" | "rejected";
  branchName?: string;
  queuedBehind?: string;
  dropLog?: DropLog;
  partial?: PartialProving;
  specVersion?: number;
  integration?: LaneIntegration;
  createdAt: number;
  updatedAt: number;
};

export type SpecRevision = {
  version: number;
  at: number;
  laneId: string | null;
  kind: "baseline" | ChangeKind;
  summary: string;
};

export type TraceLink = {
  specVersion: number;
  laneId: string;
  kind: "criterion" | "screen" | "data" | "feature";
  id: string;
};

export type SpecLedger = {
  revisions: SpecRevision[];
  trace: TraceLink[];
};

type LaneFile = {
  version: 1;
  nextOrder: number;
  lanes: ChangeLane[];
  spec: SpecLedger;
};

function lanePath(floorId: string): string {
  if (!/^fl_[a-f0-9]+$/.test(floorId)) throw new HttpError(400, "invalid floor id");
  return join(phase5Root(), `${floorId}.lanes.json`);
}

function emptyFile(): LaneFile {
  return { version: 1, nextOrder: 1, lanes: [], spec: { revisions: [], trace: [] } };
}

function readFile(floorId: string): LaneFile {
  const path = lanePath(floorId);
  if (!existsSync(path)) return emptyFile();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as LaneFile;
    if (!raw || !Array.isArray(raw.lanes)) return emptyFile();
    return {
      version: 1,
      nextOrder: Number(raw.nextOrder) || raw.lanes.length + 1,
      lanes: raw.lanes,
      spec: {
        revisions: Array.isArray(raw.spec?.revisions) ? raw.spec.revisions : [],
        trace: Array.isArray(raw.spec?.trace) ? raw.spec.trace : [],
      },
    };
  } catch {
    return emptyFile();
  }
}

function writeFile(floorId: string, file: LaneFile): void {
  writePrivateJson(lanePath(floorId), file);
}

function cleanKind(raw: unknown): ChangeKind {
  const kind = String(raw ?? "");
  if (kind !== "add" && kind !== "change" && kind !== "remove") {
    throw new HttpError(400, "change kind must be add, change, or remove");
  }
  return kind;
}

function cleanQuestions(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "questions must be a list");
  const out: string[] = [];
  for (const item of raw.slice(0, 30)) {
    const text = String(item ?? "").trim();
    if (!text) continue;
    out.push(cleanPlain(text, "question", 400));
  }
  return out;
}

function cleanImpact(raw: unknown): ImpactCheck {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "impact check is required");
  }
  const obj = raw as Record<string, unknown>;
  const lists = ["criteria", "screens", "data", "features"] as const;
  for (const key of lists) {
    if (!Array.isArray(obj[key])) throw new HttpError(400, `impact ${key} must be a list`);
  }
  return {
    criteria: (obj.criteria as unknown[]).map((id) => cleanToken(id, "criterion")),
    screens: (obj.screens as unknown[]).map((id) => cleanToken(id, "screen")),
    data: (obj.data as unknown[]).map((id) => cleanToken(id, "data")),
    features: (obj.features as unknown[]).map((id) => cleanToken(id, "feature")),
  };
}

function cleanFiles(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new HttpError(400, "files must be a list");
  return raw.map((item) => {
    let path = String(item ?? "").trim().replace(/\\/g, "/");
    while (path.startsWith("./")) path = path.slice(2);
    if (
      !path ||
      path.startsWith("/") ||
      path.includes("..") ||
      path.includes("\0") ||
      /^[a-zA-Z]:/.test(path) ||
      path.length > 200 ||
      !/^[A-Za-z0-9._/-]+$/.test(path)
    ) {
      throw new HttpError(400, "lane file must be a relative path");
    }
    return path;
  });
}

function shares(a: ChangeLane, b: ChangeLane): boolean {
  const files = new Set(a.files);
  return b.files.some((file) => files.has(file));
}

function blocks(lane: ChangeLane): boolean {
  return lane.status === "open" || lane.status === "queued";
}

function earlierBlocker(lanes: ChangeLane[], lane: ChangeLane): ChangeLane | null {
  const hits = lanes
    .filter(
      (other) =>
        other.id !== lane.id && other.order < lane.order && blocks(other) && shares(other, lane),
    )
    .sort((a, b) => a.order - b.order);
  return hits[0] ?? null;
}

function rebalance(lanes: ChangeLane[]): void {
  const queued = lanes.filter((lane) => lane.status === "queued").sort((a, b) => a.order - b.order);
  for (const lane of queued) {
    const blocker = earlierBlocker(lanes, lane);
    if (!blocker) {
      lane.status = "open";
      delete lane.queuedBehind;
    } else {
      lane.queuedBehind = blocker.id;
    }
  }
}

function requireLane(file: LaneFile, laneId: string): ChangeLane {
  const lane = file.lanes.find((item) => item.id === laneId);
  if (!lane) throw new HttpError(404, "change lane not found");
  return lane;
}

export function listChangeLanes(floorId: string): { lanes: ChangeLane[]; spec: SpecLedger } {
  const floor = requireActiveFloor(floorId);
  const file = readFile(floor.id);
  return structuredClone({ lanes: file.lanes, spec: file.spec });
}

export function readSpecLedger(floorId: string): SpecLedger & { version: number } {
  const floor = requireActiveFloor(floorId);
  const file = readFile(floor.id);
  const version =
    file.spec.revisions.length > 0
      ? file.spec.revisions[file.spec.revisions.length - 1]!.version
      : currentDesignSpecVersion(floor.id);
  return structuredClone({ ...file.spec, version });
}

export function createChangeRequest(input: {
  floorId: string;
  actor: Actor;
  kind: unknown;
  title: unknown;
  summary: unknown;
  questions?: unknown;
  impact: unknown;
  files: unknown;
}): ChangeLane {
  const floor = requireActiveFloor(input.floorId);
  assertFeatureOn(floor, "changeLanesEnabled");
  assertCapsStayZero(floor.settings);
  if (!input.actor || (input.actor.type !== "human" && input.actor.type !== "bot") || !input.actor.id) {
    throw new HttpError(400, "actor is required");
  }
  const now = Date.now();
  const file = readFile(floor.id);
  const lane: ChangeLane = {
    id: `ln_${randomBytes(8).toString("hex")}`,
    floorId: floor.id,
    order: file.nextOrder,
    kind: cleanKind(input.kind),
    title: cleanPlain(input.title, "title", 120),
    impact: cleanImpact(input.impact),
    miniSpec: {
      summary: cleanPlain(input.summary, "mini spec", 2000),
      questions: cleanQuestions(input.questions),
    },
    files: cleanFiles(input.files),
    status: "draft",
    diamond: "pending",
    createdAt: now,
    updatedAt: now,
  };
  file.nextOrder += 1;
  file.lanes.push(lane);
  writeFile(floor.id, file);
  return structuredClone(lane);
}

export function decideMiniDiamond(input: {
  floorId: string;
  laneId: string;
  actor: Actor;
  decision: "approve" | "reject";
  reason?: unknown;
}): ChangeLane {
  assertHumanActor(input.actor, "mini diamond");
  const floor = requireActiveFloor(input.floorId);
  assertFeatureOn(floor, "changeLanesEnabled");
  const file = readFile(floor.id);
  const lane = requireLane(file, input.laneId);
  if (lane.diamond !== "pending" || lane.status !== "draft") {
    throw new HttpError(409, "mini diamond is already decided");
  }
  const now = Date.now();
  if (input.decision === "reject") {
    const reason = cleanPlain(input.reason, "reason", 400);
    lane.diamond = "rejected";
    lane.status = "dropped";
    lane.dropLog = { at: now, actorId: String(input.actor.id), reason };
    lane.updatedAt = now;
    writeFile(floor.id, file);
    recordPhase5Note({
      floorId: floor.id,
      actor: input.actor,
      text: `change lane dropped: ${reason}`,
      data: { laneId: lane.id, decision: "dropped", reason },
    });
    return structuredClone(lane);
  }
  if (input.decision !== "approve") {
    throw new HttpError(400, "decision must be approve or reject");
  }
  lane.diamond = "approved";
  lane.branchName = `lane/${floor.id}/${lane.id}`;
  lane.status = "open";
  const blocker = earlierBlocker(file.lanes, lane);
  if (blocker) {
    lane.status = "queued";
    lane.queuedBehind = blocker.id;
  }
  lane.updatedAt = now;
  writeFile(floor.id, file);
  return structuredClone(lane);
}

function appendSpecRevision(file: LaneFile, floorId: string, lane: ChangeLane, at: number): number {
  if (file.spec.revisions.length === 0) {
    file.spec.revisions.push({
      version: currentDesignSpecVersion(floorId),
      at,
      laneId: null,
      kind: "baseline",
      summary: "baseline",
    });
  }
  const previous = file.spec.revisions[file.spec.revisions.length - 1]!.version;
  const next = previous + 1;
  file.spec.revisions.push({
    version: next,
    at,
    laneId: lane.id,
    kind: lane.kind,
    summary: lane.miniSpec.summary,
  });
  const links: Array<[TraceLink["kind"], string[]]> = [
    ["criterion", lane.impact.criteria],
    ["screen", lane.impact.screens],
    ["data", lane.impact.data],
    ["feature", lane.impact.features],
  ];
  for (const [kind, ids] of links) {
    for (const id of ids) {
      file.spec.trace.push({ specVersion: next, laneId: lane.id, kind, id });
    }
  }
  return next;
}

export function runPartialProving(input: {
  floorId: string;
  laneId: string;
  actor: Actor;
  changedJourneys: unknown;
  regression?: unknown;
}): ChangeLane {
  const floor = requireActiveFloor(input.floorId);
  assertFeatureOn(floor, "changeLanesEnabled");
  assertCapsStayZero(floor.settings);
  if (!input.actor?.id || (input.actor.type !== "human" && input.actor.type !== "bot")) {
    throw new HttpError(400, "actor is required");
  }
  const file = readFile(floor.id);
  const lane = requireLane(file, input.laneId);
  if (lane.status === "queued") {
    throw new HttpError(409, "lane is queued behind an earlier lane");
  }
  if (lane.status !== "open") {
    throw new HttpError(409, "lane is not open");
  }
  if (!Array.isArray(input.changedJourneys) || input.changedJourneys.length === 0) {
    throw new HttpError(400, "changed journeys are required");
  }
  const changed = input.changedJourneys.map((row) => ({
    id: cleanToken((row as { id?: unknown })?.id, "journey id"),
    name: cleanPlain((row as { name?: unknown })?.name, "journey name", 120),
    evidence: cleanEvidenceList((row as { evidence?: unknown })?.evidence),
  }));
  const gaps: string[] = [];
  for (const journey of changed) {
    if (!journey.evidence.some((item) => evidenceCounts(item))) {
      gaps.push(`journey ${journey.id} has no evidence`);
    }
  }
  const regressionRaw =
    input.regression && typeof input.regression === "object"
      ? (input.regression as { pass?: unknown; openBugs?: unknown; gaps?: unknown })
      : null;
  const regression = {
    required: true as const,
    pass: regressionRaw?.pass === true,
    openBugs: Array.isArray(regressionRaw?.openBugs)
      ? regressionRaw.openBugs
          .map((id) => String(id ?? "").trim())
          .filter(Boolean)
          .map((id) => cleanToken(id, "bug id"))
      : [],
    gaps: Array.isArray(regressionRaw?.gaps)
      ? regressionRaw.gaps
          .map((gap) => String(gap ?? "").trim())
          .filter(Boolean)
          .map((gap) => cleanPlain(gap, "regression gap", 200))
      : [],
  };
  if (!regressionRaw) gaps.push("full regression was not recorded");
  else if (regression.pass !== true) gaps.push("full regression did not pass");
  for (const bug of regression.openBugs) gaps.push(`open bug ${bug}`);
  for (const gap of regression.gaps) gaps.push(gap);

  const pass = gaps.length === 0;
  const now = Date.now();
  const journeyIds = changed.map((journey) => journey.id);
  lane.partial = {
    pass,
    gaps,
    changedJourneys: changed.map((journey) => ({
      id: journey.id,
      name: journey.name,
      evidenced: journey.evidence.some((item) => evidenceCounts(item)),
      status: pass ? "passed" : "rerun",
    })),
    regression,
    managerNotice: pass ? null : { to: "floor_manager", gaps, journeyIds },
  };
  lane.updatedAt = now;
  if (!pass) {
    writeFile(floor.id, file);
    recordPhase5Note({
      floorId: floor.id,
      actor: input.actor,
      text: `partial proving gaps for the floor manager: ${gaps.join("; ")}`,
      data: { to: "floor_manager", laneId: lane.id, gaps, journeyIds },
    });
    return structuredClone(lane);
  }

  const version = appendSpecRevision(file, floor.id, lane, now);
  lane.status = "passed";
  lane.specVersion = version;
  lane.integration = {
    recorded: true,
    performed: false,
    integrationBranch: RECORDED_INTEGRATION_BRANCH,
    laneBranch: lane.branchName || `lane/${floor.id}/${lane.id}`,
    at: now,
  };
  rebalance(file.lanes);
  writeFile(floor.id, file);
  recordPhase5Note({
    floorId: floor.id,
    actor: input.actor,
    text: "change lane pass recorded against integration; git merge was not run",
    data: {
      laneId: lane.id,
      specVersion: version,
      integrationBranch: RECORDED_INTEGRATION_BRANCH,
      performed: false,
    },
  });
  return structuredClone(lane);
}
