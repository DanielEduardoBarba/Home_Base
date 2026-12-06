/**
 * 1.27 H9-PATH — one trusted `git` for the SDK worker and for our own checks.
 *
 * The SDK's project-root lookup runs `git rev-parse --show-toplevel` through
 * child_process.execFile("git", …, { env: {...process.env, …} }) (bundled/index.js:
 * I1 → QCr → G1.exec → aZe → o4().exec → i4("git", args, {env: wRt}); hRt spreads
 * the worker's process.env, PATH included). The worker's PATH comes from the
 * seat login env and starts with bot-writable ~/.local/bin, ~/.bun/bin and pnpm,
 * so a bot could plant a `git` there and steer the SDK to another repo's hooks.
 *
 * Fix: a Home Base-owned directory that is FIRST in the worker's PATH and holds
 * only a `git` symlink to the absolute system git resolved from fixed system
 * locations (never from PATH). Root deployments: /usr/share/homebased/trusted-bin
 * (root-owned, 0755, outside every home). Non-root installs: .runtime/trusted-bin
 * (same uid as the bot, so only protection against accidents; documented residual).
 */
import { accessSync, chmodSync, constants as FS, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { logWarn } from "./console_log";

/** Fixed locations only: never searched through PATH. */
export const SYSTEM_GIT_CANDIDATES = ["/usr/bin/git", "/usr/local/bin/git", "/bin/git", "/opt/homebrew/bin/git"] as const;

export class TrustedGitError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "TrustedGitError";
  }
}

export type TrustedGit = { dir: string; gitLink: string; target: string };

let cachedTarget: string | null | undefined;
let targetOverride: string | null = null;

/** Tests only: pretend the system git is elsewhere (or missing with ""). */
export function _setSystemGitForTests(path: string | null): void {
  targetOverride = path;
  cachedTarget = undefined;
}

/** The absolute system git, resolved once from fixed locations (cached; boot warms it). */
export function resolveSystemGit(): string | null {
  if (targetOverride !== null) return targetOverride || null;
  if (cachedTarget !== undefined) return cachedTarget;
  for (const c of SYSTEM_GIT_CANDIDATES) {
    try {
      const real = realpathSync(c);
      accessSync(real, FS.X_OK);
      if (statSync(real).isFile()) {
        cachedTarget = real;
        return real;
      }
    } catch {
      /* next */
    }
  }
  cachedTarget = null;
  return null;
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** Home Base-owned, not under any user's home. */
export function trustedBinDir(): string {
  const o = (process.env.HB_TRUSTED_BIN_DIR || "").trim();
  if (o) return resolve(o);
  if (isRoot()) return "/usr/share/homebased/trusted-bin";
  // .runtime is homebased's own (0700) folder.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { RUNTIME_DIR } = require("./config") as typeof import("./config");
  return join(RUNTIME_DIR, "trusted-bin");
}

function within(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(p + "/");
}

/**
 * Create (when we can) and verify the trusted dir. Throws TrustedGitError with
 * the cause on anything wrong: no system git, dir missing/symlinked/writable by
 * group or other, owned by someone other than root or this process's uid, under
 * a home dir, or `git` there not a symlink to the system git.
 */

function noteTrustedBinHeal(reason: string): void {
  logWarn(`trusted-bin self-healed: ${reason}`, "trusted-git");
}

export function ensureTrustedGit(): TrustedGit {
  const target = resolveSystemGit();
  if (!target) throw new TrustedGitError(`no system git found in ${SYSTEM_GIT_CANDIDATES.join(", ")}`);
  const dir = trustedBinDir();
  const gitLink = join(dir, "git");
  for (const h of new Set([process.env.HOME || "", homedir()].filter(Boolean))) {
    if (within(h, dir)) throw new TrustedGitError(`trusted git dir ${dir} is inside a home directory (${h})`);
  }
  let st = null as ReturnType<typeof lstatSync> | null;
  try {
    st = lstatSync(dir);
  } catch {
    st = null;
  }
  if (!st) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      chmodSync(dir, 0o755);
      st = lstatSync(dir);
      noteTrustedBinHeal(`directory missing, created ${dir}`);
    } catch (e) {
      throw new TrustedGitError(`cannot create trusted git dir ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new TrustedGitError(`trusted git dir ${dir} is not a plain directory`);
  // The entry: (re)create only when we are allowed to write here.
  let linkOk = false;
  let linkReason = "git link missing";
  try {
    const lst = lstatSync(gitLink);
    if (!lst.isSymbolicLink()) linkReason = "git link is not a symlink";
    else if (readlinkSync(gitLink) !== target) linkReason = `git link pointed at ${readlinkSync(gitLink)}, not ${target}`;
    else linkOk = true;
  } catch {
    linkReason = "git link missing";
    linkOk = false;
  }
  if (!linkOk) {
    try {
      try {
        unlinkSync(gitLink);
      } catch {
        /* none */
      }
      symlinkSync(target, gitLink);
      linkOk = readlinkSync(gitLink) === target;
      if (linkOk) noteTrustedBinHeal(linkReason);
    } catch (e) {
      throw new TrustedGitError(`trusted git ${gitLink} is missing or wrong and cannot be fixed here: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  st = lstatSync(dir);
  if ((st.mode & 0o022) !== 0) throw new TrustedGitError(`trusted git dir ${dir} is writable by group or other`);
  const me = typeof process.getuid === "function" ? process.getuid() : -1;
  if (st.uid !== 0 && st.uid !== me) throw new TrustedGitError(`trusted git dir ${dir} is owned by uid ${st.uid}, not root or this process`);
  if (!existsSync(dirname(dir))) throw new TrustedGitError(`parent of ${dir} is missing`);
  return { dir, gitLink, target };
}

/** Like `command -v name` against `pathStr` (execvp rules: first executable regular file). */
export function whichIn(pathStr: string, name: string): string | null {
  for (const entry of String(pathStr || "").split(":")) {
    const base = entry === "" ? "." : entry;
    const p = join(base, name);
    try {
      if (statSync(p).isFile()) {
        accessSync(p, FS.X_OK);
        return p;
      }
    } catch {
      /* next */
    }
  }
  return null;
}

/** What is wrong with `env`'s git, as the SDK will resolve it: [] only if it is exactly our trusted entry. */
export function gitResolutionProblems(env: Record<string, string | undefined>): string[] {
  let t: TrustedGit;
  try {
    t = ensureTrustedGit();
  } catch (e) {
    return [`the trusted git is not available (${e instanceof Error ? e.message : String(e)})`];
  }
  const found = whichIn(env.PATH || "", "git");
  if (found !== t.gitLink) {
    return [`under the worker PATH, \`git\` resolves to ${found ?? "nothing"}, not the trusted ${t.gitLink}; the SDK's project-root lookup would run it`];
  }
  return [];
}

/** `dir:rest` with dir first and no duplicate of it later. */
export function withTrustedFirst(pathStr: string, dir: string): string {
  const rest = String(pathStr || "").split(":").filter((p) => p && p !== dir);
  return [dir, ...rest].join(":");
}
