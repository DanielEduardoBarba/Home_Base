/**
 * Recursive mode: scope guard (AC10).
 *
 * "Allowed paths" come from the checklist (writer guess from the prompt, or a
 * user/MCP override). If none are known the run is UNSCOPED: protected paths
 * (.git, .env*, lockfiles, CI/hooks), test files, and git ignore files are
 * violations; any other changed file is unverifiable and the report says so.
 * Changed files = committed changes since the baseline HEAD + working-tree
 * changes (modified, deleted, untracked), plus ignored files that are
 * test-shaped (`.test.*`, `.spec.*`, or under `__tests__`), measured against
 * a baseline taken before the first worker run. Other ignored paths
 * (`dist/`, `build/`, `node_modules/`, coverage output that is not a test)
 * are not scope changes. A test file that only becomes ignored is still
 * hashed, so editing `.gitignore` cannot hide it.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { HttpError } from "../auth";
import { assertRepoCommitPromotable } from "../factory/code_quality_gate";
import { runOperatorCmd } from "../operator_git_env";
import { parseStatusZ } from "./guard";

export type ScopeBaseline = {
  head: string;
  /**
   * path -> content hash for paths that were already dirty or ignored before the worker,
   * plus `.git/info/exclude` (git status does not list it). Unchanged hashes are not edits.
   */
  dirty: Record<string, string>;
  /**
   * Upstream commits the real checkout does NOT have yet (found by a fetch into a THROWAWAY repo; the
   * checkout itself is never updated by Home Base). When the worker later pulls them, the diff is
   * measured from `upstream.head`, so teammates' files are not counted as the worker's edits.
   */
  upstream?: { head: string; files: string[] };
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

/** Git's per-repo exclude file. `git status` never lists it, ignored or not. */
function gitExcludeRel(cwd: string): string | null {
  const r = g(cwd, ["rev-parse", "--git-path", "info/exclude"]);
  if (r.code !== 0) return null;
  const p = r.stdout.trim();
  if (!p) return null;
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  const rel = relative(cwd, abs).split(sep).join("/");
  if (!rel || rel === ".") return null;
  return rel;
}

let indexRestoreSeq = 0;

/**
 * `git status --ignored` refreshes the index untracked-cache. Scope checks are
 * read-only: copy the index aside and put those bytes back so a job start does
 * not touch the user's checkout.
 */
function statusZ(cwd: string, ignored: boolean) {
  const args = ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"];
  if (ignored) args.push("--ignored");
  const rel = g(cwd, ["rev-parse", "--git-path", "index"]).stdout.trim();
  const indexAbs = rel ? (isAbsolute(rel) ? rel : resolve(cwd, rel)) : "";
  const backup = indexAbs && existsSync(indexAbs) ? join(tmpdir(), `hb-scope-index-${process.pid}-${indexRestoreSeq++}`) : "";
  if (backup) {
    try {
      copyFileSync(indexAbs, backup);
    } catch {
      /* status still runs; a failed backup just cannot undo an index refresh */
    }
  }
  try {
    return g(cwd, args);
  } finally {
    if (backup && existsSync(backup)) {
      try {
        if (existsSync(indexAbs)) copyFileSync(backup, indexAbs);
      } catch {
        /* leave the refreshed index if it cannot be restored */
      }
      rmSync(backup, { force: true });
    }
  }
}

/**
 * Ignored paths worth hashing. Build output and dependency trees are not.
 * `.test.*` / `.spec.*` and anything under `__tests__` are, including when
 * they sit under `coverage/` or `dist/`.
 */
function isIgnoredTestShaped(p: string): boolean {
  const norm = normScopePath(p);
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length) return false;
  const file = parts[parts.length - 1]!;
  if (/\.(test|spec)\./i.test(file)) return true;
  return parts.slice(0, -1).some((seg) => seg.toLowerCase() === "__tests__");
}

/**
 * Working tree snapshot for the scope baseline and the post-round diff.
 * `--ignored` lists test-shaped ignored files that a normal porcelain status
 * hides (`coverage/foo.test.ts`, `dist/__tests__/a.ts`). Other ignored files
 * are omitted. The same content hash is used for ignored and untracked test
 * paths, so a pre-existing test file the worker did not touch, and a file
 * that only became ignored, stay off the changed list.
 */
function dirtyMap(cwd: string): Record<string, string> {
  let st = statusZ(cwd, true);
  if (st.code !== 0) st = statusZ(cwd, false);
  const m: Record<string, string> = {};
  for (const e of parseStatusZ(st.stdout)) {
    if (!e.path) continue;
    if (e.xy === "!!" && !isIgnoredTestShaped(e.path) && !isIgnorePath(e.path)) continue;
    m[e.path] = hashPath(join(cwd, e.path));
    if (e.orig) m[e.orig] = "renamed-from";
  }
  const exclude = gitExcludeRel(cwd);
  if (exclude && !(exclude in m)) m[exclude] = hashPath(resolve(cwd, exclude));
  return m;
}

function remoteUrl(cwd: string, remote: string): string | null {
  const r = g(cwd, ["remote", "get-url", remote]);
  const url = r.code === 0 ? r.stdout.trim() : "";
  if (!url) return null;
  // relative local paths are relative to the checkout, not to the throwaway repo
  return isAbsolute(url) || url.includes("://") || /^[\w.-]+@[^/]+:/.test(url) ? url : resolve(cwd, url);
}

/**
 * Upstream awareness for the scope baseline, WITHOUT changing the user's checkout.
 *
 * The worker prompt tells the agent to fetch/pull first. If the baseline predated that pull, every
 * upstream-authored file would look like an out-of-scope edit by the worker (false scope_violation).
 * Home Base used to fast-forward the user's real checkout here; that can sit on top of Dan's
 * uncommitted work, so it no longer does. Instead the fetch goes into a throwaway bare repo (sharing
 * the real object store read-only through `objects/info/alternates`), and we record which upstream
 * commit/files the worker may legitimately pull (`ScopeBaseline.upstream`). Nothing in the checkout
 * is touched: no working-tree file, no index, no HEAD, no refs, no FETCH_HEAD, no new objects.
 * Never merges, never rewrites; on any problem it returns a note.
 */
export function syncUpstream(cwd: string): { pulled: boolean; note?: string; upstream?: { head: string; files: string[] } } {
  const up = g(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (up.code !== 0 || !up.stdout.trim()) return { pulled: false };
  const upstream = up.stdout.trim();
  const branch = g(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
  const remote = g(cwd, ["config", "--get", `branch.${branch}.remote`]).stdout.trim() || upstream.split("/")[0] || "origin";
  const mergeRef = g(cwd, ["config", "--get", `branch.${branch}.merge`]).stdout.trim();
  const headSha = g(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  const objDir = g(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]).stdout.trim();
  const url = remote === "." ? null : remoteUrl(cwd, remote);
  if (!mergeRef || !headSha || !objDir || (!url && remote !== ".")) return { pulled: false };
  const tmp = mkdtempSync(join(tmpdir(), "hb-upstream-"));
  try {
    const t = (args: string[], timeoutMs = 30_000) => runOperatorCmd("git", args, { cwd: tmp, timeoutMs });
    if (t(["init", "--bare", "--quiet"]).code !== 0) return { pulled: false };
    writeFileSync(join(tmp, "objects", "info", "alternates"), objDir + "\n");
    t(["update-ref", "refs/heads/local", headSha]);
    const fetched = t(["fetch", "--quiet", "--no-tags", remote === "." ? cwd : url!, `+${mergeRef}:refs/heads/up`], 60_000);
    if (fetched.code !== 0) {
      return { pulled: false, note: `Scope baseline: could not fetch ${remote} (${(fetched.stderr || "").trim().slice(0, 160)}); upstream commits the worker pulls may look out of scope.` };
    }
    const upSha = t(["rev-parse", "refs/heads/up"]).stdout.trim();
    const behind = t(["rev-list", "--count", "local..up"]).stdout.trim();
    const ahead = t(["rev-list", "--count", "up..local"]).stdout.trim();
    if (!upSha || !behind || behind === "0") return { pulled: false };
    if (ahead && ahead !== "0") {
      return { pulled: false, note: `Scope baseline: the branch has diverged from ${upstream} (${ahead} ahead, ${behind} behind); not pulling. Upstream commits the worker pulls may look out of scope.` };
    }
    const files = t(["diff", "--name-only", "-z", "local..up"]).stdout.split("\0").filter(Boolean);
    return {
      pulled: false,
      upstream: { head: upSha, files },
      note: `${upstream} has ${behind} newer commit(s) (${files.length} file(s)) that this checkout does not have. Home Base did NOT update your checkout (it never changes it at job start); if the worker pulls them, they are not counted as the worker's changes.`,
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * EXPLICIT, user-requested update of the real checkout (not called by any job path). Fast-forward only,
 * and it refuses unless the tree is completely clean: any modified, staged or UNTRACKED file means it
 * does nothing and says why.
 */
export function fastForwardCheckout(cwd: string): { pulled: boolean; note: string } {
  const st = g(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (st.code !== 0) return { pulled: false, note: "Not updated: could not read the working tree state." };
  if (st.stdout.trim()) return { pulled: false, note: "Not updated: the working tree has uncommitted or untracked files; nothing was changed." };
  const up = g(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  if (up.code !== 0 || !up.stdout.trim()) return { pulled: false, note: "Not updated: no upstream configured." };
  const remote = up.stdout.trim().split("/")[0] || "origin";
  const fetched = runOperatorCmd("git", ["fetch", "--quiet", remote], { cwd, timeoutMs: 60_000 });
  if (fetched.code !== 0) return { pulled: false, note: `Not updated: could not fetch ${remote}.` };
  const behind = g(cwd, ["rev-list", "--count", "HEAD..@{u}"]).stdout.trim();
  const ahead = g(cwd, ["rev-list", "--count", "@{u}..HEAD"]).stdout.trim();
  if (!behind || behind === "0") return { pulled: false, note: "Already up to date." };
  if (ahead && ahead !== "0") return { pulled: false, note: `Not updated: the branch has diverged (${ahead} ahead, ${behind} behind).` };
  const upstream = up.stdout.trim();
  const tip = g(cwd, ["rev-parse", "--verify", upstream]);
  const sha = tip.stdout.trim();
  if (tip.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    return { pulled: false, note: "Not updated: explicit branch does not resolve." };
  }
  try {
    assertRepoCommitPromotable("", cwd, sha);
  } catch (err) {
    const message = err instanceof HttpError ? err.message : "no gated sign-off for this commit";
    return { pulled: false, note: `Not updated: ${message}` };
  }
  const merged = g(cwd, ["merge", "--ff-only", "--quiet", sha]);
  if (merged.code !== 0) return { pulled: false, note: `Not updated: fast-forward refused (${(merged.stderr || "").trim().slice(0, 160)}).` };
  return { pulled: true, note: `Fast-forwarded ${behind} commit(s) from ${up.stdout.trim()}.` };
}

export function takeScopeBaseline(cwd: string): ScopeBaseline {
  const head = g(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  return { head, dirty: dirtyMap(cwd) };
}

/**
 * Commit to measure committed changes from: the start HEAD, or, when the worker has since pulled the
 * upstream commits recorded at baseline time (HEAD contains them), that upstream head.
 */
export function effectiveBaseHead(cwd: string, base: ScopeBaseline): string {
  const u = base.upstream?.head;
  if (u && u !== base.head && g(cwd, ["merge-base", "--is-ancestor", u, "HEAD"]).code === 0) return u;
  return base.head;
}

export function changedSince(cwd: string, base: ScopeBaseline): string[] {
  const changed = new Set<string>();
  const head = g(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  const from = effectiveBaseHead(cwd, base);
  if (head && from && head !== from) {
    const d = g(cwd, ["diff", "--name-only", "-z", `${from}..${head}`]);
    for (const p of d.stdout.split("\0")) if (p) changed.add(p);
  }
  const now = dirtyMap(cwd);
  for (const [p, h] of Object.entries(now)) {
    if (base.dirty[p] !== h) changed.add(p);
  }
  for (const p of Object.keys(base.dirty)) {
    if (p in now || base.dirty[p] === "renamed-from") continue;
    // Same bytes, no longer listed: it only became ignored (and is not test-shaped,
    // so this snapshot omits it). That is not an edit.
    if (hashPath(join(cwd, p)) === base.dirty[p]) continue;
    changed.add(p);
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

/** Directory segments that are test trees. A parent like `src` is not one of these. */
const TEST_DIR_SEGMENTS = new Set(["test", "tests", "__tests__", "e2e"]);

function normScopePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Test files the worker must not touch unless scope names them.
 * `*.test.*` / `*.spec.*` (Playwright specs included), `*.e2e.*` / `*.pw.*`,
 * and anything under `test/`, `tests/`, `__tests__/`, or `e2e/`.
 */
export function isTestPath(p: string): boolean {
  const norm = normScopePath(p);
  if (!norm) return false;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length) return false;
  const file = parts[parts.length - 1]!;
  if (/\.(test|spec)\./i.test(file)) return true;
  if (/\.(e2e|pw)\.[A-Za-z0-9]+$/i.test(file)) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    if (TEST_DIR_SEGMENTS.has(parts[i]!.toLowerCase())) return true;
  }
  return false;
}

function globIsTestScoped(glob: string): boolean {
  if (/\.(test|spec|e2e|pw)\./i.test(glob)) return true;
  return glob.split("/").filter(Boolean).some((seg) => {
    const bare = seg.replace(/\*/g, "");
    return bare.length > 0 && TEST_DIR_SEGMENTS.has(bare.toLowerCase());
  });
}

function dirIsTestScoped(dir: string): boolean {
  return dir.split("/").filter(Boolean).some((seg) => TEST_DIR_SEGMENTS.has(seg.toLowerCase()));
}

/** `.gitignore` anywhere, and git's private exclude file. */
export function isIgnorePath(p: string): boolean {
  const norm = normScopePath(p);
  if (!norm) return false;
  return /(^|\/)\.gitignore$/.test(norm) || /(^|\/)\.git\/info\/exclude$/.test(norm);
}

function globIsIgnoreScoped(glob: string): boolean {
  return glob.split("*").some((part) => part.includes(".gitignore") || part.includes(".git/info/exclude"));
}

/**
 * An ignore-file edit is in scope only when an allowed path names that file,
 * or is a glob that itself names an ignore file. A parent like `src` or `*`
 * does not, so adding `*.test.ts` to `.gitignore` cannot be waved through.
 */
export function isIgnoreEditAllowed(path: string, allowed: string[]): boolean {
  const p = normScopePath(path);
  if (!p || !isIgnorePath(p)) return false;
  for (const a0 of allowed) {
    const a = normScopePath(a0);
    if (!a) continue;
    if (a.includes("*")) {
      if (!globIsIgnoreScoped(a)) continue;
      if (globToRe(a).test(p)) return true;
      continue;
    }
    if (p === a) return true;
  }
  return false;
}

/**
 * A test edit is in scope only when an allowed path names that file, or is a
 * test directory / test glob that covers it. A parent like `src` or `src/**` does not.
 */
export function isTestEditAllowed(path: string, allowed: string[]): boolean {
  const p = normScopePath(path);
  if (!p || !isTestPath(p)) return false;
  for (const a0 of allowed) {
    const a = normScopePath(a0);
    if (!a) continue;
    if (a.includes("*")) {
      if (!globIsTestScoped(a)) continue;
      if (globToRe(a).test(p)) return true;
      continue;
    }
    if (p === a) return true;
    if (p.startsWith(`${a}/`) && dirIsTestScoped(a)) return true;
  }
  return false;
}

const FILE_EXT = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;

export function isProtectedPath(p: string): boolean {
  return PROTECTED.some((re) => re.test(p));
}

/**
 * F8: when neither the user/MCP nor the checklist writer gave allowed paths, derive them from the PROMPT
 * itself: file or directory names it mentions that exist in the repo (or, for a path with a "/", whose parent
 * directory exists). Conservative on purpose: never anything protected, never a bare directory name without a
 * slash, never URLs or version numbers. Returns [] when the prompt does not clearly name anything.
 */
export function derivePromptPaths(prompt: string, cwd: string): string[] {
  const tracked = g(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).stdout.split("\0").filter(Boolean);
  const trackedSet = new Set(tracked);
  const dirSet = new Set<string>();
  for (const f of tracked) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirSet.add(parts.slice(0, i).join("/"));
  }
  const byBase = new Map<string, string[]>();
  for (const f of tracked) {
    const b = f.split("/").pop()!;
    byBase.set(b, [...(byBase.get(b) || []), f]);
  }
  const out = new Set<string>();
  const text = prompt.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  for (const m of text.matchAll(/[A-Za-z0-9_@.\-\/]+/g)) {
    let tok = m[0].replace(/^\.\//, "").replace(/^\/+/, "").replace(/[.,;:)\]]+$/, "");
    if (!tok || tok.startsWith("..") || tok.includes("..")) continue;
    const isDirLike = tok.endsWith("/");
    tok = tok.replace(/\/+$/, "");
    if (!tok) continue;
    if (/^v?\d+(\.\d+)+$/.test(tok)) continue; // version numbers
    if (isProtectedPath(tok)) continue;
    if (trackedSet.has(tok)) {
      out.add(tok);
    } else if (dirSet.has(tok) && (tok.includes("/") || isDirLike)) {
      out.add(tok);
    } else if (tok.includes("/")) {
      const parent = tok.split("/").slice(0, -1).join("/");
      if ((dirSet.has(parent) || !parent) && FILE_EXT.test(tok)) out.add(tok); // a NEW file in an existing dir
    } else if (FILE_EXT.test(tok) && !/^\d/.test(tok)) {
      const hits = byBase.get(tok);
      if (hits && hits.length === 1) out.add(hits[0]!);
      else if (!hits && /^[A-Za-z0-9_-]+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(tok) && tok.length > 3 && /^(md|txt|json|ya?ml|toml|tsx?|jsx?|css|scss|html|py|rs|go|sh|sql)$/i.test(tok.split(".").pop()!)) {
        out.add(tok); // a new root-level file it names explicitly
      }
    }
  }
  return [...out].filter((p) => !isProtectedPath(p)).sort().slice(0, 40);
}

export type ScopeResult = {
  ok: boolean;
  /** F8: unscoped AND the worker changed non-protected files, so scope cannot be verified (NEEDS_YOU). */
  unverifiable?: boolean;
  /** Where the allowed paths came from. */
  source?: "option" | "checklist" | "prompt" | "none";
  offending: string[];
  changed: string[];
  unscoped: boolean;
  note?: string;
};

export function evaluateScope(changed: string[], allowedPaths: string[]): ScopeResult {
  const unscoped = allowedPaths.length === 0;
  const offending: string[] = [];
  const unchecked: string[] = [];
  for (const p of changed) {
    const protectedHit = PROTECTED.some((re) => re.test(p));
    const testHit = isTestPath(p);
    const ignoreHit = isIgnorePath(p);
    const allowedExplicit = !unscoped && isAllowedPath(p, allowedPaths);
    // Test files are a hard violation unless scope names that file or a test directory/glob.
    // An empty allow-list is unscoped: the test file is offending, not merely unverifiable.
    const testAllowed = !unscoped && isTestEditAllowed(p, allowedPaths);
    // Ignore files are the same kind of hard violation unless an allowed path names that file.
    // A parent directory or a broad glob does not make a .gitignore edit explicit.
    const ignoreAllowed = !unscoped && isIgnoreEditAllowed(p, allowedPaths);
    if (ignoreHit && !ignoreAllowed) offending.push(p);
    else if (testHit && !testAllowed) offending.push(p);
    else if (protectedHit && !allowedExplicit) offending.push(p);
    else if (!unscoped && !allowedExplicit) offending.push(p);
    else if (unscoped) unchecked.push(p);
  }
  // F8: an unscoped run used to PASS every non-protected file. Now: protected hits, test files, and
  // ignore-file edits still fail; if the worker changed anything else we cannot say it stayed in scope,
  // so the result is "unverifiable" (NEEDS_YOU).
  const unverifiable = offending.length === 0 && unscoped && unchecked.length > 0;
  const testOffending = offending.filter((p) => isTestPath(p));
  const ignoreOnly = offending.length > 0 && offending.every((p) => isIgnorePath(p) && !isTestPath(p));
  return {
    ok: offending.length === 0 && !unverifiable,
    unverifiable,
    offending,
    changed,
    unscoped,
    note: unscoped
      ? unverifiable
        ? `No allowed paths could be derived from the prompt, so ${unchecked.length} changed file(s) could not be checked against a scope: ${unchecked.slice(0, 8).join(", ")}${unchecked.length > 8 ? ", ..." : ""}.`
        : testOffending.length
          ? `No allowed paths were set; changed test file(s) are out of scope unless an allowed path names that file or a test directory/glob that covers it: ${testOffending.slice(0, 8).join(", ")}${testOffending.length > 8 ? ", ..." : ""}.`
          : ignoreOnly
            ? `No allowed paths were set; a change to an ignore file is out of scope unless an allowed path names that file: ${offending.slice(0, 8).join(", ")}${offending.length > 8 ? ", ..." : ""}.`
            : "No allowed paths were derived from the prompt; only protected paths (.git, .env, lockfiles, CI) were checked (nothing else changed)."
      : undefined,
  };
}
