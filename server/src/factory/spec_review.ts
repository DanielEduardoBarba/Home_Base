/**
 * Read-only spec.md at a commit SHA for owner spec review.
 * The path is fixed. Callers cannot point this at another file.
 */
import { spawnSync } from "node:child_process";
import { HttpError } from "../auth";
import { loadProjects } from "../config";
import { getFloor, type Floor } from "./floors";
import { getOwnerApprovalRequest, type OwnerApprovalRequest } from "./owner_approval";

export const SPEC_MD_PATH = "docs/factory/spec.md";

const SHA_RE = /^[0-9a-f]{7,40}$/;

export type OwnerApprovalDetail = {
  request: OwnerApprovalRequest;
  stage: string;
  floorId: string;
  requester: string;
  sha: string;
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
  if (!parsed.ok || !/^[0-9a-f]{40}$/.test(full)) {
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
  const sha = resolveSpecSha(repo, opts?.sha);
  const spec = readSpecMdAtSha(repo, sha);
  const requester = String(request.requester || "floor").trim() || "floor";
  return {
    request: { ...request, requester },
    stage: request.stage,
    floorId: request.floorId,
    requester,
    sha,
    specPath: SPEC_MD_PATH,
    spec,
  };
}
