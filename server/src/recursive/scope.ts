/**
 * Recursive mode: scope guard (AC10).
 *
 * "Allowed paths" come from the checklist (writer guess from the prompt, or a
 * user/MCP override). If none are known the run is UNSCOPED: only protected
 * paths are checked (.git, .env*, lockfiles, CI/hooks) and the report says so.
 * Changed files = committed changes since the baseline HEAD + working-tree
 * changes (modified, deleted, untracked), measured against a baseline taken
 * before the first worker run.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { runOperatorCmd } from "../operator_git_env";
import { parseStatusZ } from "./guard";

export type ScopeBaseline = {
  head: string;
  /** path -> content hash for paths that were already dirty before the worker. */
  dirty: Record<string, string>;
};

const PROTECTED: RegExp[] = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.env(\..*)?$/,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum)$/,
  /(^|\/)\.github\/workflows\//,
  /(^|\/)\.husky\//,
];

function g(cwd: string, args: string[]) {
  return runOperatorCmd("git", args, { cwd, timeoutMs: 30_000 });
}

function hashPath(abs: string): string {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return `link:${readlinkSync(abs)}`;
    if (!st.isFile()) return "nonfile";
    return createHash("sha256").update(readFileSync(abs)).digest("hex");
  } catch {
    return "missing";
  }
}

function dirtyMap(cwd: string): Record<string, string> {
  const st = g(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const m: Record<string, string> = {};
  for (const e of parseStatusZ(st.stdout)) {
    m[e.path] = hashPath(join(cwd, e.path));
    if (e.orig) m[e.orig] = "renamed-from";
  }
  return m;
}

/**
 * Fast-forward the checkout to its upstream so the scope baseline is taken
 * AFTER the pull. The worker prompt tells the agent to fetch/pull first; if the
 * baseline predated that pull, every upstream-authored file would look like an
 * out-of-scope edit by the worker (false scope_violation). Never merges, never
 * rewrites, never touches a diverged or dirty-conflicting tree: on any problem
 * it leaves the checkout alone and returns a note.
 */
export function syncUpstream(cwd: string): { pulled: boolean; note?: string } {
  const up = g(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (up.code !== 0 || !up.stdout.trim()) return { pulled: false };
  const upstream = up.stdout.trim();
  const remote = upstream.split("/")[0] || "origin";
  const fetched = runOperatorCmd("git", ["fetch", "--quiet", remote], { cwd, timeoutMs: 60_000 });
  if (fetched.code !== 0) {
    return { pulled: false, note: `Scope baseline: could not fetch ${remote} (${(fetched.stderr || "").trim().slice(0, 160)}); upstream commits the worker pulls may look out of scope.` };
  }
  const behind = g(cwd, ["rev-list", "--count", "HEAD..@{u}"]).stdout.trim();
  const ahead = g(cwd, ["rev-list", "--count", "@{u}..HEAD"]).stdout.trim();
  if (!behind || behind === "0") return { pulled: false };
  if (ahead && ahead !== "0") {
    return { pulled: false, note: `Scope baseline: the branch has diverged from ${upstream} (${ahead} ahead, ${behind} behind); not pulling. Upstream commits the worker pulls may look out of scope.` };
  }
  const merged = g(cwd, ["merge", "--ff-only", "--quiet", "@{u}"]);
  if (merged.code !== 0) {
    return { pulled: false, note: `Scope baseline: fast-forward to ${upstream} was refused (${(merged.stderr || "").trim().slice(0, 160)}); upstream commits the worker pulls may look out of scope.` };
  }
  return { pulled: true, note: `Pulled ${behind} upstream commit(s) from ${upstream} before taking the scope baseline, so they are not counted as the worker's changes.` };
}

export function takeScopeBaseline(cwd: string): ScopeBaseline {
  const head = g(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  return { head, dirty: dirtyMap(cwd) };
}

export function changedSince(cwd: string, base: ScopeBaseline): string[] {
  const changed = new Set<string>();
  const head = g(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  if (head && base.head && head !== base.head) {
    const d = g(cwd, ["diff", "--name-only", "-z", `${base.head}..${head}`]);
    for (const p of d.stdout.split("\0")) if (p) changed.add(p);
  }
  const now = dirtyMap(cwd);
  for (const [p, h] of Object.entries(now)) {
    if (base.dirty[p] !== h) changed.add(p);
  }
  for (const p of Object.keys(base.dirty)) {
    if (!(p in now) && base.dirty[p] !== "renamed-from") changed.add(p);
  }
  return [...changed].sort();
}

function globToRe(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${esc}$`);
}

export function isAllowedPath(path: string, allowed: string[]): boolean {
  const p = path.replace(/^\.\//, "");
  for (const a0 of allowed) {
    const a = a0.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!a) continue;
    if (a.includes("*")) {
      if (globToRe(a).test(p)) return true;
    } else if (p === a || p.startsWith(`${a}/`)) {
      return true;
    }
  }
  return false;
}

export type ScopeResult = {
  ok: boolean;
  offending: string[];
  changed: string[];
  unscoped: boolean;
  note?: string;
};

export function evaluateScope(changed: string[], allowedPaths: string[]): ScopeResult {
  const unscoped = allowedPaths.length === 0;
  const offending: string[] = [];
  for (const p of changed) {
    const protectedHit = PROTECTED.some((re) => re.test(p));
    const allowedExplicit = !unscoped && isAllowedPath(p, allowedPaths);
    if (protectedHit && !allowedExplicit) offending.push(p);
    else if (!unscoped && !allowedExplicit) offending.push(p);
  }
  return {
    ok: offending.length === 0,
    offending,
    changed,
    unscoped,
    note: unscoped
      ? "No allowed paths were derived from the prompt; only protected paths (.git, .env, lockfiles, CI) were checked."
      : undefined,
  };
}
