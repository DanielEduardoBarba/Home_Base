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

/** Same lookup as the SDK's I1: `git rev-parse --show-toplevel` from the cwd, else the cwd. */
export function sdkProjectRoot(cwd: string): string {
  try {
    // safe.directory=*: the SDK worker runs as the folder's owner and sees the repo even when
    // homebased (root) would hit "dubious ownership"; check what the worker will see.
    const r = Bun.spawnSync(["git", "-c", "safe.directory=*", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode === 0) {
      const top = new TextDecoder().decode(r.stdout).trim();
      if (top) return resolve(top);
    }
  } catch {
    /* not a repo / git missing */
  }
  return resolve(cwd);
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
