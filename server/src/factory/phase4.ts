/**
 * Phase 4 release plan. Human-only, dry-run only.
 * Records the plan and append-only merge/deploy ledger rows.
 * Does not push, merge, tag, or deploy.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import type { Actor, Floor } from "./floors";
import { getFloor, _replaceFloorRecord } from "./floors";
import { readClaims } from "./claims";
import { assertCommitPromotable } from "./code_quality_gate";
import { appendEntry, type LedgerEntry } from "./ledger";
import { EVALUATE_FLOOR_ACTION_CALL_SITES, evaluateFloorAction } from "./policy";
import { isSecretShaped, scrubText } from "./scrub";

export const PHASE4_TARGET_BRANCH = "development_grok" as const;
export const PHASE4_POLICY_CALL_SITE = "server/src/factory/phase4.ts:planRelease";
export const PHASE4_DRY_RUN_DETAIL =
  "dry-run only; no git push, merge, tag, or deploy was performed";

export type ReleaseKind = "EAS Update" | "one EAS build";

export type ReleaseCost = { tokens?: number; turns?: number; usd?: number };

export type ReleaseVerdicts = {
  auditor: "pass";
  autoMergeDevelopmentGrok: "allowed" | "off";
  deploy: "allowed" | "off";
  development: "blocked";
  main: "blocked";
  storeSubmit: "blocked";
};

export type ReleasePlan = {
  id: string;
  floorId: string;
  specId: string;
  integrationBranch: string;
  targetBranch: typeof PHASE4_TARGET_BRANCH;
  commit: string;
  rollbackTag: string;
  releaseKind: ReleaseKind;
  fingerprint: { previous: string; current: string; changed: boolean };
  auditorVerdict: "pass";
  verdicts: ReleaseVerdicts;
  cost?: ReleaseCost;
  dryRun: true;
  executed: false;
  git: { push: false; merge: false; tag: false; deploy: false };
  createdAt: number;
  createdBy: string;
};

export type ReleasePlanResult = {
  plan: ReleasePlan;
  dryRun: true;
  executed: false;
  git: ReleasePlan["git"];
  detail: typeof PHASE4_DRY_RUN_DETAIL;
  ledger: { mergeId: string; deployId: string };
};

const NO_GIT = { push: false, merge: false, tag: false, deploy: false } as const;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const FINGERPRINT_RE = /^[A-Za-z0-9]{8,128}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/;
const SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/;
const DANGEROUS_TEXT =
  /--force|filter-branch|filter-repo|update-ref|--delete|\s-D\b|--hard|rebase --onto|\+\s*refs\//i;

/** Stays 0. Phase 4 has no git caller. */
let gitMutations = 0;

export function phase4GitMutationCount(): number {
  return gitMutations;
}

export function rollbackTagFor(commit: string): string {
  return `rollback/${PHASE4_TARGET_BRANCH}/${commit}`;
}

/** Pure comparison of stored native fingerprint values. No build is run. */
export function decideReleaseKind(previous: string, current: string): ReleaseKind {
  const prev = String(previous ?? "").trim();
  const next = String(current ?? "").trim();
  if (!FINGERPRINT_RE.test(prev) || !FINGERPRINT_RE.test(next)) {
    throw new HttpError(400, "native fingerprint must be a stored hash");
  }
  if (isSecretShaped(prev) || isSecretShaped(next) || scrubText(prev) !== prev || scrubText(next) !== next) {
    throw new HttpError(400, "native fingerprint looks like a secret");
  }
  return prev === next ? "EAS Update" : "one EAS build";
}

function phase4Dir(): string {
  return join(RUNTIME_DIR, "factory", "phase4");
}

function planPath(floorId: string): string {
  if (!/^fl_[a-f0-9]+$/.test(floorId)) throw new HttpError(400, "invalid floor id");
  return join(phase4Dir(), `${floorId}.jsonl`);
}

function ensureDir(): void {
  ensureRuntimeDirs();
  const dir = phase4Dir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

function readPlans(floorId: string): ReleasePlan[] {
  const path = planPath(floorId);
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const out: ReleasePlan[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line) as ReleasePlan;
    if (row && row.floorId === floorId) out.push(row);
  }
  return out;
}

function appendPlan(plan: ReleasePlan): void {
  ensureDir();
  const path = planPath(plan.floorId);
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(plan)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

export function latestReleasePlan(floorId: string): ReleasePlan | null {
  const rows = readPlans(floorId);
  return rows.length > 0 ? rows[rows.length - 1]! : null;
}

function loadFloor(idOrSlug: string): Floor {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.settings?.phase4Enabled !== true) {
    throw new HttpError(403, "phase 4 is off");
  }
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  return floor;
}

function assertHuman(actor: Actor | null | undefined): Actor {
  if (!actor || actor.type !== "human" || !String(actor.id || "").trim()) {
    throw new HttpError(403, "release plan is human-only");
  }
  return { type: "human", id: String(actor.id).trim() };
}

function assertPlain(value: string, label: string): void {
  if (DANGEROUS_TEXT.test(value) || value.includes("..") || value.includes("//")) {
    throw new HttpError(403, "force-push, deletes, and history rewrites are refused");
  }
  if (scrubText(value) !== value || isSecretShaped(value)) {
    throw new HttpError(400, `${label} looks like a secret`);
  }
}

function cleanSpec(raw: unknown): string {
  const id = String(raw ?? "").trim();
  assertPlain(id, "spec id");
  if (!SPEC_RE.test(id)) throw new HttpError(400, "spec id is invalid");
  return id;
}

function cleanBranch(raw: unknown): string {
  const name = String(raw ?? "").trim();
  assertPlain(name, "integration branch");
  if (!BRANCH_RE.test(name) || name.startsWith("-") || name.endsWith(".lock") || name.endsWith("/")) {
    throw new HttpError(400, "integration branch is invalid");
  }
  if (name === "development" || name === "main" || name === PHASE4_TARGET_BRANCH) {
    throw new HttpError(403, "integration branch cannot be development, main, or development_grok");
  }
  return name;
}

function cleanCommit(raw: unknown): string {
  const commit = String(raw ?? "").trim().toLowerCase();
  assertPlain(commit, "commit");
  if (!COMMIT_RE.test(commit)) throw new HttpError(400, "commit must be a 40-character sha");
  return commit;
}

function cleanCost(raw: unknown): ReleaseCost | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new HttpError(400, "cost must be an object");
  const src = raw as Record<string, unknown>;
  const out: ReleaseCost = {};
  for (const key of ["tokens", "turns", "usd"] as const) {
    if (src[key] == null) continue;
    const n = src[key];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
      throw new HttpError(400, `cost.${key} must be a non-negative number`);
    }
    out[key] = n;
  }
  return out;
}

function flagOn(raw: unknown): boolean {
  return raw === true || raw === "true";
}

function executionRequested(input: Record<string, unknown>): boolean {
  return flagOn(input.execute) || input.dryRun === false;
}

function assertNoMutation(input: Record<string, unknown>, holdExecute = false): void {
  if (
    flagOn(input.force) ||
    flagOn(input.forcePush) ||
    flagOn(input.delete) ||
    flagOn(input.rewrite) ||
    flagOn(input.historyRewrite) ||
    flagOn(input.forceWithLease)
  ) {
    throw new HttpError(403, "force-push, deletes, and history rewrites are refused");
  }
  if (!holdExecute && (flagOn(input.execute) || input.dryRun === false || flagOn(input.push))) {
    throw new HttpError(403, "phase 4 is dry-run only");
  }
  if (holdExecute && flagOn(input.push)) {
    throw new HttpError(403, "phase 4 is dry-run only");
  }
  const git = input.git;
  if (git && typeof git === "object") {
    const row = git as Record<string, unknown>;
    if (flagOn(row.force) || flagOn(row.delete) || flagOn(row.rewrite)) {
      throw new HttpError(403, "force-push, deletes, and history rewrites are refused");
    }
    if (flagOn(row.push) || flagOn(row.merge) || flagOn(row.tag) || flagOn(row.deploy)) {
      throw new HttpError(403, "phase 4 is dry-run only");
    }
  }
}

function assertTarget(floor: Floor, input: Record<string, unknown>): void {
  const raw = input.targetBranch;
  const target = raw == null || String(raw).trim() === "" ? PHASE4_TARGET_BRANCH : String(raw).trim();
  assertPlain(target, "target branch");
  if (target === "development" || target === "main") {
    const gate = evaluateFloorAction(floor, { action: "mergeDevelopmentMain" });
    throw new HttpError(
      403,
      `development and main stay blocked and need the existing human gate (${gate.reason})`,
    );
  }
  if (target === "store" || target === "store_submit" || flagOn(input.storeSubmit)) {
    const gate = evaluateFloorAction(floor, { action: "storeSubmit" });
    throw new HttpError(
      403,
      `store submit stays blocked and needs the existing human gate (${gate.reason})`,
    );
  }
  if (target !== PHASE4_TARGET_BRANCH) {
    throw new HttpError(403, "target branch must be development_grok");
  }
  const env = String(input.env ?? "").trim().toLowerCase();
  if (env === "production" || flagOn(input.production)) {
    const gate = evaluateFloorAction(floor, { action: "productionDeploy", env: "production" });
    throw new HttpError(403, gate.reason);
  }
  if (flagOn(input.spend) || flagOn(input.charge)) {
    const gate = evaluateFloorAction(floor, { action: "spend", spend: null });
    if (!gate.allowed) throw new HttpError(403, gate.reason);
  }
}

/**
 * A stored Auditor claim ties to a commit only through its commit field.
 * Tokens inside evidenceRef are not a binding. Floor-ledger commit refs and
 * sign-offs are not Auditor verdicts. The request body's verdict, auditor
 * object, and verdicts field are ignored.
 */
function latestStoredAuditorVerdict(floorId: string, commit: string): string | null {
  const target = String(commit || "");
  if (!COMMIT_RE.test(target)) return null;
  let verdict: string | null = null;
  for (const row of readClaims(floorId)) {
    if (row.commit !== target) continue;
    verdict = String(row.verdict || "").trim().toLowerCase();
  }
  return verdict;
}

function assertAuditor(floorId: string, commit: string): void {
  if (latestStoredAuditorVerdict(floorId, commit) !== "match") {
    throw new HttpError(403, "auditor verdict for the integration head is not a pass");
  }
}

function fingerprints(raw: unknown): { previous: string; current: string; changed: boolean; kind: ReleaseKind } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "native fingerprint must be a stored hash");
  }
  const row = raw as { previous?: unknown; current?: unknown };
  const previous = String(row.previous ?? "").trim();
  const current = String(row.current ?? "").trim();
  const kind = decideReleaseKind(previous, current);
  return { previous, current, changed: previous !== current, kind };
}

function recordLedger(
  floor: Floor,
  actor: Actor,
  plan: ReleasePlan,
  kind: "merge" | "deploy",
): LedgerEntry {
  const entry = appendEntry({
    floorId: floor.id,
    kind,
    actor,
    stage: "release",
    step: kind,
    evidence: [{ type: "commit", ref: plan.commit }],
    evidenceNote: PHASE4_DRY_RUN_DETAIL,
    ...(plan.cost ? { cost: plan.cost } : {}),
    data: {
      specId: plan.specId,
      branch: plan.integrationBranch,
      targetBranch: plan.targetBranch,
      commit: plan.commit,
      verdicts: plan.verdicts,
      rollbackTag: plan.rollbackTag,
      releaseKind: plan.releaseKind,
      dryRun: true,
      executed: false,
    },
    source: "human",
  });
  const current = getFloor(floor.id);
  if (current) {
    _replaceFloorRecord({
      ...current,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    });
  }
  return entry;
}

export function readReleasePlan(idOrSlug: string): ReleasePlan | null {
  const floor = loadFloor(idOrSlug);
  return latestReleasePlan(floor.id);
}

export function planRelease(input: {
  floorId: string;
  actor: Actor;
  [key: string]: unknown;
}): ReleasePlanResult {
  if (!EVALUATE_FLOOR_ACTION_CALL_SITES.includes(PHASE4_POLICY_CALL_SITE)) {
    throw new HttpError(500, "phase 4 policy call site is not registered");
  }
  const floor = loadFloor(String(input.floorId || ""));
  const actor = assertHuman(input.actor);
  const body = input as Record<string, unknown>;
  const executing = executionRequested(body);
  assertNoMutation(body, executing);
  assertTarget(floor, body);
  if (input.rollbackTag != null && String(input.rollbackTag).trim() !== "") {
    throw new HttpError(400, "rollback tag is chosen by the server");
  }

  const specId = cleanSpec(input.specId);
  const integrationBranch = cleanBranch(input.integrationBranch);
  const commit = cleanCommit(input.commit);
  assertAuditor(floor.id, commit);
  assertCommitPromotable(floor, commit);
  if (executing) throw new HttpError(403, "phase 4 is dry-run only");
  const fingerprint = fingerprints(input.fingerprint);
  const cost = cleanCost(input.cost);

  const mergeGate = evaluateFloorAction(floor, { action: "mergeDevelopmentGrok" });
  const deployGate = evaluateFloorAction(floor, { action: "deploy", env: "staging" });
  const verdicts: ReleaseVerdicts = {
    auditor: "pass",
    autoMergeDevelopmentGrok: mergeGate.allowed ? "allowed" : "off",
    deploy: deployGate.allowed ? "allowed" : "off",
    development: "blocked",
    main: "blocked",
    storeSubmit: "blocked",
  };

  const plan: ReleasePlan = {
    id: `rp_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`,
    floorId: floor.id,
    specId,
    integrationBranch,
    targetBranch: PHASE4_TARGET_BRANCH,
    commit,
    rollbackTag: rollbackTagFor(commit),
    releaseKind: fingerprint.kind,
    fingerprint: {
      previous: fingerprint.previous,
      current: fingerprint.current,
      changed: fingerprint.changed,
    },
    auditorVerdict: "pass",
    verdicts,
    ...(cost ? { cost } : {}),
    dryRun: true,
    executed: false,
    git: { ...NO_GIT },
    createdAt: Date.now(),
    createdBy: actor.id,
  };

  const merge = recordLedger(floor, actor, plan, "merge");
  const deploy = recordLedger(floor, actor, plan, "deploy");
  appendPlan(plan);

  return {
    plan,
    dryRun: true,
    executed: false,
    git: { ...NO_GIT },
    detail: PHASE4_DRY_RUN_DETAIL,
    ledger: { mergeId: merge.id, deployId: deploy.id },
  };
}

export function _resetPhase4ForTests(): void {
  gitMutations = 0;
  const dir = phase4Dir();
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

export function _phase4PlanPathForTests(floorId: string): string {
  return planPath(floorId);
}
