/**
 * Stored Code Quality reviews and the Build / QA / Release gate.
 * The promoted commit is the sign-off's explicit sha or branch tip, never HEAD.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs, loadProjects } from "../config";
import type { Floor } from "./floors";
import { listFloors } from "./floors";
import { readEntries } from "./ledger";
import { noteCodeQualityModel, openHighBlocks, toolHighText } from "./code_quality_parse";
import {
  branchCommit,
  branchNameOk,
  commitObject,
  scanCommit,
  type QualityDeps,
  type QualityToolRun,
  type ScanResult,
  type ToolFinding,
} from "./code_quality_sandbox";

const GATED_STAGES = new Set(["build", "qa", "release"]);

export type StoredCodeQuality = {
  head: string;
  text: string;
  diff: string;
  model: string;
  blockedReason: string | null;
  findings: ToolFinding[];
  tools: QualityToolRun[];
};

type ReviewBook = { latest: string; reviews: Record<string, StoredCodeQuality> };

export function floorRepo(floor: { id: string; workspaceProjectId?: string }): string | null {
  const projectId = String(floor.workspaceProjectId || "").trim();
  if (!projectId) return null;
  try {
    const path = String(loadProjects().get(projectId)?.path || "").trim();
    return path || null;
  } catch {
    return null;
  }
}

function reviewFile(floorId: string): string {
  const id = String(floorId || "").trim();
  if (!/^fl_[a-f0-9]+$/.test(id)) throw new Error("invalid floor id");
  return join(RUNTIME_DIR, "factory", "code_quality", `${id}.json`);
}

function readBook(floorId: string): ReviewBook {
  let path: string;
  try {
    path = reviewFile(floorId);
  } catch {
    return { latest: "", reviews: {} };
  }
  if (!existsSync(path)) return { latest: "", reviews: {} };
  try {
    const row = JSON.parse(readFileSync(path, "utf8")) as ReviewBook;
    if (!row || typeof row.reviews !== "object" || !row.reviews) return { latest: "", reviews: {} };
    return { latest: String(row.latest || ""), reviews: row.reviews };
  } catch {
    return { latest: "", reviews: {} };
  }
}

function writeBook(floorId: string, book: ReviewBook): void {
  ensureRuntimeDirs();
  const path = reviewFile(floorId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(book), { mode: 0o600 });
}

function writeReview(floorId: string, row: StoredCodeQuality): void {
  const book = readBook(floorId);
  book.reviews[row.head] = row;
  book.latest = row.head;
  writeBook(floorId, book);
}

export function readCodeQualityReview(floorId: string, commit?: string): StoredCodeQuality | null {
  const book = readBook(floorId);
  const sha = commit || book.latest;
  if (!sha) return null;
  return book.reviews[sha] || null;
}

export function reviewBuildLoop(
  floor: Floor,
  input: { head: string; text: string; diff: string },
  deps?: QualityDeps,
): StoredCodeQuality {
  const choice = noteCodeQualityModel(floor.id, floor.settings);
  const head = String(input.head || "").trim();
  const repo = floorRepo(floor);
  const stored: StoredCodeQuality = {
    head,
    text: String(input.text || ""),
    diff: String(input.diff || ""),
    model: choice.model,
    blockedReason: null,
    findings: [],
    tools: [],
  };
  const valid = /^[0-9a-f]{40}$/.test(head);
  if (!valid || !repo) {
    stored.blockedReason = "no code quality review for this commit";
    if (valid) writeReview(floor.id, stored);
    return stored;
  }
  let scan: ScanResult;
  try {
    scan = scanCommit(repo, head, deps);
  } catch (err) {
    stored.blockedReason = err instanceof Error ? err.message : "code quality scan failed";
    try { writeReview(floor.id, stored); } catch { /* the gate stays closed */ }
    return stored;
  }
  if (scan.diff.trim()) stored.diff = scan.diff;
  stored.tools = scan.tools;
  stored.findings = scan.findings;
  stored.blockedReason = scan.blockedReason;
  writeReview(floor.id, stored);
  return stored;
}

/** The commit named by the sign-off. A branch is refs/heads/<name>, never HEAD. */
export function resolvePromotedCommit(
  floor: Floor,
  input: { commit?: string; branch?: string },
): { ok: true; sha: string; branch: string } | { ok: false; reason: string } {
  const repo = floorRepo(floor);
  if (!repo) return { ok: false, reason: "no code quality review for this commit" };
  const commit = String(input.commit || "").trim();
  const branch = String(input.branch || "").trim();
  if (commit && branch) return { ok: false, reason: "sign-off requires an explicit commit" };
  if (commit) {
    if (!/^[0-9a-f]{40}$/.test(commit)) return { ok: false, reason: "commit must be 40 lowercase hex characters" };
    if (!commitObject(repo, commit)) return { ok: false, reason: "promoted commit is not in the repository" };
    return { ok: true, sha: commit, branch: "" };
  }
  if (!branch || !branchNameOk(repo, branch)) return { ok: false, reason: "sign-off requires an explicit commit" };
  const sha = branchCommit(repo, branch);
  if (!sha) return { ok: false, reason: "explicit branch does not resolve" };
  return { ok: true, sha, branch };
}

/**
 * Build, QA, and Release. The sha is the commit being promoted.
 * Missing review, a different commit, a tool failure, or an open High all block.
 */
export function loadCodeQualityGate(floor: Floor, promoted: string): { blocked: boolean; reason: string } {
  if (!GATED_STAGES.has(floor.stage)) return { blocked: false, reason: "" };
  if (!/^[0-9a-f]{40}$/.test(promoted || "")) {
    return { blocked: true, reason: "sign-off requires an explicit commit" };
  }
  const stored = readCodeQualityReview(floor.id, promoted);
  if (!stored || stored.head !== promoted) {
    return { blocked: true, reason: "no code quality review for this commit" };
  }
  if (stored.blockedReason) return { blocked: true, reason: stored.blockedReason };
  if (!String(stored.text || "").trim()) return { blocked: true, reason: "no code quality review for this commit" };
  const model = openHighBlocks(stored.text, stored.diff);
  if (model.blocked) return { blocked: true, reason: model.reason };
  const toolText = toolHighText(stored.findings);
  if (toolText) {
    const tools = openHighBlocks(toolText, stored.diff);
    if (tools.blocked) return { blocked: true, reason: tools.reason };
  }
  return { blocked: false, reason: "" };
}

/**
 * A later promotion may act only on a sha that was signed off and stored CLEAN.
 * A branch tip that moved after the sign-off is a different sha and is refused.
 */
export function assertCommitPromotable(floor: Floor, sha: string): void {
  const signed = readEntries(floor.id).some((entry) => {
    if (entry.kind !== "signoff") return false;
    if (!entry.stage || !GATED_STAGES.has(entry.stage)) return false;
    const data = entry.data as { commit?: string } | undefined;
    if (data?.commit === sha) return true;
    return (entry.evidence || []).some((ev) => ev.type === "commit" && ev.ref === sha);
  });
  if (!signed) throw new HttpError(409, "no gated sign-off for this commit");
  const quality = loadCodeQualityGate({ ...floor, stage: "release" }, sha);
  if (quality.blocked) throw new HttpError(409, quality.reason || "code quality review required");
  const stored = readCodeQualityReview(floor.id, sha);
  const parsed = openHighBlocks(stored?.text || "", stored?.diff || "");
  if (parsed.verdict !== "CLEAN") throw new HttpError(409, "code quality review is not CLEAN");
}

/** The repo being pushed must have a floor whose sign-off and CLEAN review name this sha. */
export function assertRepoCommitPromotable(repo: string, sha: string): void {
  let root = "";
  try {
    root = realpathSync(repo);
  } catch {
    throw new HttpError(409, "no gated sign-off for this commit");
  }
  const floors = listFloors().filter((floor) => {
    const path = floorRepo(floor);
    if (!path) return false;
    try {
      return realpathSync(path) === root;
    } catch {
      return false;
    }
  });
  if (!floors.length) throw new HttpError(409, "no gated sign-off for this commit");
  let reason = "no gated sign-off for this commit";
  for (const floor of floors) {
    try {
      assertCommitPromotable(floor, sha);
      return;
    } catch (err) {
      reason = err instanceof HttpError ? err.message : reason;
    }
  }
  throw new HttpError(409, reason);
}
