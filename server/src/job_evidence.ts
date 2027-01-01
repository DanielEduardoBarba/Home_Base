/**
 * Read-only job evidence files for a registered project.
 * Scope is the project's declared evidence path, the per-job folder
 * `.homebase/jobs/<jobId>/`, and factory reports under `docs/factory/`.
 * Callers may select `docs/factory` or this job's `.homebase/jobs/<jobId>`
 * folder with `root`. Omitting `root` keeps the previous first-existing-root
 * lookup. Unknown `root` values are refused.
 *
 * Job ids must match the real cursor-job format before any path join.
 * Evidence roots and every path component are checked with lstat: a symlink
 * evidence folder (for example one pointing at the project root) is refused,
 * and symlink files or directories are never listed or read. Regular files
 * with more than one hard link are omitted from listings and refused on read.
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadProjects, type Project } from "./config";
import { getCursorJob, isCursorJobId } from "./cursor_jobs";
import { redactSecrets } from "./redact";

export const JOB_EVIDENCE_DEFAULT_BYTES = 64_000;
export const JOB_EVIDENCE_MAX_BYTES = 256_000;
export const JOB_EVIDENCE_BASE64_MAX_BYTES = 8_192;

export type JobEvidenceFile = {
  path: string;
  bytes: number;
  text: boolean;
};

export type JobEvidenceListResult = {
  ok: true;
  projectId: string;
  jobId: string;
  root: string;
  files: JobEvidenceFile[];
};

export type JobEvidenceReadResult = {
  ok: true;
  projectId: string;
  jobId: string;
  path: string;
  offset: number;
  limit: number;
  bytes: number;
  truncated: boolean;
  encoding: "utf8" | "base64";
  text?: string;
  base64?: string;
  redacted: true;
};

export type JobEvidenceError = { ok: false; error: string; code: string };

function fail(error: string, code: string): JobEvidenceError {
  return { ok: false, error, code };
}

function projectRoot(project: Project): string {
  return resolve(project.path);
}

function declaredEvidencePath(project: Project): string | null {
  const raw = String(project.evidencePath || "").trim();
  if (!raw) return null;
  if (isAbsolute(raw) || raw.includes("\0") || raw.split(/[\\/]/).includes("..")) {
    return null;
  }
  return raw;
}

/** Evidence roots that this job may read, relative to the project. */
export function jobEvidenceRoots(project: Project, jobId: string): string[] {
  if (!isCursorJobId(jobId)) return [];
  const roots: string[] = [];
  const declared = declaredEvidencePath(project);
  if (declared) roots.push(declared);
  roots.push(join(".homebase", "jobs", jobId));
  roots.push(join("docs", "factory"));
  return [...new Set(roots)];
}

class EvidencePathError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

function insideRoot(realRoot: string, candidate: string): boolean {
  return candidate === realRoot || candidate.startsWith(realRoot + sep);
}

/**
 * Walk every component from `baseAbs` to `targetAbs` with lstat.
 * Any symlink is refused — including a symlink that would stay inside the root.
 */
function assertNoSymlinkComponents(baseAbs: string, targetAbs: string): void {
  const rel = relative(baseAbs, targetAbs);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new EvidencePathError("path escapes evidence root", "path_escape");
  }
  if (!rel) {
    const st = lstatSync(baseAbs);
    if (st.isSymbolicLink()) {
      throw new EvidencePathError("symlink refused", "symlink_refused");
    }
    return;
  }
  let cur = baseAbs;
  for (const part of rel.split(sep)) {
    if (!part || part === ".") continue;
    if (part === "..") {
      throw new EvidencePathError("path traversal refused", "path_escape");
    }
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      throw new EvidencePathError("path not found", "not_found");
    }
    if (st.isSymbolicLink()) {
      throw new EvidencePathError("symlink refused", "symlink_refused");
    }
  }
}

function confineUnder(rootAbs: string, candidateAbs: string): string {
  if (!existsSync(rootAbs)) {
    throw new EvidencePathError("evidence directory not found", "not_found");
  }
  const rootStat = lstatSync(rootAbs);
  if (rootStat.isSymbolicLink()) {
    throw new EvidencePathError(
      "evidence root is a symlink",
      "evidence_root_symlink",
    );
  }
  const realRoot = realpathSync(rootAbs);
  if (!existsSync(candidateAbs)) {
    throw new EvidencePathError("path not found", "not_found");
  }
  assertNoSymlinkComponents(rootAbs, candidateAbs);
  const real = realpathSync(candidateAbs);
  if (!insideRoot(realRoot, real)) {
    throw new EvidencePathError("path escapes evidence root", "path_escape");
  }
  return real;
}

type RootInspect =
  | { kind: "missing" }
  | { kind: "ok"; rel: string; abs: string }
  | { kind: "error"; error: JobEvidenceError };

function inspectEvidenceRoot(projectAbs: string, rel: string): RootInspect {
  const abs = resolve(projectAbs, rel);
  const relCheck = relative(projectAbs, abs);
  if (relCheck.startsWith("..") || isAbsolute(relCheck)) {
    return { kind: "error", error: fail("evidence root escapes project", "path_escape") };
  }
  if (!existsSync(abs)) return { kind: "missing" };

  try {
    const projectReal = realpathSync(projectAbs);
    // Refuse a symlink anywhere from the project root down to the evidence folder.
    assertNoSymlinkComponents(projectAbs, abs);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      return {
        kind: "error",
        error: fail("evidence root is a symlink", "evidence_root_symlink"),
      };
    }
    if (!st.isDirectory()) return { kind: "missing" };
    const real = realpathSync(abs);
    if (!insideRoot(projectReal, real)) {
      return {
        kind: "error",
        error: fail("evidence root is a symlink", "evidence_root_symlink"),
      };
    }
    // realpath must be the expected directory, not a resolved symlink elsewhere.
    const lexical = resolve(projectReal, rel);
    let expectedReal = lexical;
    try {
      expectedReal = realpathSync(lexical);
    } catch {
      expectedReal = lexical;
    }
    if (real !== expectedReal) {
      return {
        kind: "error",
        error: fail("evidence root is a symlink", "evidence_root_symlink"),
      };
    }
    return { kind: "ok", rel, abs: real };
  } catch (e) {
    if (e instanceof EvidencePathError) {
      const code = e.code === "symlink_refused" ? "evidence_root_symlink" : e.code;
      return { kind: "error", error: fail(e.message === "symlink refused" ? "evidence root is a symlink" : e.message, code) };
    }
    return { kind: "missing" };
  }
}

export function jobEvidenceFolderRel(jobId: string): string {
  return join(".homebase", "jobs", jobId);
}

function normalizeEvidenceRootArg(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+$/g, "");
}

function allowedSelectableRoots(jobId: string): string[] {
  return ["docs/factory", jobEvidenceFolderRel(jobId).split(sep).join("/")];
}

function resolveEvidenceRoot(
  project: Project,
  jobId: string,
  rootArg?: string,
): { rel: string; abs: string } | JobEvidenceError {
  const root = projectRoot(project);
  if (!existsSync(root)) return fail("project path does not exist", "project_missing");

  const requested = normalizeEvidenceRootArg(String(rootArg || ""));
  if (requested) {
    if (isAbsolute(requested) || requested.includes("\0") || requested.split("/").includes("..")) {
      return fail("evidence root is not allowed", "unknown_root");
    }
    const allowed = allowedSelectableRoots(jobId);
    if (!allowed.includes(requested)) {
      return fail(
        `unknown evidence root "${requested}"; allowed roots are docs/factory and ${allowed[1]}`,
        "unknown_root",
      );
    }
    const inspected = inspectEvidenceRoot(root, requested);
    if (inspected.kind === "ok") return { rel: inspected.rel, abs: inspected.abs };
    if (inspected.kind === "error") return inspected.error;
    return fail("evidence directory not found", "not_found");
  }

  for (const rel of jobEvidenceRoots(project, jobId)) {
    const inspected = inspectEvidenceRoot(root, rel);
    if (inspected.kind === "ok") return { rel: inspected.rel, abs: inspected.abs };
    if (inspected.kind === "error") return inspected.error;
  }
  const fallbackRel = declaredEvidencePath(project) || join(".homebase", "jobs", jobId);
  const fallbackAbs = resolve(root, fallbackRel);
  return { rel: fallbackRel, abs: fallbackAbs };
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  const text = buf.subarray(0, n).toString("utf8");
  return text.includes("\uFFFD");
}

function walkFiles(dir: string, root: string, out: JobEvidenceFile[], depth: number): void {
  if (depth > 8 || out.length >= 200) return;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names.sort()) {
    if (name === "." || name === "..") continue;
    const abs = join(dir, name);
    let st;
    try {
      st = lstatSync(abs);
    } catch {
      continue;
    }
    // Refuse symlink entries: do not follow them into listings.
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walkFiles(abs, root, out, depth + 1);
      continue;
    }
    if (!st.isFile()) continue;
    // A hard link can point at another project file that lives outside evidence.
    if (st.nlink > 1) continue;
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      continue;
    }
    if (!insideRoot(root, real)) continue;
    let text = true;
    try {
      text = !looksBinary(readFileSync(abs).subarray(0, 8000));
    } catch {
      text = false;
    }
    out.push({
      path: relative(root, abs).split(sep).join("/"),
      bytes: st.size,
      text,
    });
  }
}

function authorizeJob(projectId: string, jobId: string): { project: Project; jobId: string } | JobEvidenceError {
  const pid = String(projectId || "").trim();
  const jid = String(jobId || "").trim();
  if (!pid) return fail("projectId required", "project_required");
  if (!jid) return fail("jobId required", "invalid_job_id");
  // Validate the real job-id format BEFORE any path join.
  if (!isCursorJobId(jid)) return fail("invalid jobId", "invalid_job_id");
  const project = loadProjects().get(pid);
  if (!project) return fail("project not found", "project_not_found");
  const job = getCursorJob(jid);
  if (!job) return fail("job not found", "job_not_found");
  if (job.projectId !== pid) return fail("job does not belong to this project", "job_project_mismatch");
  return { project, jobId: jid };
}

export function listJobEvidence(opts: {
  projectId: string;
  jobId: string;
  root?: string;
}): JobEvidenceListResult | JobEvidenceError {
  const auth = authorizeJob(opts.projectId, opts.jobId);
  if ("error" in auth) return auth;
  const resolved = resolveEvidenceRoot(auth.project, auth.jobId, opts.root);
  if ("error" in resolved) return resolved;
  const files: JobEvidenceFile[] = [];
  if (existsSync(resolved.abs)) {
    try {
      const st = lstatSync(resolved.abs);
      if (st.isSymbolicLink()) {
        return fail("evidence root is a symlink", "evidence_root_symlink");
      }
      const realRoot = realpathSync(resolved.abs);
      walkFiles(realRoot, realRoot, files, 0);
    } catch (e) {
      if (e instanceof EvidencePathError) return fail(e.message, e.code);
      return fail(e instanceof Error ? e.message : String(e), "read_failed");
    }
  }
  return {
    ok: true,
    projectId: auth.project.id,
    jobId: auth.jobId,
    root: resolved.rel.split(sep).join("/"),
    files,
  };
}

export function readJobEvidence(opts: {
  projectId: string;
  jobId: string;
  path?: string;
  root?: string;
  offset?: number;
  limit?: number;
  maxBytes?: number;
  encoding?: string;
}): JobEvidenceListResult | JobEvidenceReadResult | JobEvidenceError {
  const relPath = String(opts.path || "").trim();
  if (!relPath) return listJobEvidence(opts);

  const auth = authorizeJob(opts.projectId, opts.jobId);
  if ("error" in auth) return auth;

  if (relPath.includes("\0")) return fail("invalid path", "invalid_path");
  if (isAbsolute(relPath)) return fail("absolute paths are refused", "path_escape");
  if (relPath.split(/[\\/]/).includes("..")) return fail("path traversal refused", "path_escape");

  const resolved = resolveEvidenceRoot(auth.project, auth.jobId, opts.root);
  if ("error" in resolved) return resolved;
  if (!existsSync(resolved.abs)) return fail("evidence directory not found", "not_found");

  const candidate = resolve(resolved.abs, relPath);
  const rel = relative(resolved.abs, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) return fail("path escapes evidence root", "path_escape");

  let realFile: string;
  try {
    realFile = confineUnder(resolved.abs, candidate);
  } catch (e) {
    if (e instanceof EvidencePathError) return fail(e.message, e.code);
    return fail(e instanceof Error ? e.message : String(e), "read_failed");
  }

  let st;
  try {
    st = lstatSync(realFile);
  } catch {
    return fail("file not found", "not_found");
  }
  if (st.isSymbolicLink()) return fail("symlink refused", "symlink_refused");
  if (!st.isFile()) return fail("not a regular file", "not_a_file");
  if (st.nlink > 1) return fail("hard link refused", "hardlink_refused");

  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const cap = Math.min(
    JOB_EVIDENCE_MAX_BYTES,
    Math.max(1, Math.floor(Number(opts.maxBytes ?? opts.limit) || JOB_EVIDENCE_DEFAULT_BYTES)),
  );
  const limit = Math.min(
    cap,
    Math.max(1, Math.floor(Number(opts.limit) || cap)),
  );

  const buf = readFileSync(realFile);
  const slice = buf.subarray(offset, offset + limit);
  const binary = looksBinary(buf);
  const wantBase64 = String(opts.encoding || "").toLowerCase() === "base64";

  if (binary && !wantBase64) {
    return fail("binary files are refused; pass encoding=base64 for a short prefix", "binary_refused");
  }
  if (binary && wantBase64) {
    const limited = slice.subarray(0, JOB_EVIDENCE_BASE64_MAX_BYTES);
    return {
      ok: true,
      projectId: auth.project.id,
      jobId: auth.jobId,
      path: relPath.split(sep).join("/"),
      offset,
      limit: limited.length,
      bytes: st.size,
      truncated: offset + limited.length < st.size,
      encoding: "base64",
      base64: limited.toString("base64"),
      redacted: true,
    };
  }

  const text = redactSecrets(slice.toString("utf8"));
  return {
    ok: true,
    projectId: auth.project.id,
    jobId: auth.jobId,
    path: relPath.split(sep).join("/"),
    offset,
    limit,
    bytes: st.size,
    truncated: offset + slice.length < st.size,
    encoding: "utf8",
    text,
    redacted: true,
  };
}
