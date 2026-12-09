/**
 * Final proving: the last acceptance run for a Floor.
 * A pass writes a report and leaves Diamond 2 for a human. It does not approve it.
 * Locked screens and the spec version come from the active phase 3 design lock.
 * Open bugs are unresolved Auditor gaps in the claims ledger.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./auth";
import { readClaims, type ClaimRecord } from "./factory/claims";
import type { Actor } from "./factory/floors";
import { activeKit, listDesignLocks, type FrozenKit, type ReferenceShot } from "./factory/phase3_lock";
import {
  assertCapsStayZero,
  assertFeatureOn,
  assertHumanActor,
  cleanEvidenceList,
  cleanPlain,
  cleanRelRef,
  cleanToken,
  evidenceCounts,
  isTestLabeled,
  phase5Root,
  recordPhase5Note,
  requireActiveFloor,
  writePrivateJson,
  _resetPhase5StoreForTests,
  type EvidenceItem,
  type EvidenceKind,
} from "./factory_phase5";

export { isTestLabeled };

export const DEFAULT_SCREEN_PASS_BAR = 1;

export const PROVING_ENVIRONMENT = {
  build: "release",
  backend: "production-like",
} as const;

export type DesignLockPort = {
  lockedScreens(floorId: string): Array<{ screenId: string; mockupRef: string }>;
  specVersion(floorId: string): number;
};

export type AuditorPort = {
  openBugIds(floorId: string): string[];
};

export type VisionJudgePort = {
  score(input: { screenId: string; mockupRef?: string }): {
    similarity: number;
    differences: string[];
  };
};

const SCREEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/;

/**
 * The active design lock is the latest phase 3 row. Its specVersion is the
 * frozen spec, not the append-only row index. Missing or unreadable locks
 * stay at version 1 and contribute no screens.
 */
function activeFrozenKit(floorId: string): FrozenKit | null {
  try {
    const current = activeKit(floorId);
    const listed = listDesignLocks(floorId);
    const fromList = listed.length > 0 ? listed[listed.length - 1]?.record ?? null : null;
    if (!current) return fromList;
    if (fromList?.lockId && current.lockId && fromList.lockId !== current.lockId) return fromList;
    return current;
  } catch {
    return null;
  }
}

function specVersionOf(kit: FrozenKit | null): number {
  const n = Number(kit?.specVersion);
  if (!Number.isInteger(n) || n < 1) return 1;
  return n;
}

/** Proving screen ids cannot contain slashes, so a reference shot is viewport.theme.state. */
function referenceScreenId(shot: ReferenceShot): string | null {
  const viewport = String(shot?.viewport || "").trim();
  const theme = String(shot?.theme || "").trim();
  const state = String(shot?.state || "").trim();
  if (!viewport || !theme || !state) return null;
  const id = `${viewport}.${theme}.${state}`;
  if (!SCREEN_ID.test(id)) return null;
  return id;
}

function lockedScreensOf(kit: FrozenKit | null): Array<{ screenId: string; mockupRef: string }> {
  const shots = kit?.referenceScreenshots;
  if (!Array.isArray(shots)) return [];
  const out: Array<{ screenId: string; mockupRef: string }> = [];
  const seen = new Set<string>();
  for (const shot of shots) {
    if (!shot || typeof shot !== "object") continue;
    const screenId = referenceScreenId(shot);
    const mockupRef = String(shot.ref || "").trim();
    if (!screenId || !mockupRef || seen.has(screenId)) continue;
    seen.add(screenId);
    out.push({ screenId, mockupRef });
  }
  return out;
}

/**
 * Open bugs are unresolved Auditor gaps. The claims ledger is the record:
 * the Auditor writes match, gap, and unverified rows there and keeps no
 * separate bug list. The latest gap for a step and item (or ask, when the
 * claim has no item) stays open until a later match. Escalated gaps stay open.
 */
function gapKey(row: Pick<ClaimRecord, "step" | "itemId" | "ask">): string {
  const itemId = String(row.itemId || "").trim();
  return `${String(row.step || "")}\n${itemId || String(row.ask || "")}`;
}

function bugIdOf(row: Pick<ClaimRecord, "id" | "itemId">): string | null {
  const itemId = String(row.itemId || "").trim();
  if (itemId && SCREEN_ID.test(itemId)) return itemId;
  const id = String(row.id || "").trim();
  if (id && SCREEN_ID.test(id)) return id;
  return null;
}

function openBugIdsFromClaims(floorId: string): string[] {
  let rows: ClaimRecord[];
  try {
    rows = readClaims(floorId);
  } catch {
    return [];
  }
  const latest = new Map<string, ClaimRecord>();
  for (const row of rows) {
    if (!row || (row.verdict !== "gap" && row.verdict !== "match")) continue;
    latest.set(gapKey(row), row);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of latest.values()) {
    if (row.verdict !== "gap") continue;
    const id = bugIdOf(row);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

const phase3DesignLock: DesignLockPort = {
  lockedScreens(floorId) {
    return lockedScreensOf(activeFrozenKit(floorId));
  },
  specVersion(floorId) {
    return specVersionOf(activeFrozenKit(floorId));
  },
};

const phase2Auditor: AuditorPort = {
  openBugIds(floorId) {
    return openBugIdsFromClaims(floorId);
  },
};

let designLock: DesignLockPort = phase3DesignLock;
let auditor: AuditorPort = phase2Auditor;
let visionJudge: VisionJudgePort | null = null;

export function _setDesignLockPortForTests(port: DesignLockPort | null): void {
  designLock = port ?? phase3DesignLock;
}

export function _setAuditorPortForTests(port: AuditorPort | null): void {
  auditor = port ?? phase2Auditor;
}

export function _setVisionJudgeForTests(port: VisionJudgePort | null): void {
  visionJudge = port;
}

export function currentDesignSpecVersion(floorId: string): number {
  let n = 1;
  try {
    n = Number(designLock.specVersion(floorId));
  } catch {
    return 1;
  }
  if (!Number.isInteger(n) || n < 1) return 1;
  return n;
}

export function _resetPhase5ForTests(): void {
  _resetPhase5StoreForTests();
  designLock = phase3DesignLock;
  auditor = phase2Auditor;
  visionJudge = null;
}

export type ScreenScore = {
  screenId: string;
  similarity: number;
  differences: string[];
  pass: boolean;
  mockupRef?: string;
};

export type CoverageRow = {
  criterionId: string;
  proven: boolean;
};

export type ProvingReport = {
  coverage: CoverageRow[];
  screenScores: ScreenScore[];
  evidence: Array<{ criterionId: string; kind: EvidenceKind; ref: string }>;
  diamond2: { status: "pending"; humanOnly: true };
};

export type ProvingGateResult = {
  pass: boolean;
  gaps: string[];
  coverage: CoverageRow[];
  screenScores: ScreenScore[];
  journeysToRerun: string[];
  report: ProvingReport | null;
};

export type GateJourney = {
  id: string;
  criterionIds?: string[];
  screenIds?: string[];
};

export type ProvingJourney = {
  id: string;
  name: string;
  criterionIds: string[];
  screenIds: string[];
  status: "pending" | "passed" | "rerun";
};

export type ManagerNotice = {
  to: "floor_manager";
  gaps: string[];
  journeyIds: string[];
};

export type FinalProvingRun = {
  id: string;
  floorId: string;
  mode: "final" | "partial";
  laneId?: string;
  status: "passed" | "gaps";
  pass: boolean;
  environment: typeof PROVING_ENVIRONMENT;
  personas: Array<{ id: string; label: string }>;
  journeys: ProvingJourney[];
  criteria: Array<{ id: string; evidence: EvidenceItem[] }>;
  screens: ScreenScore[];
  passBar: number;
  visionJudge: boolean;
  accessibility: { recorded: boolean; ref?: string };
  speed: Array<{ name: string; targetMs: number; observedMs: number }>;
  crashes: { recorded: boolean; count: number };
  flows: {
    signup: { recorded: boolean; ref?: string };
    payment: { mode?: "test"; recorded: boolean; ref?: string };
    notification: { recorded: boolean; ref?: string };
  };
  openBugs: string[];
  gaps: string[];
  managerNotice: ManagerNotice | null;
  report: ProvingReport | null;
  createdAt: number;
};

type ProvingFile = { version: 1; runs: FinalProvingRun[] };

function provingPath(floorId: string): string {
  if (!/^fl_[a-f0-9]+$/.test(floorId)) throw new HttpError(400, "invalid floor id");
  return join(phase5Root(), `${floorId}.proving.json`);
}

function readRuns(floorId: string): FinalProvingRun[] {
  const path = provingPath(floorId);
  if (!existsSync(path)) return [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as ProvingFile;
    return Array.isArray(raw?.runs) ? raw.runs : [];
  } catch {
    return [];
  }
}

function writeRuns(floorId: string, runs: FinalProvingRun[]): void {
  writePrivateJson(provingPath(floorId), { version: 1, runs } satisfies ProvingFile);
}

export function listProvingRuns(floorId: string): FinalProvingRun[] {
  const floor = requireActiveFloor(floorId);
  return structuredClone(readRuns(floor.id));
}

export function evaluateProvingGate(input: {
  criteria: Array<{ id: string; evidence?: EvidenceItem[] }>;
  screens: Array<{ screenId: string; similarity: number; differences?: string[]; mockupRef?: string }>;
  passBar: number;
  openBugs: string[];
  journeys: GateJourney[];
  accessibility?: { recorded?: boolean };
  speed?: Array<{ name: string; targetMs: number; observedMs: number }>;
  crashes?: { recorded?: boolean; count?: number };
  flows?: {
    signup?: { recorded?: boolean };
    payment?: { mode?: string; recorded?: boolean };
    notification?: { recorded?: boolean };
  };
}): ProvingGateResult {
  const gaps: string[] = [];
  const globalGaps: string[] = [];
  const failedCriteria = new Set<string>();
  const failedScreens = new Set<string>();

  const coverage: CoverageRow[] = input.criteria.map((criterion) => {
    const proven = (criterion.evidence || []).some((item) => evidenceCounts(item));
    if (!proven) {
      failedCriteria.add(criterion.id);
      gaps.push(`criterion ${criterion.id} has no evidence`);
    }
    return { criterionId: criterion.id, proven };
  });

  const bar =
    typeof input.passBar === "number" && Number.isFinite(input.passBar) ? input.passBar : DEFAULT_SCREEN_PASS_BAR;
  if (input.screens.length === 0) {
    globalGaps.push("no screens recorded");
  }
  const screenScores: ScreenScore[] = input.screens.map((screen) => {
    const similarity =
      typeof screen.similarity === "number" && Number.isFinite(screen.similarity)
        ? screen.similarity
        : Number.NaN;
    const differences = (screen.differences || []).map((item) => String(item));
    const pass = similarity >= bar && similarity >= 0 && similarity <= 1;
    if (!pass) {
      failedScreens.add(screen.screenId);
      const listed = differences.length ? `: ${differences.join(", ")}` : "";
      gaps.push(`screen ${screen.screenId} is below the pass bar${listed}`);
    }
    return {
      screenId: screen.screenId,
      similarity: Number.isFinite(similarity) ? similarity : 0,
      differences,
      pass,
      ...(screen.mockupRef ? { mockupRef: screen.mockupRef } : {}),
    };
  });

  for (const bug of input.openBugs.map((item) => String(item || "").trim()).filter(Boolean)) {
    globalGaps.push(`open bug ${bug}`);
  }

  if (input.accessibility?.recorded !== true) {
    globalGaps.push("accessibility was not recorded");
  }

  const speed = input.speed || [];
  if (speed.length === 0) {
    globalGaps.push("no speed targets recorded");
  }
  for (const sample of speed) {
    const met =
      typeof sample.targetMs === "number" &&
      typeof sample.observedMs === "number" &&
      Number.isFinite(sample.targetMs) &&
      Number.isFinite(sample.observedMs) &&
      sample.observedMs <= sample.targetMs;
    if (!met) globalGaps.push(`speed ${sample.name || "sample"} missed its target`);
  }

  if (input.crashes?.recorded !== true) {
    globalGaps.push("crashes were not recorded");
  } else if ((input.crashes.count ?? 0) > 0) {
    globalGaps.push(`crashes recorded: ${input.crashes.count}`);
  }

  const flows = input.flows || {};
  if (flows.signup?.recorded !== true) globalGaps.push("sign-up was not recorded");
  if (flows.notification?.recorded !== true) globalGaps.push("notification was not recorded");
  if (flows.payment?.recorded !== true || flows.payment?.mode !== "test") {
    globalGaps.push("payment must be recorded in test mode");
  }

  gaps.push(...globalGaps);

  const journeys = input.journeys;
  const listedCriteria = new Set(journeys.flatMap((journey) => journey.criterionIds || []));
  const listedScreens = new Set(journeys.flatMap((journey) => journey.screenIds || []));
  const orphan =
    [...failedCriteria].some((id) => !listedCriteria.has(id)) ||
    [...failedScreens].some((id) => !listedScreens.has(id));
  const markAll = globalGaps.length > 0 || orphan;
  const journeysToRerun = journeys
    .filter((journey) => {
      if (markAll) return true;
      if ((journey.criterionIds || []).some((id) => failedCriteria.has(id))) return true;
      if ((journey.screenIds || []).some((id) => failedScreens.has(id))) return true;
      return false;
    })
    .map((journey) => journey.id);

  const pass = gaps.length === 0;
  const report: ProvingReport | null = pass
    ? {
        coverage,
        screenScores,
        evidence: input.criteria.flatMap((criterion) =>
          (criterion.evidence || [])
            .filter((item) => evidenceCounts(item))
            .map((item) => ({
              criterionId: criterion.id,
              kind: item.kind,
              ref: item.ref.trim(),
            })),
        ),
        diamond2: { status: "pending", humanOnly: true },
      }
    : null;

  return { pass, gaps, coverage, screenScores, journeysToRerun, report };
}

function assertEnvironment(raw: unknown): void {
  if (raw == null) return;
  if (!raw || typeof raw !== "object") {
    throw new HttpError(400, "final proving requires a release build and a production-like backend");
  }
  const env = raw as { build?: unknown; backend?: unknown };
  if (env.build !== PROVING_ENVIRONMENT.build || env.backend !== PROVING_ENVIRONMENT.backend) {
    throw new HttpError(400, "final proving requires a release build and a production-like backend");
  }
}

function cleanPassBar(raw: unknown): number {
  if (raw == null || raw === "") return DEFAULT_SCREEN_PASS_BAR;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    throw new HttpError(400, "pass bar must be between 0 and 1");
  }
  return n;
}

function cleanPersonas(raw: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, "a test-labeled persona is required");
  }
  return raw.map((row) => {
    const label = cleanPlain((row as { label?: unknown })?.label, "persona label", 80);
    if (!isTestLabeled(label) || /\b(production|live)\b/i.test(label)) {
      throw new HttpError(400, "persona accounts must be test-labeled");
    }
    return { id: cleanToken((row as { id?: unknown })?.id, "persona id"), label };
  });
}

function cleanCriteria(raw: unknown): Array<{ id: string; evidence: EvidenceItem[] }> {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "criteria are required");
  return raw.map((row) => ({
    id: cleanToken((row as { id?: unknown })?.id, "criterion id"),
    evidence: cleanEvidenceList((row as { evidence?: unknown })?.evidence),
  }));
}

function cleanJourneys(raw: unknown): Array<{
  id: string;
  name: string;
  criterionIds: string[];
  screenIds: string[];
}> {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "journeys are required");
  return raw.map((row) => {
    const criterionIds = (row as { criterionIds?: unknown }).criterionIds;
    const screenIds = (row as { screenIds?: unknown }).screenIds;
    return {
      id: cleanToken((row as { id?: unknown })?.id, "journey id"),
      name: cleanPlain((row as { name?: unknown })?.name, "journey name", 120),
      criterionIds: Array.isArray(criterionIds)
        ? criterionIds.map((id) => cleanToken(id, "criterion id"))
        : [],
      screenIds: Array.isArray(screenIds) ? screenIds.map((id) => cleanToken(id, "screen id")) : [],
    };
  });
}

function cleanDifferences(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, 20)) {
    const text = String(item ?? "").trim();
    if (!text) continue;
    out.push(cleanPlain(text, "difference", 200));
  }
  return out;
}

function cleanScreens(raw: unknown): Array<{
  screenId: string;
  similarity: number;
  differences: string[];
  mockupRef?: string;
}> {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "screens must be a list");
  return raw.map((row) => {
    const similarity = Number((row as { similarity?: unknown })?.similarity);
    if (!Number.isFinite(similarity) || similarity < 0 || similarity > 1) {
      throw new HttpError(400, "screen similarity must be between 0 and 1");
    }
    return {
      screenId: cleanToken((row as { screenId?: unknown })?.screenId, "screen id"),
      similarity,
      differences: cleanDifferences((row as { differences?: unknown }).differences),
    };
  });
}

function cleanSpeed(raw: unknown): Array<{ name: string; targetMs: number; observedMs: number }> {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "speed must be a list");
  return raw.map((row) => {
    const targetMs = Number((row as { targetMs?: unknown })?.targetMs);
    const observedMs = Number((row as { observedMs?: unknown })?.observedMs);
    if (!Number.isFinite(targetMs) || !Number.isFinite(observedMs) || targetMs < 0 || observedMs < 0) {
      throw new HttpError(400, "speed targets must be non-negative numbers");
    }
    return {
      name: cleanPlain((row as { name?: unknown })?.name ?? "sample", "speed name", 80),
      targetMs,
      observedMs,
    };
  });
}

function cleanRecorded(raw: unknown): { recorded: boolean; ref?: string } {
  if (!raw || typeof raw !== "object") return { recorded: false };
  const recorded = (raw as { recorded?: unknown }).recorded === true;
  const ref = (raw as { ref?: unknown }).ref;
  if (ref == null || String(ref).trim() === "") return { recorded };
  return { recorded, ref: cleanRelRef(ref, "record ref") };
}

function cleanCrashes(raw: unknown): { recorded: boolean; count: number } {
  if (!raw || typeof raw !== "object") return { recorded: false, count: 0 };
  const count = Number((raw as { count?: unknown }).count ?? 0);
  if (!Number.isInteger(count) || count < 0) {
    throw new HttpError(400, "crash count must be a whole number");
  }
  return { recorded: (raw as { recorded?: unknown }).recorded === true, count };
}

function cleanFlows(raw: unknown): FinalProvingRun["flows"] {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const payment = body.payment;
  if (payment && typeof payment === "object") {
    const mode = (payment as { mode?: unknown }).mode;
    if (mode != null && mode !== "test") {
      throw new HttpError(400, "payments are test mode only");
    }
  }
  const signup = cleanRecorded(body.signup);
  const pay = cleanRecorded(body.payment);
  const note = cleanRecorded(body.notification);
  const payMode =
    payment && typeof payment === "object" && (payment as { mode?: unknown }).mode === "test"
      ? ("test" as const)
      : undefined;
  return {
    signup,
    payment: { ...pay, ...(payMode ? { mode: payMode } : {}) },
    notification: note,
  };
}

function cleanBugs(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "open bugs must be a list");
  return raw.map((id) => cleanToken(id, "bug id"));
}

function safeBug(raw: unknown): string | null {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  try {
    return cleanToken(text, "bug id");
  } catch {
    return "unreadable";
  }
}

function mergeLockedScreens(
  floorId: string,
  screens: Array<{ screenId: string; similarity: number; differences: string[]; mockupRef?: string }>,
): Array<{ screenId: string; similarity: number; differences: string[]; mockupRef?: string }> {
  const byId = new Map(screens.map((screen) => [screen.screenId, { ...screen }]));
  for (const locked of designLock.lockedScreens(floorId) || []) {
    const screenId = cleanToken(locked?.screenId, "screen id");
    const mockupRef = locked?.mockupRef ? cleanRelRef(locked.mockupRef, "mockup") : undefined;
    const existing = byId.get(screenId);
    if (existing) {
      if (mockupRef) existing.mockupRef = mockupRef;
      continue;
    }
    byId.set(screenId, {
      screenId,
      similarity: 0,
      differences: ["no capture recorded"],
      ...(mockupRef ? { mockupRef } : {}),
    });
  }
  return [...byId.values()];
}

function applyVisionJudge(
  requested: boolean,
  screens: Array<{ screenId: string; similarity: number; differences: string[]; mockupRef?: string }>,
): {
  screens: Array<{ screenId: string; similarity: number; differences: string[]; mockupRef?: string }>;
  visionJudge: boolean;
} {
  if (requested !== true || !visionJudge) return { screens, visionJudge: false };
  const judge = visionJudge;
  const next = screens.map((screen) => {
    const judged = judge.score({ screenId: screen.screenId, mockupRef: screen.mockupRef });
    const similarity = Number(judged?.similarity);
    if (!Number.isFinite(similarity) || similarity < 0 || similarity > 1) {
      throw new HttpError(400, "vision judge returned an invalid score");
    }
    return {
      ...screen,
      similarity,
      differences: cleanDifferences(judged?.differences),
    };
  });
  return { screens: next, visionJudge: true };
}

export function startFinalProving(input: {
  floorId: string;
  actor: Actor;
  floorDone: boolean;
  environment?: unknown;
  personas: unknown;
  journeys: unknown;
  criteria: unknown;
  screens?: unknown;
  passBar?: unknown;
  useVisionJudge?: unknown;
  accessibility?: unknown;
  speed?: unknown;
  crashes?: unknown;
  flows?: unknown;
  openBugs?: unknown;
}): FinalProvingRun {
  const floor = requireActiveFloor(input.floorId);
  assertFeatureOn(floor, "finalProvingEnabled");
  assertCapsStayZero(floor.settings);
  if (input.floorDone !== true) {
    throw new HttpError(409, "final proving starts when the floor is done");
  }
  assertEnvironment(input.environment);
  const personas = cleanPersonas(input.personas);
  const criteria = cleanCriteria(input.criteria);
  const journeys = cleanJourneys(input.journeys);
  const passBar = cleanPassBar(input.passBar);
  const accessibility = cleanRecorded(input.accessibility);
  const speed = cleanSpeed(input.speed);
  const crashes = cleanCrashes(input.crashes);
  const flows = cleanFlows(input.flows);
  const openBugs = [
    ...cleanBugs(input.openBugs),
    ...(auditor.openBugIds(floor.id) || []).map((id) => safeBug(id)).filter((id): id is string => Boolean(id)),
  ];
  const judged = applyVisionJudge(
    input.useVisionJudge === true,
    mergeLockedScreens(floor.id, cleanScreens(input.screens)),
  );
  const gate = evaluateProvingGate({
    criteria,
    screens: judged.screens,
    passBar,
    openBugs,
    journeys,
    accessibility,
    speed,
    crashes,
    flows,
  });
  const rerun = new Set(gate.journeysToRerun);
  const now = Date.now();
  const run: FinalProvingRun = {
    id: `pv_${randomBytes(8).toString("hex")}`,
    floorId: floor.id,
    mode: "final",
    status: gate.pass ? "passed" : "gaps",
    pass: gate.pass,
    environment: { ...PROVING_ENVIRONMENT },
    personas,
    journeys: journeys.map((journey) => ({
      ...journey,
      status: gate.pass ? "passed" : rerun.has(journey.id) ? "rerun" : "pending",
    })),
    criteria,
    screens: gate.screenScores,
    passBar,
    visionJudge: judged.visionJudge,
    accessibility,
    speed,
    crashes,
    flows,
    openBugs,
    gaps: gate.gaps,
    managerNotice: gate.pass
      ? null
      : { to: "floor_manager", gaps: gate.gaps, journeyIds: gate.journeysToRerun },
    report: gate.report,
    createdAt: now,
  };
  const runs = readRuns(floor.id);
  runs.push(run);
  writeRuns(floor.id, runs);
  if (run.managerNotice) {
    recordPhase5Note({
      floorId: floor.id,
      actor: input.actor,
      text: `final proving gaps for the floor manager: ${run.gaps.join("; ")}`,
      data: {
        to: "floor_manager",
        runId: run.id,
        gaps: run.gaps,
        journeyIds: run.managerNotice.journeyIds,
      },
    });
  } else {
    recordPhase5Note({
      floorId: floor.id,
      actor: input.actor,
      text: "final proving passed; diamond 2 stays a human approval",
      data: { runId: run.id, pass: true, diamond2: "pending" },
    });
  }
  return structuredClone(run);
}

/** Diamond 2 is never granted from proving. Bots are refused before that. */
export function approveDiamond2(actor: Actor): never {
  assertHumanActor(actor, "diamond 2 approval");
  throw new HttpError(403, "diamond 2 stays a human approval outside final proving");
}
