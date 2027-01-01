/**
 * Owner spec-approval requests.
 * When a Floor is on spec1 and the spec gate is still open, Home Base keeps one
 * pending request the owner can approve or reject in the normal Factory UI.
 * MCP tokens and bots may read the request; only an owner web session may decide.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { logError } from "../console_log";
import { pushNotification } from "../notifications";
import { appendTrace } from "../trace";
import { getFloor, listFloors, type Actor, type Floor, type FloorStage } from "./floors";
import { appendEntry, readEntries } from "./ledger";

export const OWNER_SUBJECT = "homebase";

export type OwnerApprovalStatus = "pending" | "approved" | "rejected";
export type OwnerApprovalDecision = "approve" | "reject";

export type OwnerApprovalRequest = {
  id: string;
  floorId: string;
  projectId: string;
  stage: FloorStage;
  gate: "spec";
  status: OwnerApprovalStatus;
  createdAt: number;
  decidedAt?: number;
  decidedBy?: string;
  decision?: OwnerApprovalDecision;
  note?: string;
  /** Who asked for the spec decision. */
  requester?: string;
  /** Full 40-hex commit the spec gate is approving. */
  commitSha?: string;
  specPath?: string;
  shaSource?: "request" | "spec_gate" | "workspace_head";
};

type Store = { version: 1; requests: OwnerApprovalRequest[] };

const STORE_PATH = () => join(RUNTIME_DIR, "factory", "owner_approvals.json");

function emptyStore(): Store {
  return { version: 1, requests: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.requests)) return emptyStore();
    return { version: 1, requests: raw.requests.filter((row) => row && typeof row.id === "string") };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  const dir = join(RUNTIME_DIR, "factory");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
  const path = STORE_PATH();
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
}

function projectIdOf(floor: Floor): string {
  return String(floor.workspaceProjectId || floor.id);
}

function specSigned(floorId: string): boolean {
  for (const e of readEntries(floorId)) {
    if (e.kind !== "signoff") continue;
    const data = e.data as { role?: string; danGate?: boolean; via?: string } | undefined;
    if (String(data?.role || "") !== "spec") continue;
    if (e.actor?.type === "human") return true;
    if (e.actor?.type === "system" && data?.danGate === true && data.via === "mcp_debug") return true;
  }
  return false;
}

function specNeedsOwner(floor: Floor): boolean {
  return floor.status === "active" && floor.stage === "spec1" && !specSigned(floor.id);
}

function newRequestId(): string {
  return `oa_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function clipNote(note: unknown): string {
  return String(note ?? "")
    .trim()
    .slice(0, 2000);
}

/** Create or return the open spec request for this Floor. Idempotent. */
export function ensureOwnerApprovalRequest(floor: Floor): OwnerApprovalRequest | null {
  if (!specNeedsOwner(floor)) {
    syncOwnerApprovalFromGate(floor.id);
    return currentOwnerApproval(floor.id);
  }
  const store = readStore();
  const open = store.requests.find(
    (row) => row.floorId === floor.id && row.stage === "spec1" && row.status === "pending",
  );
  if (open) {
    if (open.commitSha) return open;
    const pinned = pinSpecCommit(floor, open);
    if (pinned.commitSha) return replaceRequest(pinned);
    return open;
  }
  const rejected = [...store.requests]
    .reverse()
    .find((row) => row.floorId === floor.id && row.stage === "spec1" && row.status === "rejected");
  // A rejected request stays the current record until the owner approves it.
  if (rejected) return rejected;
  const row: OwnerApprovalRequest = {
    id: newRequestId(),
    floorId: floor.id,
    projectId: projectIdOf(floor),
    stage: "spec1",
    gate: "spec",
    status: "pending",
    createdAt: Date.now(),
    requester: "floor",
  };
  const pinned = pinSpecCommit(floor, row);
  store.requests.push(pinned);
  writeStore(store);
  return pinned;
}

function reportPinFailure(
  floorId: string,
  requestId: string,
  detail: string,
  opts?: { log?: boolean },
): void {
  const message = `factory ${floorId}: pin spec commit failed for request ${requestId}: ${detail}`;
  if (opts?.log !== false) logError(message, "factory");
  appendTrace("error", message, "factory");
  try {
    pushNotification("Factory spec pin failed", message, {
      level: "warn",
      category: "factory",
      meta: { floorId, requestId },
    });
  } catch (err) {
    const notifyDetail = err instanceof Error ? err.message : String(err);
    logError(`factory ${floorId}: pin spec notify failed for request ${requestId}: ${notifyDetail}`, "factory");
  }
}

function pinSpecCommit(floor: Floor, row: OwnerApprovalRequest): OwnerApprovalRequest {
  if (row.status !== "pending" || row.commitSha) return row;
  try {
    const { captureSpecCommit } = require("./spec_review") as typeof import("./spec_review");
    const captured = captureSpecCommit(floor, row.id);
    if (!captured) {
      // captureSpecCommit already logged the detailed failure.
      reportPinFailure(floor.id, row.id, "spec commit was not found", { log: false });
      return row;
    }
    return {
      ...row,
      commitSha: captured.sha,
      specPath: captured.specPath,
      shaSource: captured.source,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    reportPinFailure(floor.id, row.id, detail);
    return row;
  }
}

/** Pin a pending spec request that has no stored SHA. Rows that already have a SHA keep it. */
export function pinOwnerApprovalSpecCommit(floorId: string, commitSha: string): void {
  const sha = String(commitSha || "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) return;
  const store = readStore();
  let changed = false;
  store.requests = store.requests.map((row) => {
    if (row.floorId !== floorId || row.stage !== "spec1") return row;
    if (row.status !== "pending") return row;
    if (row.commitSha) return row;
    changed = true;
    return { ...row, commitSha: sha, specPath: "docs/factory/spec.md", shaSource: "spec_gate" as const };
  });
  if (changed) writeStore(store);
}

export function persistOwnerApprovalSha(
  id: string,
  sha: string,
  source: "request" | "spec_gate" | "workspace_head",
): OwnerApprovalRequest | null {
  const store = readStore();
  let found: OwnerApprovalRequest | null = null;
  let pendingWrite = false;
  store.requests = store.requests.map((row) => {
    if (row.id !== id) return row;
    if (row.status !== "pending" || row.commitSha) {
      found = row;
      return row;
    }
    pendingWrite = true;
    found = { ...row, commitSha: sha, specPath: "docs/factory/spec.md", shaSource: source };
    return found;
  });
  if (pendingWrite) writeStore(store);
  return found;
}

/** Test helper: drop a stored SHA so a record looks like a 1.29.82 legacy row. */
export function _forgetOwnerApprovalShaForTests(id: string): void {
  const store = readStore();
  store.requests = store.requests.map((row) => {
    if (row.id !== id) return row;
    const { commitSha: _sha, specPath: _path, shaSource: _src, ...rest } = row;
    return rest;
  });
  writeStore(store);
}

export function currentOwnerApproval(floorId: string): OwnerApprovalRequest | null {
  const rows = readStore().requests.filter((row) => row.floorId === floorId && row.stage === "spec1");
  return rows.at(-1) ?? null;
}

export function listOwnerApprovalRequests(opts?: {
  floorId?: string;
  status?: OwnerApprovalStatus;
}): OwnerApprovalRequest[] {
  for (const floor of listFloors()) ensureOwnerApprovalRequest(floor);
  const floorId = String(opts?.floorId || "").trim();
  const status = opts?.status;
  return readStore().requests.filter((row) => {
    if (floorId && row.floorId !== floorId) return false;
    if (status && row.status !== status) return false;
    return true;
  });
}

export function getOwnerApprovalRequest(id: string): OwnerApprovalRequest | null {
  const key = String(id || "").trim();
  if (!key) return null;
  const found = readStore().requests.find((row) => row.id === key);
  if (!found) return null;
  const floor = getFloor(found.floorId);
  if (floor) ensureOwnerApprovalRequest(floor);
  return readStore().requests.find((row) => row.id === key) ?? found;
}

function writeDecisionLedger(input: {
  request: OwnerApprovalRequest;
  actor: Actor;
  decision: OwnerApprovalDecision;
  note: string;
  sha?: string;
}): void {
  const floor = getFloor(input.request.floorId);
  const sha = String(input.sha || input.request.commitSha || "").trim().toLowerCase();
  const entry = appendEntry({
    floorId: input.request.floorId,
    kind: "owner_approval",
    actor: input.actor,
    evidence: sha ? [{ type: "commit", ref: sha }] : [],
    evidenceNote: input.note
      ? `Owner ${input.decision}d spec request ${input.request.id}: ${input.note}`
      : `Owner ${input.decision}d spec request ${input.request.id}`,
    stage: input.request.stage,
    data: {
      who: input.actor.id,
      when: Date.now(),
      stage: input.request.stage,
      project: input.request.projectId,
      requestId: input.request.id,
      decision: input.decision,
      note: input.note,
      ...(sha ? { sha, commitSha: sha } : {}),
    },
    source: "human",
  });
  if (floor) {
    const { _replaceFloorRecord } = require("./floors") as typeof import("./floors");
    _replaceFloorRecord({
      ...floor,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    });
  }
}

function replaceRequest(next: OwnerApprovalRequest): OwnerApprovalRequest {
  const store = readStore();
  store.requests = store.requests.map((row) => (row.id === next.id ? next : row));
  writeStore(store);
  return next;
}

/** If the spec gate was signed through an existing path, mark the request approved. */
export function syncOwnerApprovalFromGate(floorId: string): OwnerApprovalRequest | null {
  if (!specSigned(floorId)) return currentOwnerApproval(floorId);
  const store = readStore();
  let changed = false;
  const now = Date.now();
  store.requests = store.requests.map((row) => {
    if (row.floorId !== floorId || row.stage !== "spec1" || row.status === "approved") return row;
    changed = true;
    return {
      ...row,
      status: "approved" as const,
      decidedAt: row.decidedAt ?? now,
      decidedBy: row.decidedBy ?? "homebase",
      decision: "approve" as const,
    };
  });
  if (changed) writeStore(store);
  return currentOwnerApproval(floorId);
}

export function assertOwnerApprover(actor: Actor | undefined): void {
  if (!actor || actor.type !== "human") {
    throw new HttpError(403, "only the owner can approve or reject a spec request");
  }
  if (String(actor.id || "").trim() !== OWNER_SUBJECT) {
    throw new HttpError(403, "only the owner can approve or reject a spec request");
  }
}

/**
 * Owner approve or reject. Approving twice does not sign or advance again.
 * Approval uses the existing spec gate, then the same drive path as the Floor page.
 */
export async function decideOwnerApproval(input: {
  requestId: string;
  decision: OwnerApprovalDecision;
  note?: string;
  sha?: string;
  actor: Actor;
}): Promise<{ request: OwnerApprovalRequest; advanced: boolean; idempotent: boolean }> {
  assertOwnerApprover(input.actor);
  const decision = input.decision;
  if (decision !== "approve" && decision !== "reject") {
    throw new HttpError(400, "decision must be approve or reject");
  }
  const existing = getOwnerApprovalRequest(input.requestId);
  if (!existing) throw new HttpError(404, "owner approval request not found");
  const floor = getFloor(existing.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");

  const { resolveApprovalSha, assertShownSpecSha } = require("./spec_review") as typeof import("./spec_review");
  assertShownSpecSha(floor, input.sha);
  const resolved = resolveApprovalSha(existing, floor);
  if (existing.commitSha !== resolved.sha || existing.shaSource !== resolved.source) {
    persistOwnerApprovalSha(existing.id, resolved.sha, resolved.source);
  }

  if (existing.status === "approved" && decision === "approve") {
    return { request: existing, advanced: false, idempotent: true };
  }
  if (existing.status === "approved" && decision === "reject") {
    throw new HttpError(409, "spec request already approved");
  }
  if (existing.status === "rejected" && decision === "reject") {
    return { request: existing, advanced: false, idempotent: true };
  }

  const note = clipNote(input.note);
  const beforeStage = floor.stage;

  if (decision === "approve") {
    if (!specSigned(floor.id)) {
      const { approveDanGate } = await import("./lifecycle");
      approveDanGate({ floorId: floor.id, gate: "spec", actor: input.actor });
    }
    const request = replaceRequest({
      ...existing,
      status: "approved",
      decidedAt: Date.now(),
      decidedBy: input.actor.id,
      decision: "approve",
      ...(note ? { note } : {}),
    });
    writeDecisionLedger({ request: { ...request, commitSha: resolved.sha }, actor: input.actor, decision, note, sha: resolved.sha });
    const { driveFloor } = await import("./driver");
    await driveFloor(floor.id, "approve", input.actor);
    const after = getFloor(floor.id);
    return {
      request,
      advanced: Boolean(after && after.stage !== beforeStage),
      idempotent: false,
    };
  }

  const request = replaceRequest({
    ...existing,
    status: "rejected",
    decidedAt: Date.now(),
    decidedBy: input.actor.id,
    decision: "reject",
    ...(note ? { note } : {}),
  });
  writeDecisionLedger({ request: { ...request, commitSha: resolved.sha }, actor: input.actor, decision, note, sha: resolved.sha });
  return { request, advanced: false, idempotent: false };
}

/** Record an owner-approval ledger row when the existing spec gate path is used. */
export function recordOwnerApprovalFromExistingGate(input: {
  floorId: string;
  actor: Actor;
  note?: string;
}): OwnerApprovalRequest | null {
  const floor = getFloor(input.floorId);
  if (!floor) return null;
  const request = ensureOwnerApprovalRequest(floor) ?? currentOwnerApproval(floor.id);
  if (!request) return syncOwnerApprovalFromGate(floor.id);
  if (request.status === "approved") return request;
  if (input.actor.type !== "human" || input.actor.id !== OWNER_SUBJECT) {
    return syncOwnerApprovalFromGate(floor.id);
  }
  const note = clipNote(input.note);
  const next = replaceRequest({
    ...request,
    status: "approved",
    decidedAt: Date.now(),
    decidedBy: input.actor.id,
    decision: "approve",
    ...(note ? { note } : {}),
  });
  const already = readEntries(floor.id).some((e) => {
    const data = e.data as { requestId?: string; decision?: string } | undefined;
    return e.kind === "owner_approval" && data?.requestId === next.id && data.decision === "approve";
  });
  if (!already) {
    const { resolveApprovalSha } = require("./spec_review") as typeof import("./spec_review");
    const resolved = resolveApprovalSha(next, floor);
    writeDecisionLedger({
      request: { ...next, commitSha: resolved.sha },
      actor: input.actor,
      decision: "approve",
      note,
      sha: resolved.sha,
    });
  }
  return next;
}

const specCards = new Map<string, string>();

/**
 * MCP/operator request: create a pending owner-approval card. Never approves.
 * The owner decides the card in the Home Base app.
 */
export function requestSpecApprovalCard(input: {
  floorId: string;
  note?: string;
}): { ok: true; approvalId: string; floorId: string; stage: string; kind: "factory_spec_approve" } {
  const floor = getFloor(String(input.floorId || "").trim());
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  if (floor.stage !== "spec1") throw new HttpError(409, "floor is not on the spec gate stage");
  if (specSigned(floor.id)) throw new HttpError(409, "spec already approved");
  const request = ensureOwnerApprovalRequest(floor);
  if (!request) throw new HttpError(409, "spec approval is not waiting");
  if (!request.requester || request.requester === "floor") {
    replaceRequest({ ...request, requester: "operator" });
  }
  const existingId = specCards.get(floor.id);
  if (existingId) {
    return {
      ok: true,
      approvalId: existingId,
      floorId: floor.id,
      stage: floor.stage,
      kind: "factory_spec_approve",
    };
  }
  const note = clipNote(input.note);
  const { enqueueOwnerDecisionCard } = require("../approvals") as typeof import("../approvals");
  const approvalId = enqueueOwnerDecisionCard({
    kind: "factory_spec_approve",
    tool: "homebase_factory_spec_approval_request",
    detail: `Spec approval for floor ${floor.id}${note ? `: ${note}` : ""}`,
    specFloor: floor.id,
    requestId: request.id,
    onResolve: (allow, sha) => {
      specCards.delete(floor.id);
      applySpecApprovalCardDecision(floor.id, request.id, allow, note, sha);
    },
  });
  specCards.set(floor.id, approvalId);
  return {
    ok: true,
    approvalId,
    floorId: floor.id,
    stage: floor.stage,
    kind: "factory_spec_approve",
  };
}

/** Card decisions are synchronous so the app approve handler can read the new gate state. */
/** Refuse a card decision that does not carry the SHA the owner was shown. */
export function assertSpecCardSha(floorId: string, rawSha: unknown): string {
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const { assertShownSpecSha } = require("./spec_review") as typeof import("./spec_review");
  return assertShownSpecSha(floor, rawSha);
}

/** Card decisions are synchronous so the app approve handler can read the new gate state. */
export function applySpecApprovalCardDecision(
  floorId: string,
  requestId: string,
  allow: boolean,
  note: string,
  sha?: string,
): void {
  const owner = { type: "human" as const, id: OWNER_SUBJECT };
  const existing = getOwnerApprovalRequest(requestId);
  if (!existing || existing.status === "approved") return;
  const shown = assertSpecCardSha(floorId, sha);
  if (allow) {
    if (!specSigned(floorId)) {
      const { approveDanGate } = require("./lifecycle") as typeof import("./lifecycle");
      approveDanGate({ floorId, gate: "spec", actor: owner });
    }
    const request = replaceRequest({
      ...existing,
      status: "approved",
      decidedAt: Date.now(),
      decidedBy: owner.id,
      decision: "approve",
      ...(note ? { note } : {}),
    });
    writeDecisionLedger({
      request: { ...request, commitSha: shown },
      actor: owner,
      decision: "approve",
      note,
      sha: shown,
    });
    void import("./driver").then(({ driveFloor }) => driveFloor(floorId, "approve", owner));
    return;
  }
  // Decline leaves the spec gate unsigned and does not add a ledger row.
  replaceRequest({
    ...existing,
    status: "rejected",
    decidedAt: Date.now(),
    decidedBy: owner.id,
    decision: "reject",
    ...(note ? { note } : {}),
  });
}

export function _resetOwnerApprovalsForTests(): void {
  specCards.clear();
  writeStore(emptyStore());
}

{
  const { setApprovalShaGuard } = require("../approvals") as typeof import("../approvals");
  setApprovalShaGuard((card, sha) => {
    if (card.kind !== "factory_spec_approve") return null;
    try {
      card.decisionSha = assertSpecCardSha(String(card.specFloor || ""), sha);
      return null;
    } catch (err) {
      const detail = err && typeof err === "object" && "detail" in err ? (err as { detail: unknown }).detail : null;
      if (detail && typeof detail === "object" && detail && "code" in detail) {
        return String((detail as { code: unknown }).code);
      }
      return "spec_sha_required";
    }
  });
}
