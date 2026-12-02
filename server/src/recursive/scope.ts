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
