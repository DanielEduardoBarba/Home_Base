/**
 * Read-only job evidence files for a registered project.
 * Scope is the project's declared evidence path, the per-job folder
 * `.homebase/jobs/<jobId>/`, and factory reports under `docs/factory/`.
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadProjects, type Project } from "./config";
import { getCursorJob } from "./cursor_jobs";
import { redactSecrets } from "./redact";

export const JOB_EVIDENCE_DEFAULT_BYTES = 64_000;
export const JOB_EVIDENCE_MAX_BYTES = 256_000;
export const JOB_EVIDENCE_BASE64_MAX_BYTES = 8_192;

const JOB_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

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

export type JobEvidenceError = { ok: false; error: string };

function fail(error: string): JobEvidenceError {
  return { ok: false, error };
}

function jobIdOk(jobId: string): boolean {
  return JOB_ID_RE.test(jobId);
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
  const roots: string[] = [];
  const declared = declaredEvidencePath(project);
  if (declared) roots.push(declared);
  roots.push(join(".homebase", "jobs", jobId));
  roots.push(join("docs", "factory"));
  return [...new Set(roots)];
}

function confineUnder(rootAbs: string, candidateAbs: string): string {
  const realRoot = realpathSync(rootAbs);
  let probe = candidateAbs;
  if (!existsSync(probe)) {
    throw new Error("path not found");
  }
  const st = lstatSync(probe);
  if (st.isSymbolicLink()) {
    const linked = realpathSync(probe);
    if (linked !== realRoot && !linked.startsWith(realRoot + sep)) {
      throw new Error("symlink escapes evidence root");
    }
    probe = linked;
  }
  const real = realpathSync(probe);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) {
    throw new Error("path escapes evidence root");
  }
  return real;
}

function resolveEvidenceRoot(project: Project, jobId: string): { rel: string; abs: string } | JobEvidenceError {
  const root = projectRoot(project);
  if (!existsSync(root)) return fail("project path does not exist");
  for (const rel of jobEvidenceRoots(project, jobId)) {
    const abs = resolve(root, rel);
    const relCheck = relative(root, abs);
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) continue;
    if (!existsSync(abs)) continue;
    try {
      const real = confineUnder(root, abs);
      if (!statSync(real).isDirectory()) continue;
      return { rel, abs: real };
    } catch {
      continue;
    }
  }
  // Canonical per-job folder even when it has not been created yet.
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
    if (st.isSymbolicLink()) {
      try {
        const real = realpathSync(abs);
        if (real !== root && !real.startsWith(root + sep)) continue;
        st = statSync(real);
        if (st.isDirectory()) {
          walkFiles(real, root, out, depth + 1);
          continue;
        }
        if (!st.isFile()) continue;
        const buf = readFileSync(real);
        out.push({
          path: relative(root, abs).split(sep).join("/"),
          bytes: st.size,
          text: !looksBinary(buf),
        });
      } catch {
        continue;
      }
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(abs, root, out, depth + 1);
      continue;
    }
    if (!st.isFile()) continue;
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

function authorizeJob(projectId: string, jobId: string): { project: Project } | JobEvidenceError {
  const pid = String(projectId || "").trim();
  const jid = String(jobId || "").trim();
  if (!pid) return fail("projectId required");
  if (!jid) return fail("jobId required");
  if (!jobIdOk(jid)) return fail("invalid jobId");
  const project = loadProjects().get(pid);
  if (!project) return fail("project not found");
  const job = getCursorJob(jid);
  if (!job) return fail("job not found");
  if (job.projectId !== pid) return fail("job does not belong to this project");
  return { project };
}

export function listJobEvidence(opts: {
  projectId: string;
  jobId: string;
}): JobEvidenceListResult | JobEvidenceError {
  const auth = authorizeJob(opts.projectId, opts.jobId);
  if ("error" in auth) return auth;
  const resolved = resolveEvidenceRoot(auth.project, String(opts.jobId).trim());
  if ("error" in resolved) return resolved;
  const files: JobEvidenceFile[] = [];
  if (existsSync(resolved.abs)) {
    try {
      const realRoot = realpathSync(resolved.abs);
      walkFiles(realRoot, realRoot, files, 0);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }
  return {
    ok: true,
    projectId: auth.project.id,
    jobId: String(opts.jobId).trim(),
    root: resolved.rel.split(sep).join("/"),
    files,
  };
}

export function readJobEvidence(opts: {
  projectId: string;
  jobId: string;
  path?: string;
  offset?: number;
  limit?: number;
  maxBytes?: number;
  encoding?: string;
}): JobEvidenceListResult | JobEvidenceReadResult | JobEvidenceError {
  const relPath = String(opts.path || "").trim();
  if (!relPath) return listJobEvidence(opts);

  const auth = authorizeJob(opts.projectId, opts.jobId);
  if ("error" in auth) return auth;

  if (relPath.includes("\0")) return fail("invalid path");
  if (isAbsolute(relPath)) return fail("absolute paths are refused");
  if (relPath.split(/[\\/]/).includes("..")) return fail("path traversal refused");

  const resolved = resolveEvidenceRoot(auth.project, String(opts.jobId).trim());
  if ("error" in resolved) return resolved;
  if (!existsSync(resolved.abs)) return fail("evidence directory not found");

  const candidate = resolve(resolved.abs, relPath);
  const rel = relative(resolved.abs, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) return fail("path escapes evidence root");

  let realFile: string;
  try {
    realFile = confineUnder(resolved.abs, candidate);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }

  let st;
  try {
    st = statSync(realFile);
  } catch {
    return fail("file not found");
  }
  if (!st.isFile()) return fail("not a regular file");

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
    return fail("binary files are refused; pass encoding=base64 for a short prefix");
  }
  if (binary && wantBase64) {
    const limited = slice.subarray(0, JOB_EVIDENCE_BASE64_MAX_BYTES);
    return {
      ok: true,
      projectId: auth.project.id,
      jobId: String(opts.jobId).trim(),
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
    jobId: String(opts.jobId).trim(),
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
