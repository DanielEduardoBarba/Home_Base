/**
 * Stored Code Quality reviews and the Build / QA / Release gate.
 * The promoted commit is the sign-off's explicit sha or branch tip, never HEAD.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs, loadProjects, projectsListError } from "../config";
import { runOperatorCmd } from "../operator_git_env";
import { BASE_PROTECTED as BASE_PROTECTED_NAMES } from "../protected_branches";
import type { Floor } from "./floors";
import { readFloorList } from "./floors";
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

export type RepoBinding =
  | { kind: "unbound" }
  | { kind: "bound"; floors: Floor[] }
  | { kind: "unresolved"; reason: string };

function sameStoredPath(stored: string, repoPath: string): boolean {
  return resolve(stored) === resolve(repoPath);
}

/** Server path only. A symlink is unresolved: the worker can retarget it. */
function resolveStoredPath(path: string): { ok: true; real: string } | { ok: false; reason: string } {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return { ok: false, reason: "floor project path is a symlink" };
    if (!st.isDirectory()) return { ok: false, reason: "floor project path is not a directory" };
    return { ok: true, real: realpathSync(path) };
  } catch {
    return { ok: false, reason: "floor project path cannot be resolved" };
  }
}

function gitCommonDir(cwd: string): string | null {
  const ran = runOperatorCmd("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd,
    timeoutMs: 5_000,
  });
  if (ran.code !== 0) return null;
  const dir = String(ran.stdout || "").trim();
  if (!dir || dir.includes("\n") || dir.startsWith("-")) return null;
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}

/** A worktree shares the floor checkout's refs when both resolve to the same git common dir. */
function sharesFloorRefs(repoPath: string, floorReal: string): boolean {
  const repoGit = gitCommonDir(repoPath);
  if (!repoGit) return false;
  try {
    if (realpathSync(join(floorReal, ".git")) === repoGit) return true;
  } catch {
    /* the floor checkout may itself be a worktree */
  }
  const floorGit = gitCommonDir(floorReal);
  return Boolean(floorGit) && floorGit === repoGit;
}

/**
 * Binding comes from floor records and the server project path.
 * A checkout that shares a floor repo's git common dir is the same ref store
 * (the checkout itself, or a worktree of it) and is bound.
 * Remotes, branch config, and a symlink used as the project path are not a binding.
 * No floor record for this project id or path means the repo is not a Factory repo.
 * A floor that references it, with a path that cannot be resolved, is a refusal.
 */
export function classifyRepoBinding(projectId: string, repoPath: string): RepoBinding {
  const listed = readFloorList();
  if (!listed.ok) return { kind: "unresolved", reason: listed.reason };
  const unread = projectsListError();
  if (unread) return { kind: "unresolved", reason: unread };
  let projects: ReturnType<typeof loadProjects>;
  try {
    projects = loadProjects();
  } catch {
    return { kind: "unresolved", reason: "project list is unreadable" };
  }
  const id = String(projectId || "").trim();
  const repoResolved = resolveStoredPath(repoPath);
  const bound: Floor[] = [];
  for (const floor of listed.floors) {
    const pid = String(floor.workspaceProjectId || "").trim();
    if (!pid) continue;
    const stored = String(projects.get(pid)?.path || "").trim();
    const referencesId = Boolean(id) && pid === id;
    const referencesPath = Boolean(stored) && sameStoredPath(stored, repoPath);
    const storedResolved = stored ? resolveStoredPath(stored) : null;
    const sameTree = Boolean(
      storedResolved?.ok && repoResolved.ok && storedResolved.real === repoResolved.real,
    );
    const sharedRefs = Boolean(storedResolved?.ok && !sameTree && sharesFloorRefs(repoPath, storedResolved.real));
    if (!referencesId && !referencesPath && !sameTree && !sharedRefs) continue;
    if (!stored) return { kind: "unresolved", reason: "floor project path is missing" };
    if (!storedResolved || !storedResolved.ok) {
      return { kind: "unresolved", reason: storedResolved?.reason || "floor project path cannot be resolved" };
    }
    if (!repoResolved.ok) return { kind: "unresolved", reason: repoResolved.reason };
    if (!sameTree && !sharedRefs) {
      return { kind: "unresolved", reason: "floor project path does not match this checkout" };
    }
    bound.push(floor);
  }
  if (!bound.length) return { kind: "unbound" };
  return { kind: "bound", floors: bound };
}

/** Branch names stored on gated sign-offs. Those refs are the promote targets. */
export function signedPromoteBranches(floors: Floor[]): Set<string> {
  const names = new Set<string>();
  for (const floor of floors) {
    for (const entry of readEntries(floor.id)) {
      if (entry.kind !== "signoff") continue;
      if (!entry.stage || !GATED_STAGES.has(entry.stage)) continue;
      const branch = String((entry.data as { branch?: string } | undefined)?.branch || "").trim();
      if (!branch || branch.toLowerCase() === "head") continue;
      names.add(branch);
    }
  }
  return names;
}

const BASE_PROTECTED = new Set<string>(BASE_PROTECTED_NAMES.map((name) => name.toLowerCase()));

function promoteDeclared(floor: Floor): boolean {
  return typeof floor.promoteBranch === "string";
}

/**
 * A floor written before 1.29.15 has no promoteBranch field. Its repo cannot
 * tell a feature branch from a promote branch, so every branch is unclassified.
 */
function branchClass(binding: RepoBinding, branch: string): "promote" | "feature" | "unclassified" {
  if (binding.kind !== "bound") return "feature";
  const name = String(branch || "").trim();
  if (!name || name.toLowerCase() === "head") return "unclassified";
  if (binding.floors.some((floor) => !promoteDeclared(floor))) return "unclassified";
  if (signedPromoteBranches(binding.floors).has(name) || BASE_PROTECTED.has(name.toLowerCase())) return "promote";
  if (binding.floors.some((floor) => floor.promoteBranch === name)) return "promote";
  return "feature";
}

/** Promote targets, and unclassified branches on a legacy floor, are writes the gate must see. */
export function branchIsPromote(binding: RepoBinding, branch: string): boolean {
  return branchClass(binding, branch) !== "feature";
}

function branchOfRef(ref: string): string {
  const name = String(ref || "").trim();
  return name.startsWith("refs/heads/") ? name.slice("refs/heads/".length) : name;
}

/**
 * The floor that declared this branch owns it. A floor whose gated sign-off
 * named the branch owns it too. Another floor's CLEAN sign-off does not.
 */
function ownersOf(floors: Floor[], branch: string): Floor[] {
  const seen = new Set<string>();
  const out: Floor[] = [];
  const add = (floor: Floor) => {
    if (seen.has(floor.id)) return;
    seen.add(floor.id);
    out.push(floor);
  };
  for (const floor of floors) {
    if (floor.promoteBranch && floor.promoteBranch === branch) add(floor);
  }
  for (const floor of floors) {
    const named = readEntries(floor.id).some((entry) => {
      if (entry.kind !== "signoff") return false;
      if (!entry.stage || !GATED_STAGES.has(entry.stage)) return false;
      const branchName = String((entry.data as { branch?: string } | undefined)?.branch || "").trim();
      return branchName === branch;
    });
    if (named) add(floor);
  }
  return out;
}

/**
 * The sha is promotable only when every floor that owns this promote branch signed it.
 * The owner is the floor that declared the branch, and any floor whose gated sign-off named it.
 * A CLEAN sign-off on a different floor that did not declare or name the branch does not count.
 * A promote branch with no owning sign-off is refused.
 */
function assertOwnedSha(floors: Floor[], branch: string, sha: string): void {
  const owners = ownersOf(floors, branch);
  if (!owners.length) throw new HttpError(409, "no gated sign-off for this commit");
  for (const floor of owners) assertCommitPromotable(floor, sha);
}

/**
 * Gate one ref on an already-classified binding. The floor list is not read again.
 * `sha`, when passed, is the commit that will land. It is not re-read from the remote.
 * A branch that is not a promote target is not checked.
 */
export function assertRefPromotable(
  binding: RepoBinding,
  cwd: string,
  ref: string,
  sha?: string,
): { ok: true; sha: string } | { ok: false; error: string } {
  if (binding.kind === "unbound") return { ok: true, sha: sha || "" };
  if (binding.kind === "unresolved") return { ok: false, error: binding.reason };
  const branch = branchOfRef(ref);
  if (!branch || branch.toLowerCase() === "head") {
    return { ok: false, error: "explicit branch does not resolve" };
  }
  const kind = branchClass(binding, branch);
  if (kind === "unclassified") return { ok: false, error: "promote branch is not declared" };
  if (kind === "feature") return { ok: true, sha: sha || "" };
  let tip = String(sha || "").trim();
  if (!/^[0-9a-f]{40}$/.test(tip)) {
    const read = branchCommit(cwd, branch);
    if (!read) return { ok: false, error: "explicit branch does not resolve" };
    tip = read;
  }
  try {
    assertOwnedSha(binding.floors, branch, tip);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof HttpError ? err.message : "no gated sign-off for this commit",
    };
  }
  return { ok: true, sha: tip };
}
