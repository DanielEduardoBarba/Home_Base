/**
 * Final proving: the last acceptance run for a Floor.
 * A pass writes a report and leaves Diamond 2 for a human. It does not approve it.
 * Locked screens and the spec version come from the active phase 3 design lock.
 * Open bugs are unresolved Auditor gaps in the claims ledger.
 * A lock or claims file that cannot be read, is corrupt, or fails its check
 * fails the run and asks a person to look. A missing file stays empty.
 * A damaged claims ledger (blank, torn, or a broken chain) is needs_you
 * with "claims ledger damaged", and can be repaired without deleting bytes.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./auth";
import {
  CLAIMS_LEDGER_DAMAGED,
  CLAIMS_LEDGER_UNREADABLE,
  inspectClaimsLedger,
  readClaims,
  repairClaimsLedger,
  type ClaimRecord,
  type ClaimsRepairResult,
} from "./factory/claims";
import type { Actor } from "./factory/floors";
import {
  activeKit,
  designLockPath,
  listDesignLocks,
  type FrozenKit,
  type ReferenceShot,
} from "./factory/phase3_lock";
import { shotId } from "./factory/phase3_playground";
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
  lockedScreens(floorId: string): Array<{ screenId: string; mockupRef: string; note?: string }>;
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
const PHASE3_SHOT_ID = /^(small|large)\/(light|dark)\/(empty|error|long-text)$/;

const DESIGN_LOCK_UNREADABLE = "design lock could not be read";
const LOCKED_SCREEN_COLLISION = "two locked screens share an id";
const LOCKED_SCREEN_UNNAMED = "design lock has a screen that could not be named";

class ProvingSourceError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ProvingSourceError";
  }
}

function isProvingSourceError(err: unknown): err is ProvingSourceError {
  return err instanceof ProvingSourceError;
}

/** Missing path is empty. A path that exists but is not a readable file is an error. */
function readExistingText(path: string, reason: string): { missing: true } | { missing: false; text: string } {
  try {
    if (!existsSync(path)) return { missing: true };
  } catch {
    throw new ProvingSourceError(reason);
  }
  try {
    if (!statSync(path).isFile()) throw new ProvingSourceError(reason);
  } catch (err) {
    if (isProvingSourceError(err)) throw err;
    throw new ProvingSourceError(reason);
  }
  try {
    return { missing: false, text: readFileSync(path, "utf8") };
  } catch {
    throw new ProvingSourceError(reason);
  }
}

function nonEmptyLines(text: string): boolean {
  return text.split("\n").some((line) => line.length > 0);
}

/**
 * The active design lock is the latest phase 3 row. Its specVersion is the
 * frozen spec, not the append-only row index. A missing lock file stays at
 * version 1 and contributes no screens. A lock file that exists but is
 * empty or only whitespace is not a missing lock. A lock file that cannot
 * be read, or a history check that throws 409 (corrupt JSON or a broken
 * hash chain), is not an empty lock.
 */
function readActiveFrozenKit(floorId: string): FrozenKit | null {
  let path: string;
  try {
    path = designLockPath(floorId);
  } catch {
    return null;
  }
  const read = readExistingText(path, DESIGN_LOCK_UNREADABLE);
  if (read.missing) return null;
  // 0 bytes and whitespace are present files. They must not pass as "no lock".
  if (read.text.trim().length === 0) throw new ProvingSourceError(DESIGN_LOCK_UNREADABLE);
  const hadRows = nonEmptyLines(read.text);
  try {
    const current = activeKit(floorId);
    const listed = listDesignLocks(floorId);
    const fromList = listed.length > 0 ? listed[listed.length - 1]?.record ?? null : null;
    const kit = !current
      ? fromList
      : fromList?.lockId && current.lockId && fromList.lockId !== current.lockId
        ? fromList
        : current;
    if (hadRows && !kit) throw new ProvingSourceError(DESIGN_LOCK_UNREADABLE);
    return kit;
  } catch (err) {
    if (isProvingSourceError(err)) throw err;
    throw new ProvingSourceError(DESIGN_LOCK_UNREADABLE);
  }
}

function specVersionOf(kit: FrozenKit | null): number {
  const n = Number(kit?.specVersion);
  if (!Number.isInteger(n) || n < 1) return 1;
  return n;
}

/**
 * Phase 3 names a reference shot with shotId: viewport/theme/state.
 * Proving tokens cannot contain a slash. Those three parts contain neither
 * a slash nor a dot, so the same shot is viewport.theme.state.
 */
function referenceScreenId(shot: ReferenceShot): string | null {
  const viewport = String(shot?.viewport || "").trim();
  const theme = String(shot?.theme || "").trim();
  const state = String(shot?.state || "").trim();
  if (!viewport || !theme || !state) return null;
  const id = shotId({
    viewport: viewport as ReferenceShot["viewport"],
    theme: theme as ReferenceShot["theme"],
    state: state as ReferenceShot["state"],
  }).replaceAll("/", ".");
  if (!SCREEN_ID.test(id)) return null;
  return id;
}

/** Phase 3 shot ids use slashes. Proving stores the dotted form of the same shot. */
function provingScreenToken(raw: unknown, label: string): string {
  const text = String(raw ?? "").trim();
  if (PHASE3_SHOT_ID.test(text)) return text.replaceAll("/", ".");
  return cleanToken(text, label);
}

function unusedScreenId(used: Set<string>, preferred: string): string {
  let id = SCREEN_ID.test(preferred) ? preferred : "lock-shot";
  let n = 2;
  while (used.has(id) || !SCREEN_ID.test(id)) {
    id = `lock-shot-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

function lockedScreensOf(kit: FrozenKit | null): Array<{ screenId: string; mockupRef: string; note?: string }> {
  const shots = kit?.referenceScreenshots;
  if (!Array.isArray(shots)) return [];
  const out: Array<{ screenId: string; mockupRef: string; note?: string }> = [];
  const used = new Set<string>();
  let unnamed = 0;
  for (const shot of shots) {
    if (!shot || typeof shot !== "object") {
      unnamed += 1;
      out.push({
        screenId: unusedScreenId(used, `lock-shot-${unnamed}`),
        mockupRef: "",
        note: LOCKED_SCREEN_UNNAMED,
      });
      continue;
    }
    const base = referenceScreenId(shot);
    const mockupRef = String(shot.ref || "").trim();
    if (!base) {
      unnamed += 1;
      out.push({
        screenId: unusedScreenId(used, `lock-shot-${unnamed}`),
        mockupRef,
        note: LOCKED_SCREEN_UNNAMED,
      });
      continue;
    }
    if (!used.has(base)) {
      used.add(base);
      out.push({ screenId: base, mockupRef });
      continue;
    }
    const sha = String(shot.sha256 || "")
      .toLowerCase()
      .replace(/[^a-f0-9]/g, "")
      .slice(0, 8);
    out.push({
      screenId: unusedScreenId(used, sha ? `${base}.${sha}` : `${base}.2`),
      mockupRef,
      note: LOCKED_SCREEN_COLLISION,
    });
  }
  return out;
}

/**
 * Open bugs are unresolved Auditor rows. The claims ledger is the record:
 * the Auditor writes match, gap, and unverified rows there and keeps no
 * separate bug list. The latest gap or unverified row for a step and item
 * (or ask, when the claim has no item) stays open until a later match.
 * An unverified row is not verified, so it blocks proving the same way a
 * gap does. Escalated gaps stay open.
 * A missing ledger is an empty ledger. A ledger file that exists but is
 * empty, whitespace, torn, or fails its check is damaged: proving fails
 * closed and the floor needs a person. An unreadable file stays unreadable.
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
  let health: ReturnType<typeof inspectClaimsLedger>;
  try {
    health = inspectClaimsLedger(floorId);
  } catch {
    return [];
  }
  if (!health.ok) {
    throw new ProvingSourceError(
      health.reason === "damaged" ? CLAIMS_LEDGER_DAMAGED : CLAIMS_LEDGER_UNREADABLE,
    );
  }
  if (!health.present) return [];
  const rows = readClaims(floorId);
  const latest = new Map<string, ClaimRecord>();
  for (const row of rows) {
    if (!row) continue;
    if (row.verdict !== "gap" && row.verdict !== "match" && row.verdict !== "unverified") continue;
    latest.set(gapKey(row), row);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const row of latest.values()) {
    if (row.verdict === "match") continue;
    const id = bugIdOf(row);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

const phase3DesignLock: DesignLockPort = {
  lockedScreens(floorId) {
    return lockedScreensOf(readActiveFrozenKit(floorId));
  },
  specVersion(floorId) {
    return specVersionOf(readActiveFrozenKit(floorId));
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
  } catch (err) {
    if (isProvingSourceError(err)) throw new HttpError(409, err.message);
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
  status: "passed" | "gaps" | "needs_you";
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
  blockers?: string[];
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

  for (const blocker of input.blockers || []) {
    const text = String(blocker || "").trim();
    if (text) globalGaps.push(text);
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
      screenIds: Array.isArray(screenIds) ? screenIds.map((id) => provingScreenToken(id, "screen id")) : [],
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
      screenId: provingScreenToken((row as { screenId?: unknown })?.screenId, "screen id"),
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
): {
  screens: Array<{ screenId: string; similarity: number; differences: string[]; mockupRef?: string }>;
  blockers: string[];
} {
  const byId = new Map(
    screens.map((screen) => [screen.screenId, { ...screen, differences: [...screen.differences] }]),
  );
  const blockers: string[] = [];
  const seenNotes = new Set<string>();
  for (const locked of designLock.lockedScreens(floorId) || []) {
    const note = String(locked?.note || "").trim();
    if (note && !seenNotes.has(note)) {
      seenNotes.add(note);
      blockers.push(note);
    }
    const screenId = cleanToken(locked?.screenId, "screen id");
    const mockupRef = locked?.mockupRef ? cleanRelRef(locked.mockupRef, "mockup") : undefined;
    const existing = byId.get(screenId);
    if (existing) {
      if (mockupRef) existing.mockupRef = mockupRef;
      if (note && !existing.differences.includes(note)) existing.differences.push(note);
      continue;
    }
    const differences = ["no capture recorded"];
    if (note && !differences.includes(note)) differences.push(note);
    byId.set(screenId, {
      screenId,
      similarity: 0,
      differences,
      ...(mockupRef ? { mockupRef } : {}),
    });
  }
  return { screens: [...byId.values()], blockers };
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
  const blockers: string[] = [];
  let screens = cleanScreens(input.screens);
  try {
    const merged = mergeLockedScreens(floor.id, screens);
    screens = merged.screens;
    blockers.push(...merged.blockers);
  } catch (err) {
    if (!isProvingSourceError(err)) throw err;
    blockers.push(err.message);
  }
  let ledgerBugs: string[] = [];
  try {
    ledgerBugs = (auditor.openBugIds(floor.id) || [])
      .map((id) => safeBug(id))
      .filter((id): id is string => Boolean(id));
  } catch (err) {
    if (!isProvingSourceError(err)) throw err;
    blockers.push(err.message);
  }
  const openBugs = [...new Set([...cleanBugs(input.openBugs), ...ledgerBugs])];
  const judged = applyVisionJudge(input.useVisionJudge === true, screens);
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
    blockers,
  });
  const rerun = new Set(gate.journeysToRerun);
  const now = Date.now();
  const claimsDamaged = blockers.includes(CLAIMS_LEDGER_DAMAGED);
  const run: FinalProvingRun = {
    id: `pv_${randomBytes(8).toString("hex")}`,
    floorId: floor.id,
    mode: "final",
    status: gate.pass ? "passed" : claimsDamaged ? "needs_you" : "gaps",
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

/**
 * Floor-owner repair. Keeps the longest valid claims prefix, moves the bad
 * tail aside, then runs the chain audit again. When final proving is on and
 * a run already exists, that run's inputs are proved again.
 */
export function repairFloorClaimsLedger(input: {
  floorId: string;
  actor: Actor;
}): { repair: ClaimsRepairResult; proving: FinalProvingRun | null } {
  assertHumanActor(input.actor, "claims ledger repair");
  const floor = requireActiveFloor(input.floorId);
  const repair = repairClaimsLedger(floor.id);
  const sideName = repair.sideFile ? repair.sideFile.split(/[/\\]/).pop() || "" : "";
  recordPhase5Note({
    floorId: floor.id,
    actor: input.actor,
    text: sideName
      ? `claims ledger repaired; kept ${repair.keptRows} rows; damaged tail saved beside the ledger`
      : `claims ledger repair found a valid chain of ${repair.keptRows} rows`,
    data: {
      keptRows: repair.keptRows,
      keptBytes: repair.keptBytes,
      tailBytes: repair.tailBytes,
      ...(sideName ? { sideFile: sideName } : {}),
    },
  });
  let proving: FinalProvingRun | null = null;
  if (floor.settings.finalProvingEnabled === true) {
    const prior = readRuns(floor.id);
    const last = prior[prior.length - 1];
    if (last) {
      proving = startFinalProving({
        floorId: floor.id,
        actor: input.actor,
        floorDone: true,
        environment: last.environment,
        personas: last.personas,
        journeys: last.journeys.map((journey) => ({
          id: journey.id,
          name: journey.name,
          criterionIds: journey.criterionIds,
          screenIds: journey.screenIds,
        })),
        criteria: last.criteria,
        screens: last.screens.map((screen) => ({
          screenId: screen.screenId,
          similarity: screen.similarity,
          differences: screen.differences,
        })),
        passBar: last.passBar,
        useVisionJudge: last.visionJudge,
        accessibility: last.accessibility,
        speed: last.speed,
        crashes: last.crashes,
        flows: last.flows,
        openBugs: last.openBugs,
      });
    }
  }
  return { repair, proving };
}

/** Diamond 2 is never granted from proving. Bots are refused before that. */
export function approveDiamond2(actor: Actor): never {
  assertHumanActor(actor, "diamond 2 approval");
  throw new HttpError(403, "diamond 2 stays a human approval outside final proving");
}
