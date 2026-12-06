/**
 * 1.27 option (c), behind HB_BOT_HOOK_MODE=gitroot (default OFF).
 *
 * SDK 1.5.5 reads project hooks from the project root, not the cwd:
 *   resolveWorkspaceState (bundled/index.js:2704):
 *     projectRoot = e.projectRoot ?? (await I1(..., cwd) ?? cwd)
 *   I1 (index.js:2161) runs `git rev-parse --show-toplevel` in the cwd.
 *   m2i (index.js:2752) then loads `<root>/.cursor/hooks.json`.
 * So for a workspace inside a repo the hook has to sit at the repo root.
 *
 * This module writes our hooks.json at that root only for the length of a run:
 *  - byte-for-byte backup (mode, uid/gid, atime/mtime) of `<root>/.cursor/hooks.json`
 *    and `<root>/.cursor/mcp.json` into `.runtime/bot_hook_backups/<key>/`,
 *    with a durable manifest written before anything in the repo changes;
 *  - every path part is lstat'ed and written with O_NOFOLLOW; any symlink → refuse;
 *  - after writing, the file at the SDK-resolved root must be our exact bytes;
 *  - restored after every run (refcounted per root), and at boot for any
 *    manifest a crash left behind (under a lock).
 * With the flag off nothing here runs and 58dbcdf behaviour is unchanged.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as FS,
  fchmodSync,
  fchownSync,
  existsSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  chownSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { RUNTIME_DIR } from "./config";
import { ensureTrustedGit, gitResolutionProblems, whichIn, withTrustedFirst } from "./trusted_git";

export const GITROOT_MODE = "gitroot";

/** Read at call time so tests (and Dan) can flip it without a rebuild. Default: off. */
export function botHookMode(): "cwd" | "gitroot" {
  return (process.env.HB_BOT_HOOK_MODE || "").trim().toLowerCase() === GITROOT_MODE ? "gitroot" : "cwd";
}

export class GitrootHookError extends Error {
  constructor(detail: string) {
    super(`BOT_HOOK_REFUSED: bot run not started, the approval hook is not registered (${detail})`);
    this.name = "BotHookError";
  }
}

function backupBase(): string {
  return process.env.HB_BOT_HOOK_BACKUP_DIR || join(RUNTIME_DIR, "bot_hook_backups");
}

/**
 * Environment for the same `git rev-parse --show-toplevel` the SDK's I1 runs
 * (bundled/index.js: I1 → QCr → G1.exec → aZe → o4().exec).
 *
 * The executor passes `env: wRt` into i4/gRt, and hRt then builds
 * `{...process.env, LC_ALL, LANG, GIT_PAGER: "cat", ...wRt, LANGUAGE: "en"}`
 * (hRt around the wRt assignment). wRt itself is:
 *   GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH=1, GIT_TERMINAL_PROMPT=0,
 *   GIT_ASKPASS="", GIT_SSH_COMMAND="ssh -o BatchMode=yes", GCM_INTERACTIVE=Never,
 *   GIT_EDITOR=":", GIT_SEQUENCE_EDITOR=":", GIT_OPTIONAL_LOCKS=0,
 *   GIT_LFS_SKIP_SMUDGE=1, GIT_CONFIG=undefined
 * It does NOT pin GIT_DIR, GIT_WORK_TREE or GIT_CEILING_DIRECTORIES, so a merge
 * that left those in would fail open (Ops: GIT_CEILING_DIRECTORIES hid a parent
 * repo from our check while `env -i git rev-parse` still found it). We start
 * from the same merge, then drop those discovery/override vars. PATH/HOME stay
 * so git can run. `-c safe.directory=*` is on the command line so a root
 * homebased sees the same repo the owner-run worker will.
 */
export const GIT_DISCOVERY_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
] as const;

/** Git config injected through the environment (can set core.worktree, core.hooksPath, …). */
const GIT_CONFIG_ENV_RE = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;
function isGitConfigEnvVar(k: string): boolean {
  return k === "GIT_CONFIG_PARAMETERS" || k === "GIT_CONFIG_COUNT" || GIT_CONFIG_ENV_RE.test(k);
}

/** Did the env carry Home Base's own `safe.directory=*` pair (applySeatEnvForAgents)? */
function hadSafeDirectoryPair(env: Record<string, string | undefined>): boolean {
  const n = Number(env.GIT_CONFIG_COUNT || "0");
  for (let i = 0; Number.isFinite(n) && i < n; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`] === "safe.directory" && env[`GIT_CONFIG_VALUE_${i}`] === "*") return true;
  }
  return false;
}

/**
 * Drop git discovery/override vars AND env-injected git config (GIT_CONFIG_PARAMETERS,
 * GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n, GIT_CONFIG_VALUE_n) from an env object (does not
 * mutate the input). Home Base's own `safe.directory=*` pair (set for root-run seat
 * worktrees, HB-OWN-01) is kept as the single fixed pair when it was present; every
 * other injected key is dropped.
 */
export function stripGitDiscoveryVars<T extends Record<string, string | undefined>>(env: T): T {
  const keepSafe = hadSafeDirectoryPair(env);
  const out: Record<string, string | undefined> = { ...env };
  for (const k of GIT_DISCOVERY_VARS) delete out[k];
  for (const k of Object.keys(out)) if (isGitConfigEnvVar(k)) delete out[k];
  if (keepSafe) {
    out.GIT_CONFIG_COUNT = "1";
    out.GIT_CONFIG_KEY_0 = "safe.directory";
    out.GIT_CONFIG_VALUE_0 = "*";
  }
  return out as T;
}

/** Same strip, in place, on this process (in-process Agent.create/resume and the worker at boot). */
export function stripGitDiscoveryFromProcessEnv(): string[] {
  const before = { ...process.env } as Record<string, string | undefined>;
  const after = stripGitDiscoveryVars(before);
  const removed: string[] = [];
  for (const k of Object.keys(before)) {
    if (after[k] === undefined) {
      delete process.env[k];
      removed.push(k);
    } else if (after[k] !== before[k]) {
      process.env[k] = after[k] as string;
    }
  }
  for (const k of Object.keys(after)) if (before[k] === undefined && after[k] !== undefined) process.env[k] = after[k] as string;
  return removed;
}

/**
 * Everything an in-process SDK call (Agent.create/resume, which spreads process.env into
 * its git calls) needs: discovery/config vars stripped and the trusted git dir first in
 * PATH. Best effort: when the trusted git is unavailable PATH is left alone and the bot
 * run itself is refused by the guard (gitResolutionProblems).
 */
export function hardenProcessEnvForSdk(): { removed: string[]; trustedGit?: string; problem?: string } {
  const removed = stripGitDiscoveryFromProcessEnv();
  try {
    const t = ensureTrustedGit();
    process.env.PATH = withTrustedFirst(process.env.PATH || "", t.dir);
    return { removed, trustedGit: t.gitLink };
  } catch (e) {
    return { removed, problem: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The SDK's wRt pins plus hRt's locale/pager overlay (bundled/index.js hRt).
 * Used for the drift-guard lookup, which must see what I1 will see in the worker.
 */
export const SDK_WRT_PINS: Record<string, string> = {
  LC_ALL: "en_US.UTF-8",
  LANG: "en_US.UTF-8",
  LANGUAGE: "en",
  GIT_PAGER: "cat",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
  GCM_INTERACTIVE: "Never",
  GIT_EDITOR: ":",
  GIT_SEQUENCE_EDITOR: ":",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_LFS_SKIP_SMUDGE: "1",
};

function copyEnv(base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    env[k] = v;
  }
  return env;
}

export function sdkGitEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const env = copyEnv(stripGitDiscoveryVars(base));
  Object.assign(env, SDK_WRT_PINS, { LC_ALL: "C", LANG: "C", LANGUAGE: "" });
  delete env.GIT_CONFIG;
  return env;
}

/**
 * The env I1 actually builds in the worker after our discovery-var strip:
 * `{...process.env, ...hRt/wRt pins}` with LC_ALL/LANG=en_US.UTF-8 and LANGUAGE=en.
 * Used only as a drift check against lookupSdkProjectRoot.
 */
export function sdkExactMergeEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const env = copyEnv(stripGitDiscoveryVars(base));
  Object.assign(env, SDK_WRT_PINS);
  delete env.GIT_CONFIG;
  return env;
}


/**
 * Exact, anchored forms of git's clean "not a repository" stderr (exit 128).
 * Anything else stays a refusal. `/m` is intentionally not used: `^`/`$` bind
 * the whole message, including the two-line filesystem-boundary form.
 * GIT_DISCOVERY_ACROSS_FILESYSTEM stays unset (stripped in sdkGitEnv).
 */
export const GIT_NOT_A_REPO_RE = /^fatal:\s+not a git repository \(or any of the parent directories\): \.git\s*$/;
/** git stops at a mount when discovery across filesystems is off. Mount path is any absolute path (/, /tmp, /dev, /dev/shm, …). */
export const GIT_NOT_A_REPO_BOUNDARY_RE =
  /^fatal:\s+not a git repository \(or any parent up to mount point \/[^\n\r)]*\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.\s*$/;

export function isCleanGitNotARepo(stderr: string): boolean {
  const text = String(stderr ?? "");
  return GIT_NOT_A_REPO_RE.test(text) || GIT_NOT_A_REPO_BOUNDARY_RE.test(text);
}

export type SdkRootLookup =
  | { kind: "repository"; root: string }
  | { kind: "none" }
  | { kind: "error"; reason: string };

/** Override the git binary (tests only). */
let gitBinOverride: string | null = null;
export function _setGitBinForTests(path: string | null): void {
  gitBinOverride = path;
}

/** Override the drift-guard env (tests only): simulate the worker seeing a different merge. */
let exactEnvOverride: Record<string, string> | null = null;
export function _setSdkExactMergeEnvForTests(env: Record<string, string> | null): void {
  exactEnvOverride = env;
}

function runShowToplevel(cwd: string, envIn: Record<string, string>, mode: "strict" | "sdk"): SdkRootLookup {
  // Never execute whatever `git` the bot's PATH finds (that would run a bot-planted file
  // as homebased). Strict: our own check runs the trusted absolute git. Sdk: the SDK's
  // lookup uses PATH, so its `git` must BE the trusted one; if not, report that without running it.
  let git: string;
  let env = envIn;
  try {
    const t = ensureTrustedGit();
    if (mode === "sdk") {
      const found = whichIn(envIn.PATH || "", "git");
      if (found !== t.gitLink) {
        return { kind: "error", reason: `under the worker PATH, \`git\` resolves to ${found ?? "nothing"}, not the trusted ${t.gitLink}; the SDK's project-root lookup would run it` };
      }
    }
    git = (mode === "strict" && gitBinOverride) || t.gitLink;
    env = { ...envIn, PATH: withTrustedFirst(envIn.PATH || "", t.dir) };
  } catch (e) {
    if (mode === "strict" && gitBinOverride) git = gitBinOverride;
    else return { kind: "error", reason: `the trusted git is not available (${e instanceof Error ? e.message : String(e)})` };
  }
  let r: { exitCode: number | null; stdout: Uint8Array | string; stderr: Uint8Array | string };
  try {
    r = Bun.spawnSync([git, "-c", "safe.directory=*", "rev-parse", "--show-toplevel"], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env,
      timeout: 8_000,
    });
  } catch (e) {
    return { kind: "error", reason: `git rev-parse could not be started: ${e instanceof Error ? e.message : String(e)}` };
  }
  const stdout = (typeof r.stdout === "string" ? r.stdout : new TextDecoder().decode(r.stdout)).trim();
  const stderr = (typeof r.stderr === "string" ? r.stderr : new TextDecoder().decode(r.stderr)).trim();
  if (r.exitCode === 0) {
    if (stdout) return { kind: "repository", root: resolve(stdout) };
    return { kind: "error", reason: "git rev-parse --show-toplevel exited 0 but printed no root" };
  }
  if (mode === "sdk") {
    // QCr treats any non-timeout failure as kind:"none" and uses the cwd. The
    // drift guard only cares when this lookup actually returns a different root.
    return { kind: "none" };
  }
  if (r.exitCode === 128 && isCleanGitNotARepo(stderr)) return { kind: "none" };
  const why = stderr || (r.exitCode == null ? "git timed out or was killed" : `git exited ${r.exitCode}`);
  return { kind: "error", reason: `git rev-parse failed (${why})` };
}

/**
 * The SDK's I1 lookup, but fail-closed: a nonzero exit other than the clean
 * "not a git repository" case, a missing git, a timeout, or empty stdout is an
 * error (I1/QCr would swallow those as kind:"none" and use the cwd).
 * Always runs the trusted absolute git.
 */
export function lookupSdkProjectRoot(cwd: string): SdkRootLookup {
  return runShowToplevel(cwd, sdkGitEnv(), "strict");
}

/**
 * I1 as the worker will run it: the exact hRt/wRt merge on `env` (the env the SDK will see:
 * the worker's process.env, or buildSdkWorkerEnv's result), PATH included. Errors when `git`
 * under that PATH is not the trusted one (and then does not run it).
 */
export function lookupSdkExactProjectRoot(cwd: string, env: Record<string, string | undefined> = process.env): SdkRootLookup {
  return runShowToplevel(cwd, exactEnvOverride || sdkExactMergeEnv(env), "sdk");
}

/**
 * Refuse when the SDK's own env merge (on `env`, default this process's env, which is the
 * worker's when this runs inside the worker) would resolve a project root that is not this
 * workspace, or would run a `git` that is not the trusted one.
 */
export function sdkRootDriftProblems(cwd: string, env: Record<string, string | undefined> = process.env): string[] {
  const abs = resolve(cwd);
  const exact = lookupSdkExactProjectRoot(abs, env);
  if (exact.kind === "error") return [exact.reason];
  if (exact.kind === "repository" && resolve(exact.root) !== abs) {
    return [`the SDK's own env merge would resolve the project root to ${exact.root}, not the bot workspace ${abs}`];
  }
  return [];
}

/** Same lookup as the SDK's I1, but errors throw (never silently treated as "cwd is the root"). */
export function sdkProjectRoot(cwd: string): string {
  const r = lookupSdkProjectRoot(cwd);
  if (r.kind === "repository") return r.root;
  if (r.kind === "none") return resolve(cwd);
  throw new GitrootHookError(r.reason);
}

/**
 * Independent of git: walk from the workspace up to / and refuse if any ancestor
 * contains a .git (directory, file/gitdir pointer, or symlink). The workspace's
 * own .git is allowed (the workspace is its own repo root).
 */
export function ancestorGitProblems(cwd: string): string[] {
  const starts = new Set<string>([resolve(cwd)]);
  try {
    starts.add(realpathSync(cwd));
  } catch {
    /* unresolvable: still walk the unresolved path */
  }
  for (const start of starts) {
    let dir = start;
    for (;;) {
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
      const marker = join(dir, ".git");
      try {
        const st = lstatSync(marker);
        if (st.isDirectory() || st.isFile() || st.isSymbolicLink()) {
          return [`an ancestor of the workspace contains a .git at ${marker}; the hook written in the workspace would not load`];
        }
      } catch {
        /* no .git here */
      }
    }
  }
  return [];
}

/** Refuse if `p` or any part between `root` and `p` (inclusive) is a symlink. Missing tail parts are fine. */
export function assertNoSymlink(root: string, p: string): void {
  const rel = relative(root, p);
  if (rel.startsWith("..")) throw new GitrootHookError(`${p} is outside ${root}`);
  const parts = [root, ...rel.split(sep).filter(Boolean).map((_, i, a) => join(root, ...a.slice(0, i + 1)))];
  for (const part of parts) {
    let st;
    try {
      st = lstatSync(part);
    } catch {
      return; // the rest does not exist yet
    }
    if (st.isSymbolicLink()) throw new GitrootHookError(`refusing to write through a symlink: ${part}`);
  }
}

type FileEntry = {
  rel: string; // relative to root
  existed: boolean;
  backup?: string; // file name inside the manifest dir
  mode?: number;
  uid?: number;
  gid?: number;
  atimeMs?: number;
  mtimeMs?: number;
};
type Manifest = {
  version: 1;
  root: string;
  createdAt: number;
  createdDir: boolean; // we created <root>/.cursor
  files: FileEntry[];
  hookSha256: string;
  holders: string[];
};

/** Files we back up and change: root hooks.json, root mcp.json, and the cwd's mcp.json (project MCP layer). */
function managedFor(root: string, cwd: string): string[] {
  const list = [join(".cursor", "hooks.json"), join(".cursor", "mcp.json"), join(".claude", "settings.json"), join(".claude", "settings.local.json")];
  const cwdMcp = relative(root, join(resolve(cwd), ".cursor", "mcp.json"));
  if (!cwdMcp.startsWith("..") && !list.includes(cwdMcp)) list.push(cwdMcp);
  return list;
}

function keyFor(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 24);
}
function manifestDir(root: string): string {
  return join(backupBase(), keyFor(root));
}
function readManifest(dir: string): Manifest | null {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  } catch {
    return null;
  }
}
function writeManifest(dir: string, m: Manifest): void {
  const tmp = join(dir, `manifest.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(m, null, 2), { mode: 0o600 });
  renameSync(tmp, join(dir, "manifest.json")); // atomic within the dir
}

/** Simple cross-process lock: O_EXCL lock file with stale takeover after 30s. */
function withLock<T>(dir: string, fn: () => T): T {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, "lock");
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      closeSync(openSync(lock, FS.O_CREAT | FS.O_EXCL | FS.O_WRONLY, 0o600));
      break;
    } catch {
      try {
        if (Date.now() - lstatSync(lock).mtimeMs > 30_000) unlinkSync(lock);
      } catch {
        /* gone */
      }
      if (Date.now() > deadline) throw new GitrootHookError("hook backup lock is busy");
      Bun.sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      /* ignore */
    }
  }
}

/** Write bytes to `p` without following a symlink at the final component. */
function writeNoFollow(p: string, data: Buffer | string, mode: number, owner?: { uid: number; gid: number }): void {
  const fd = openSync(p, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, mode);
  try {
    const buf = typeof data === "string" ? Buffer.from(data) : data;
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fchmodSync(fd, mode);
    if (owner && typeof process.getuid === "function" && process.getuid() === 0) {
      try {
        fchownSync(fd, owner.uid, owner.gid);
      } catch {
        /* best effort */
      }
    }
  } finally {
    closeSync(fd);
  }
}

function readNoFollow(p: string): Buffer {
  const fd = openSync(p, FS.O_RDONLY | FS.O_NOFOLLOW);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export type GitrootLease = { root: string; hooksPath: string; holder: string };

/**
 * Install `hooksJson` at the SDK-resolved root of `cwd` for one holder (a run key).
 * Throws GitrootHookError (BOT_HOOK_REFUSED) on any symlink or verify failure;
 * on failure everything already changed is restored.
 */
export function acquireGitrootHooks(cwd: string, hooksJson: string, holder: string): GitrootLease {
  const root = sdkProjectRoot(cwd);
  const dir = manifestDir(root);
  const hooksPath = join(root, ".cursor", "hooks.json");
  const sha = createHash("sha256").update(hooksJson).digest("hex");
  return withLock(dir, () => {
    const managed = managedFor(root, cwd);
    for (const rel of managed) assertNoSymlink(root, join(root, rel));
    let m = readManifest(dir);
    if (m && m.hookSha256 !== sha) {
      // A different hook (another bot / secret) holds this root: only one at a time.
      if (m.holders.length) throw new GitrootHookError(`another bot run holds the hook at ${root}`);
    }
    if (!m) {
      const rootSt = lstatSync(root);
      const owner = { uid: rootSt.uid, gid: rootSt.gid };
      const createdDir = !existsSync(join(root, ".cursor"));
      const files: FileEntry[] = [];
      for (const [i, rel] of managed.entries()) {
        const p = join(root, rel);
        let st;
        try {
          st = lstatSync(p);
        } catch {
          files.push({ rel, existed: false });
          continue;
        }
        if (!st.isFile()) throw new GitrootHookError(`${p} is not a regular file`);
        const backup = `file${i}.bak`;
        writeFileSync(join(dir, backup), readNoFollow(p), { mode: 0o600 });
        files.push({ rel, existed: true, backup, mode: st.mode & 0o7777, uid: st.uid, gid: st.gid, atimeMs: st.atimeMs, mtimeMs: st.mtimeMs });
      }
      m = { version: 1, root, createdAt: Date.now(), createdDir, files, hookSha256: sha, holders: [] };
      // Durable manifest BEFORE touching the repo, so a crash is always recoverable.
      writeManifest(dir, m);
      try {
        if (createdDir) {
          mkdirSync(join(root, ".cursor"), { mode: 0o755 });
          try {
            if (typeof process.getuid === "function" && process.getuid() === 0) chownSync(join(root, ".cursor"), owner.uid, owner.gid);
          } catch {
            /* best effort */
          }
        }
        assertNoSymlink(root, hooksPath);
        writeNoFollow(hooksPath, hooksJson, 0o644, owner);
        for (const f of files) {
          if (f.rel.endsWith("hooks.json") || !f.existed) continue; // mcp.json + .claude settings
          const mcp = join(root, f.rel);
          assertNoSymlink(root, mcp);
          unlinkSync(mcp); // backed up above; restored after the run
        }
      } catch (e) {
        restoreFromManifest(dir, m);
        throw e instanceof GitrootHookError ? e : new GitrootHookError(`could not write ${hooksPath}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Verify (also on re-acquire): the file the SDK will read must be our exact bytes.
    try {
      assertNoSymlink(root, hooksPath);
      const got = readNoFollow(hooksPath);
      if (createHash("sha256").update(got).digest("hex") !== sha) throw new Error("content differs");
      for (const f of m.files) if (!f.rel.endsWith("hooks.json") && existsSync(join(root, f.rel))) throw new Error(`project ${f.rel} reappeared`);
    } catch (e) {
      if (!m.holders.length) restoreFromManifest(dir, m);
      throw e instanceof GitrootHookError ? e : new GitrootHookError(`hook at the SDK project root ${root} is not ours (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!m.holders.includes(holder)) m.holders.push(holder);
    writeManifest(dir, m);
    return { root, hooksPath, holder };
  });
}

/** Restore exactly what the manifest recorded, then drop the manifest dir contents. */
function restoreFromManifest(dir: string, m: Manifest): string[] {
  const problems: string[] = [];
  for (const f of m.files) {
    const p = join(m.root, f.rel);
    try {
      assertNoSymlink(m.root, dirname(p));
      let cur;
      try {
        cur = lstatSync(p);
      } catch {
        cur = null;
      }
      if (cur?.isSymbolicLink()) unlinkSync(p); // never write through a planted link
      if (!f.existed) {
        if (cur) unlinkSync(p);
        continue;
      }
      mkdirSync(dirname(p), { recursive: true });
      const data = readFileSync(join(dir, f.backup!));
      writeNoFollow(p, data, f.mode ?? 0o644, f.uid !== undefined ? { uid: f.uid, gid: f.gid ?? f.uid } : undefined);
      utimesSync(p, new Date(f.atimeMs ?? Date.now()), new Date(f.mtimeMs ?? Date.now()));
    } catch (e) {
      problems.push(`${p}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (m.createdDir) {
    try {
      rmdirSync(join(m.root, ".cursor")); // only if empty
    } catch {
      /* not empty (bot wrote something) – leave it */
    }
  }
  if (!problems.length) {
    for (const n of readdirSync(dir)) if (n !== "lock") rmSync(join(dir, n), { force: true });
  }
  return problems;
}

/** Drop one holder; the last one restores the root. Safe to call twice. */
export function releaseGitrootHooks(lease: GitrootLease): string[] {
  const dir = manifestDir(lease.root);
  if (!existsSync(dir)) return [];
  return withLock(dir, () => {
    const m = readManifest(dir);
    if (!m) return [];
    m.holders = m.holders.filter((h) => h !== lease.holder);
    if (m.holders.length) {
      writeManifest(dir, m);
      return [];
    }
    return restoreFromManifest(dir, m);
  });
}

/** Boot: restore every manifest a crash left behind. Returns roots restored and problems. */
export function recoverGitrootHooks(): { restored: string[]; problems: string[] } {
  const base = backupBase();
  const restored: string[] = [];
  const problems: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(base);
  } catch {
    return { restored, problems };
  }
  for (const n of names) {
    const dir = join(base, n);
    try {
      withLock(dir, () => {
        const m = readManifest(dir);
        if (!m) return;
        const p = restoreFromManifest(dir, m);
        if (p.length) problems.push(...p);
        else restored.push(m.root);
      });
    } catch (e) {
      problems.push(`${dir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { restored, problems };
}

/** In-process leases per run key (projectId:chatId). */
const leases = new Map<string, GitrootLease>();
export function holdRunLease(key: string, lease: GitrootLease): void {
  leases.set(key, lease);
}
export function runLease(key: string): GitrootLease | undefined {
  return leases.get(key);
}
export function releaseRunLease(key: string): string[] {
  const l = leases.get(key);
  if (!l) return [];
  leases.delete(key);
  return releaseGitrootHooks(l);
}
