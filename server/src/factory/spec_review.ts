/**
 * Read-only spec.md at a commit SHA for owner spec review.
 * The path is fixed. Callers cannot point this at another file.
 */
import { spawnSync } from "node:child_process";
import { HttpError } from "../auth";
import { loadProjects } from "../config";
import { logError } from "../console_log";
import { getFloor, type Floor } from "./floors";
import { readEntries } from "./ledger";
import { stageEvidenceFor } from "./operator";
import {
  getOwnerApprovalRequest,
  persistOwnerApprovalSha,
  type OwnerApprovalRequest,
} from "./owner_approval";

export const SPEC_MD_PATH = "docs/factory/spec.md";

const SHA_RE = /^[0-9a-f]{7,40}$/;
const FULL_SHA_RE = /^[0-9a-f]{40}$/;

export type ShaSource = "request" | "spec_gate" | "workspace_head";

export type OwnerApprovalDetail = {
  request: OwnerApprovalRequest;
  stage: string;
  floorId: string;
  requester: string;
  sha: string;
  shaSource: ShaSource;
  specPath: typeof SPEC_MD_PATH;
  spec: string;
};

function git(repo: string, args: string[]): { ok: boolean; stdout: Buffer; stderr: string } {
  const result = spawnSync("git", ["-C", repo, "-c", "core.fsmonitor=", ...args], {
    encoding: "buffer",
    timeout: 8000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return {
    ok: result.status === 0,
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || ""),
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : String(result.stderr || ""),
  };
}

export function floorRepoPath(floor: Floor): string {
  const projectId = String(floor.workspaceProjectId || "").trim();
  if (!projectId) throw new HttpError(409, "floor has no workspace repo");
  const path = String(loadProjects().get(projectId)?.path || "").trim();
  if (!path) throw new HttpError(409, "floor has no workspace repo");
  return path;
}

export function assertSafeSpecPath(raw: unknown): typeof SPEC_MD_PATH {
  if (raw == null || String(raw).trim() === "") return SPEC_MD_PATH;
  const path = String(raw).trim();
  if (path !== SPEC_MD_PATH) {
    throw new HttpError(400, "spec path is not allowed");
  }
  if (path.includes("..") || path.includes("\\") || path.startsWith("/")) {
    throw new HttpError(400, "spec path is not allowed");
  }
  return SPEC_MD_PATH;
}

export function resolveSpecSha(repo: string, raw: unknown): string {
  const requested = String(raw ?? "").trim().toLowerCase();
  const token = requested || "HEAD";
  if (requested) {
    if (requested.includes("..") || requested.includes("/") || requested.includes("\\") || requested.includes(":")) {
      throw new HttpError(400, "commit SHA is not valid");
    }
    if (!SHA_RE.test(requested)) {
      throw new HttpError(400, "commitSha must be a 7–40 character git SHA");
    }
  }
  const parsed = git(repo, ["rev-parse", "--verify", `${token}^{commit}`]);
  const full = parsed.stdout.toString("utf8").trim().toLowerCase();
  if (!parsed.ok || !FULL_SHA_RE.test(full)) {
    throw new HttpError(404, requested ? `commit ${requested} was not found` : "workspace HEAD was not found");
  }
  return full;
}

export function readSpecMdAtSha(repo: string, sha: string): string {
  const blob = git(repo, ["cat-file", "-p", `${sha}:${SPEC_MD_PATH}`]);
  if (!blob.ok) {
    throw new HttpError(404, "spec.md was not found at that commit");
  }
  const content = blob.stdout.toString("utf8");
  if (!content) {
    throw new HttpError(404, "spec.md was not found at that commit");
  }
  return content;
}

function fullSha(repo: string, raw: string): string | null {
  const token = String(raw || "").trim().toLowerCase();
  if (!SHA_RE.test(token)) return null;
  try {
    return resolveSpecSha(repo, token);
  } catch {
    return FULL_SHA_RE.test(token) ? token : null;
  }
}

/**
 * The spec gate commit is the latest spec1 stage-evidence SHA.
 * Ledger rows for spec1 that carry a commit ref are the fallback record.
 */
export function floorSpecGateCommit(floor: Floor): string | null {
  let repo = "";
  try {
    repo = floorRepoPath(floor);
  } catch {
    repo = "";
  }
  const evidence = stageEvidenceFor(floor.id)
    .filter((row) => row.stage === "spec1")
    .at(-1);
  if (evidence?.commitSha) {
    const sha = repo ? fullSha(repo, evidence.commitSha) : String(evidence.commitSha).toLowerCase();
    if (sha && FULL_SHA_RE.test(sha)) return sha;
  }
  for (const entry of [...readEntries(floor.id)].reverse()) {
    if (entry.stage !== "spec1") continue;
    const data = entry.data as { commitSha?: string; action?: string } | undefined;
    const fromData = String(data?.commitSha || "").trim();
    const fromEvidence = (entry.evidence || []).find((row) => row.type === "commit")?.ref || "";
    const raw = fromData || fromEvidence;
    if (!raw) continue;
    const sha = repo ? fullSha(repo, raw) : raw.toLowerCase();
    if (sha && FULL_SHA_RE.test(sha)) return sha;
  }
  return null;
}

export function captureSpecCommit(
  floor: Floor,
  requestId?: string,
): { sha: string; specPath: typeof SPEC_MD_PATH; source: ShaSource } | null {
  const gate = floorSpecGateCommit(floor);
  if (gate) return { sha: gate, specPath: SPEC_MD_PATH, source: "spec_gate" };
  try {
    const repo = floorRepoPath(floor);
    return { sha: resolveSpecSha(repo, ""), specPath: SPEC_MD_PATH, source: "workspace_head" };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const request = String(requestId || "").trim();
    const message = request
      ? `factory ${floor.id}: capture spec commit failed for request ${request}: ${detail}`
      : `factory ${floor.id}: capture spec commit failed: ${detail}`;
    logError(message, "factory");
    return null;
  }
}

/**
 * Every path that signs the spec gate must present the SHA the owner was shown.
 * Missing SHA is spec_sha_required. A different SHA is spec_changed.
 */
export function assertShownSpecSha(floor: Floor, rawSha: unknown): string {
  const shown = String(rawSha ?? "").trim().toLowerCase();
  if (!shown) {
    throw new HttpError(409, { message: "spec sha required", code: "spec_sha_required" });
  }
  const { currentOwnerApproval, ensureOwnerApprovalRequest } = require("./owner_approval") as typeof import("./owner_approval");
  const request = currentOwnerApproval(floor.id) ?? ensureOwnerApprovalRequest(floor);
  if (!request) throw new HttpError(409, "spec approval is not waiting");
  const resolved = resolveApprovalSha(request, floor);
  if (shown !== resolved.sha) {
    throw new HttpError(409, { message: "spec changed", code: "spec_changed" });
  }
  return resolved.sha;
}

export function resolveApprovalSha(
  request: OwnerApprovalRequest,
  floor: Floor,
): { sha: string; source: ShaSource } {
  const repo = floorRepoPath(floor);
  const stored = String(request.commitSha || "").trim().toLowerCase();
  // Rejected and approved rows keep the SHA they were decided against.
  // Pending rows pinned only to workspace HEAD still fall through so a later
  // spec-gate commit can replace that placeholder.
  const decided = request.status === "rejected" || request.status === "approved";
  if (stored && (decided || request.shaSource !== "workspace_head")) {
    const sha = fullSha(repo, stored);
    if (sha) {
      const source =
        request.shaSource === "spec_gate" || request.shaSource === "workspace_head" || request.shaSource === "request"
          ? request.shaSource
          : "request";
      return { sha, source };
    }
  }
  const gate = floorSpecGateCommit(floor);
  if (gate) {
    if (request.status === "pending") persistOwnerApprovalSha(request.id, gate, "spec_gate");
    return { sha: gate, source: "spec_gate" };
  }
  if (stored) {
    const sha = fullSha(repo, stored);
    if (sha) return { sha, source: request.shaSource || "request" };
  }
  return { sha: resolveSpecSha(repo, ""), source: "workspace_head" };
}

export function ownerApprovalDetail(
  requestId: string,
  opts?: { sha?: unknown; path?: unknown },
): OwnerApprovalDetail {
  const request = getOwnerApprovalRequest(requestId);
  if (!request) throw new HttpError(404, "owner approval request not found");
  const floor = getFloor(request.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertSafeSpecPath(opts?.path);
  const repo = floorRepoPath(floor);
  const resolved = resolveApprovalSha(request, floor);
  const queried = String(opts?.sha ?? "").trim().toLowerCase();
  if (queried) {
    if (!SHA_RE.test(queried) || queried.includes("..") || queried.includes("/") || queried.includes(":")) {
      throw new HttpError(400, "commit SHA is not valid");
    }
    const full = resolveSpecSha(repo, queried);
    if (full !== resolved.sha) {
      throw new HttpError(409, { message: "spec SHA does not match the approval record", code: "spec_changed" });
    }
  }
  const spec = readSpecMdAtSha(repo, resolved.sha);
  const requester = String(request.requester || "floor").trim() || "floor";
  const fresh = getOwnerApprovalRequest(requestId) || request;
  return {
    request: { ...fresh, requester, commitSha: resolved.sha, specPath: SPEC_MD_PATH, shaSource: resolved.source },
    stage: request.stage,
    floorId: request.floorId,
    requester,
    sha: resolved.sha,
    shaSource: resolved.source,
    specPath: SPEC_MD_PATH,
    spec,
  };
}
