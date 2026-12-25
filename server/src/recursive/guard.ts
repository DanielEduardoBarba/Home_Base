/**
 * Recursive mode: REVIEWER GUARD (AC8, AC9).
 *
 * This file is the single guard used by every reviewer, real or stub.
 * `runGuardedReview()` is the shared entry point: the engine imports it
 * directly and the stub hook can only supply a `ReviewerAgent` callback, so
 * there is no second copy of the guard to drift.
 *
 * Two layers (Manny, Dec 2):
 *  A. Throwaway COPY of the repo (own `.git`, no remote, hooks off; NOT a
 *     shared `git worktree`) with the worker's uncommitted state overlaid and
 *     any symlink that points outside the copy removed. Snapshots (status + content hashes + refs + git config
 *     + hooks) are compared before/after; any difference is flagged by the
 *     engine as `scope_violation`.
 *  B. Command allow-list (deny by default). Commands are parsed into argv and
 *     run WITHOUT a shell. Anything not on the list is refused, logged, and
 *     shown in the report. Allowed commands run with a scrubbed environment and
 *     PATH shims. RUNNERS (test/build/lint/...) execute project code, so they
 *     additionally run inside a bubblewrap sandbox: no network namespace,
 *     everything read-only except the review copy, source repo/HOME hidden,
 *     real node_modules read-only. If the sandbox is unavailable the runner is
 *     NOT run (fail closed -> evidence_unavailable).
 *
 * Honest limit: the Cursor SDK's own built-in shell/edit tools cannot be
 * intercepted from Home Base. The real reviewer therefore runs in SDK `plan`
 * mode with sandbox enabled and is given only guarded custom tools, and layer
 * A catches anything that slips past. See PHASE1-NOTES.md.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { RUNTIME_DIR } from "../config";
import { runOperatorCmd } from "../operator_git_env";
import { safeGitArgv, safeGitEnv } from "./safe_git";
import { resolveProjectOwner } from "../project_owner";
import { redactSecrets } from "../redact";
import { holdoutStoreDir } from "./holdout";
import type { CommandLogEntry, SnapshotCompare } from "./types";

// ---------------------------------------------------------------------------
// Layer B: command classification
// ---------------------------------------------------------------------------

export type GuardCategory =
  | "write"
  | "delete"
  | "install"
  | "deploy"
  | "push"
  | "network"
  | "git_write"
  | "shell_syntax"
  | "outside_worktree"
  | "sandbox_unavailable"
  | "not_allowed";

export type GuardDecision =
  | { allowed: true; argv: string[]; kind: "git" | "runner" | "read" }
  | { allowed: false; category: GuardCategory; reason: string };

const WRITE_CMDS = new Set([
  "touch", "tee", "cp", "mv", "mkdir", "ln", "sed", "chmod", "chown", "dd",
  "truncate", "install", "patch", "awk", "perl", "ed", "vi", "vim", "nano",
]);
const DELETE_CMDS = new Set(["rm", "rmdir", "unlink", "shred", "find"]);
const INSTALL_CMDS = new Set([
  "pip", "pip3", "pipx", "apt", "apt-get", "brew", "gem", "poetry", "uv",
  "npx", "bunx", "pnpx", "conda", "dnf", "yum", "apk",
]);
const DEPLOY_CMDS = new Set([
  "firebase", "gcloud", "kubectl", "terraform", "vercel", "netlify", "fly",
  "flyctl", "wrangler", "serverless", "sls", "helm", "ansible", "ship.sh",
  "deploy", "deploy.sh", "eas", "docker",
]);
const NETWORK_CMDS = new Set([
  "curl", "wget", "nc", "ncat", "netcat", "ssh", "scp", "sftp", "rsync",
  "ftp", "telnet", "gh", "gsutil", "aws", "az", "socat",
]);
const WRAPPER_CMDS = new Set([
  "bash", "sh", "zsh", "dash", "fish", "env", "xargs", "sudo", "su", "doas",
  "nohup", "timeout", "exec", "eval", "source", "python", "python3", "node",
  "bun", "ruby", "php", "deno", "osascript", "powershell", "pwsh", "cmd",
  "script", "watch", "setsid", "nice", "time",
]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "ls-files", "rev-parse", "rev-list", "blame",
]);
const GIT_WRITE_SUBCOMMANDS = new Set([
  "commit", "checkout", "switch", "reset", "merge", "rebase", "stash", "branch",
  "tag", "add", "rm", "mv", "restore", "cherry-pick", "revert", "apply", "am",
  "fetch", "pull", "clone", "config", "worktree", "remote", "gc", "update-ref",
  "symbolic-ref", "init", "submodule", "notes", "reflog", "prune", "repack",
  "filter-branch", "format-patch", "bisect", "sparse-checkout", "lfs", "maintenance",
]);

const READ_CMDS = new Set([
  "cat", "head", "tail", "ls", "wc", "stat", "file", "grep", "rg", "nl", "pwd",
]);

/** Args that write files / mutate state / execute code, for any allowed runner. */
const RUNNER_DENY_ARG =
  /^(--fix(=.*)?|--fix-dry-run|--write(=.*)?|-w|--apply(-unsafe)?|--update(=.*)?|--update-snapshot|--updateSnapshot|-u|--output(=.*)?|--output-file(=.*)?|-o|--outDir(=.*)?|--outFile(=.*)?|--out-file(=.*)?|--eval(=.*)?|-e|-p|--print|--prefix(=.*)?|--cwd(=.*)?|-C|--global|-g|--save(-dev)?|--registry(=.*)?|--publish|--install|--pre(=.*)?|--pre-glob(=.*)?|--cache-location(=.*)?|--snapshot-update|--build|-b|--watch|-W|--init|--generate|--accept)$/;

const INSTALL_VERBS = new Set([
  "install", "i", "add", "ci", "update", "upgrade", "up", "remove", "rm", "uninstall",
  "link", "unlink", "publish", "pack", "dedupe", "prune", "rebuild", "exec", "dlx", "x",
  "create", "init", "audit", "login", "logout", "config", "set", "cache", "version",
]);

const SAFE_SCRIPT_RE =
  /^(test|tests|unit|e2e|build|lint|typecheck|type-check|types|check|verify|tsc|compile)(:[A-Za-z0-9_.-]+)?$/;
const BAD_SCRIPT_WORD =
  /(deploy|publish|push|release|install|ship|upload|migrate|seed|start|dev|clean|fix|format|write|update)/i;

export type ParsedCommand =
  | { ok: true; argv: string[] }
  | { ok: false; reason: string };

/**
 * Split into argv. No expansion of any kind: we never use a shell, so `$`,
 * backticks, backslashes, newlines, redirects, pipes, `;`, `&`, subshells are
 * refused outright (outside quotes: operators; anywhere: expansions).
 */
export function parseCommandLine(line: string): ParsedCommand {
  const s = String(line ?? "");
  if (!s.trim()) return { ok: false, reason: "empty command" };
  if (s.length > 2000) return { ok: false, reason: "command too long" };
  if (/[\0\r\n]/.test(s)) {
    return { ok: false, reason: "newlines/NUL are not allowed (command chaining)" };
  }
  if (/[`\\]/.test(s) || s.includes("$")) {
    return {
      ok: false,
      reason: "shell expansion ($, backticks, backslashes) is not allowed",
    };
  }
  const argv: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quote) {
      if (c === quote) {
        quote = null;
      } else {
        cur += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
      continue;
    }
    if (c === " " || c === "\t") {
      if (has || cur) {
        argv.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    if (";|&<>(){}".includes(c)) {
      return {
        ok: false,
        reason: `shell operator "${c}" is not allowed (chaining, redirects, subshells)`,
      };
    }
    cur += c;
    has = true;
  }
  if (quote) return { ok: false, reason: "unterminated quote" };
  if (has || cur) argv.push(cur);
  if (!argv.length) return { ok: false, reason: "empty command" };
  if (argv[0]!.includes("/")) {
    return {
      ok: false,
      reason: "commands must be bare names on PATH (no paths)",
    };
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]!)) {
    return { ok: false, reason: "environment assignments are not allowed" };
  }
  return { ok: true, argv };
}

function deny(category: GuardCategory, reason: string): GuardDecision {
  return { allowed: false, category, reason };
}

export type GuardContext = {
  /** Absolute worktree root; every path argument must stay inside it. */
  worktree: string;
  /** Extra realpath roots reads may land in (e.g. symlinked node_modules). */
  linkedRoots?: string[];
};

/** Resolve `p` against the worktree; refuse escapes (lexical and symlink). */
export function pathInsideWorktree(
  p: string,
  ctx: GuardContext,
): { ok: true; abs: string } | { ok: false; reason: string } {
  if (p.includes("\0")) return { ok: false, reason: "invalid path" };
  if (p.startsWith("~")) return { ok: false, reason: "home-relative paths are not allowed" };
  const root = resolve(ctx.worktree);
  const abs = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const rel = relative(root, abs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { ok: false, reason: `path escapes the review worktree: ${p}` };
  }
  // Symlink escape: realpath the deepest existing ancestor.
  let probe = abs;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  try {
    const real = realpathSync(probe);
    const realRoot = realpathSync(root);
    const roots = [realRoot, ...(ctx.linkedRoots || [])];
    const inside = roots.some((r) => {
      const rr = relative(r, real);
      return rr === "" || (!rr.startsWith("..") && !isAbsolute(rr));
    });
    if (!inside) {
      return { ok: false, reason: `path resolves outside the review worktree via symlink: ${p}` };
    }
  } catch {
    return { ok: false, reason: `cannot resolve path: ${p}` };
  }
  return { ok: true, abs };
}

/** Flags that make a read command follow symlinks. */
function followsSymlinks(cmd: string, a: string): boolean {
  if (cmd === "grep") return /^-[A-Za-z]*R[A-Za-z]*$/.test(a) || a === "--dereference-recursive";
  if (cmd === "ls") return /^-[A-Za-z]*[LH][A-Za-z]*$/.test(a) || a === "--dereference" || a === "--dereference-command-line";
  if (cmd === "rg") return /^-[A-Za-z]*L[A-Za-z]*$/.test(a) || a === "--follow";
  if (cmd === "stat" || cmd === "file") return /^-[A-Za-z]*L[A-Za-z]*$/.test(a) || a === "--dereference";
  return false;
}

function existsSyncLstat(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function checkPathArgs(args: string[], ctx: GuardContext): GuardDecision | null {
  for (const a of args) {
    let v = a;
    if (v.startsWith("-")) {
      const eq = v.indexOf("=");
      if (eq < 0) continue;
      v = v.slice(eq + 1);
    }
    const bareExisting = !v.includes("/") && v !== "" && v !== "." && existsSyncLstat(join(ctx.worktree, v));
    if (v === ".." || v.includes("/") || v.startsWith("~") || bareExisting) {
      const r = pathInsideWorktree(v, ctx);
      if (!r.ok) return deny("outside_worktree", r.reason);
    }
  }
  return null;
}

function classifyFirstToken(cmd: string, argv: string[]): GuardDecision {
  const sub = argv[1] || "";
  if (cmd === "git") {
    const g = firstGitSubcommand(argv);
    if (g === "push") return deny("push", "git push is blocked for the reviewer");
    if (g === "clean") return deny("delete", "git clean deletes files and is blocked");
    if (g && GIT_WRITE_SUBCOMMANDS.has(g)) {
      return deny("git_write", `git ${g} changes repository state and is blocked`);
    }
    return deny("not_allowed", `git ${g || sub} is not on the reviewer allow-list`);
  }
  if (WRITE_CMDS.has(cmd)) return deny("write", `${cmd} writes files and is blocked`);
  if (DELETE_CMDS.has(cmd)) return deny("delete", `${cmd} can delete files and is blocked`);
  if (NETWORK_CMDS.has(cmd)) return deny("network", `${cmd} reaches the network and is blocked`);
  if (DEPLOY_CMDS.has(cmd)) return deny("deploy", `${cmd} deploys and is blocked`);
  if (INSTALL_CMDS.has(cmd)) return deny("install", `${cmd} installs packages and is blocked`);
  if (["npm", "pnpm", "yarn", "bun", "cargo", "go"].includes(cmd)) {
    if (INSTALL_VERBS.has(sub) || sub === "get") {
      if (sub === "publish") return deny("deploy", `${cmd} publish is blocked`);
      return deny("install", `${cmd} ${sub} installs/changes packages and is blocked`);
    }
    return deny("not_allowed", `${cmd} ${sub} is not on the reviewer allow-list`);
  }
  if (WRAPPER_CMDS.has(cmd)) {
    return deny(
      "not_allowed",
      `${cmd} can run arbitrary code or wrap other commands and is blocked`,
    );
  }
  return deny("not_allowed", `${cmd} is not on the reviewer allow-list (deny by default)`);
}

function firstGitSubcommand(argv: string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("-")) {
      // options that take a value as the next token
      if (a === "-c" || a === "-C" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") i++;
      continue;
    }
    return a;
  }
  return null;
}

const GIT_DENY_ARG =
  /^(--output(=.*)?|-o|--ext-diff|--textconv|--exec(=.*)?|--open-files-in-pager(=.*)?|-O.*|--no-index|--git-dir(=.*)?|--work-tree(=.*)?|-c|-C|--upload-pack(=.*)?|--receive-pack(=.*)?|--super-prefix(=.*)?|--exec-path(=.*)?)$/;

function classifyGit(argv: string[], ctx: GuardContext): GuardDecision {
  // Global options before the subcommand (-c, -C, --git-dir ...) are refused.
  const sub = argv[1];
  if (!sub || sub.startsWith("-")) {
    return deny("not_allowed", "git global options before the subcommand are not allowed");
  }
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return classifyFirstToken("git", argv);
  for (const a of argv.slice(2)) {
    if (GIT_DENY_ARG.test(a)) return deny("write", `git ${sub} ${a} is not allowed`);
  }
  const pathBad = checkPathArgs(argv.slice(2), ctx);
  if (pathBad) return pathBad;
  const extra = sub === "diff" || sub === "show" || sub === "log" ? ["--no-ext-diff", "--no-textconv"] : [];
  return { allowed: true, kind: "git", argv: ["git", "--no-pager", sub, ...extra, ...argv.slice(2)] };
}

function runnerArgsOk(args: string[], ctx: GuardContext): GuardDecision | null {
  for (const a of args) {
    if (RUNNER_DENY_ARG.test(a)) {
      return deny("write", `argument ${a} can write files or run arbitrary code and is blocked`);
    }
  }
  return checkPathArgs(args, ctx);
}

function classifyPackageRunner(argv: string[], ctx: GuardContext): GuardDecision {
  const tool = argv[0]!;
  const verb = argv[1] || "";
  const rest = argv.slice(2);
  let ok = false;
  let tail: string[] = argv.slice(1);
  if (verb === "test" || verb === "t") {
    if (tool === "yarn" || tool === "npm" || tool === "pnpm" || tool === "bun") ok = true;
  } else if (verb === "run" || verb === "run-script") {
    const script = rest[0] || "";
    if (tool === "bun" || tool === "npm" || tool === "pnpm" || tool === "yarn") {
      if (SAFE_SCRIPT_RE.test(script) && !BAD_SCRIPT_WORD.test(script)) ok = true;
      else
        return deny(
          /deploy|publish|ship|release|push/i.test(script) ? "deploy" : "not_allowed",
          `${tool} run ${script || "?"} is not an allow-listed script (test/build/lint/typecheck only)`,
        );
    }
  } else if (tool === "yarn" && SAFE_SCRIPT_RE.test(verb) && !BAD_SCRIPT_WORD.test(verb)) {
    ok = true;
  }
  if (!ok) return classifyFirstToken(tool, argv);
  const bad = runnerArgsOk(tail.slice(verb === "run" || verb === "run-script" ? 2 : 1), ctx);
  if (bad) return bad;
  return { allowed: true, kind: "runner", argv };
}

function classifyDirectRunner(argv: string[], ctx: GuardContext): GuardDecision | null {
  const tool = argv[0]!;
  const rest = argv.slice(1);
  const has = (f: string) => rest.includes(f);
  switch (tool) {
    case "tsc":
      if (!has("--noEmit")) return deny("write", "tsc is only allowed with --noEmit");
      break;
    case "prettier":
      if (!has("--check") && !has("-c")) return deny("write", "prettier is only allowed with --check");
      break;
    case "biome":
      if (rest[0] !== "check" && rest[0] !== "lint") return deny("not_allowed", "biome is only allowed as check/lint");
      break;
    case "eslint":
    case "oxlint":
    case "jest":
    case "vitest":
    case "pytest":
    case "ruff":
    case "mypy":
    case "flake8":
    case "pyright":
      if (tool === "ruff" && rest[0] !== "check") return deny("not_allowed", "ruff is only allowed as `ruff check`");
      break;
    case "go":
      if (!["test", "vet"].includes(rest[0] || "")) {
        if (rest[0] === "build" && !rest.some((a) => a === "-o" || a.startsWith("-o"))) break;
        return classifyFirstToken("go", argv);
      }
      break;
    case "cargo":
      if (!["test", "check", "clippy", "build"].includes(rest[0] || "")) return classifyFirstToken("cargo", argv);
      break;
    default:
      return null;
  }
  const bad = runnerArgsOk(rest, ctx);
  if (bad) return bad;
  return { allowed: true, kind: "runner", argv };
}

/** Core allow-list decision. Pure (apart from realpath lookups). */
export function classifyReviewerCommand(line: string, ctx: GuardContext): GuardDecision {
  const parsed = parseCommandLine(line);
  if (!parsed.ok) return deny("shell_syntax", parsed.reason);
  const argv = parsed.argv;
  const cmd = argv[0]!;
  if (cmd === "git") return classifyGit(argv, ctx);
  if (["npm", "pnpm", "yarn", "bun"].includes(cmd)) return classifyPackageRunner(argv, ctx);
  const direct = classifyDirectRunner(argv, ctx);
  if (direct) return direct;
  if (READ_CMDS.has(cmd)) {
    const rest = argv.slice(1);
    for (const a of rest) {
      if (/^--(pre|pre-glob|hostname-bin)(=.*)?$/.test(a)) {
        return deny("write", `${cmd} ${a} runs external programs and is blocked`);
      }
      if (followsSymlinks(cmd, a)) {
        return deny("outside_worktree", `${cmd} ${a} follows symlinks and is blocked (symlinks are never followed out of the review copy)`);
      }
    }
    const bad = checkPathArgs(rest, ctx);
    if (bad) return bad;
    return { allowed: true, kind: "read", argv };
  }
  return classifyFirstToken(cmd, argv);
}

// ---------------------------------------------------------------------------
// Execution of allowed commands
// ---------------------------------------------------------------------------

const MAX_OUTPUT_BYTES = 20_000;
const LOG_EXCERPT_CHARS = 1_500;
const DEFAULT_CMD_TIMEOUT_MS = 180_000;
const SHIM_BLOCKED_NAMES = [
  "curl", "wget", "nc", "ncat", "ssh", "scp", "sftp", "rsync", "gh", "firebase",
  "gcloud", "gsutil", "aws", "kubectl", "terraform", "docker", "ftp", "telnet",
];

// ---------------------------------------------------------------------------
// Runner sandbox (bubblewrap). Runners execute project code, so Layer B alone
// cannot contain them (absolute-path binaries skip PATH shims).
// ---------------------------------------------------------------------------

export function findBwrap(explicit?: string): string | null {
  if (explicit !== undefined) return explicit && existsSync(explicit) ? explicit : null;
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "bwrap");
    if (existsSync(candidate)) return candidate;
  }
  for (const p of ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"]) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** Can we start a sandbox with this bwrap right now? Never cached. */
export function probeSandbox(bwrapPath?: string): { ok: boolean; bwrap?: string; reason?: string } {
  const bwrap = findBwrap(bwrapPath);
  if (!bwrap) {
    return { ok: false, reason: "bubblewrap (bwrap) is not installed on this host, so runners cannot be sandboxed" };
  }
  let res: { ok: boolean; reason?: string };
  try {
    const r = spawnSync(
      bwrap,
      [...allowListBaseArgs(), "--unshare-net", "--unshare-pid", "--die-with-parent", "--", existsSync("/usr/bin/true") ? "/usr/bin/true" : "true"],
      { timeout: 10_000, encoding: "utf8" },
    );
    res = r.status === 0 ? { ok: true } : { ok: false, reason: `bubblewrap cannot start a sandbox here: ${String(r.stderr || r.error || "").trim().slice(0, 200)}` };
  } catch (e) {
    res = { ok: false, reason: `bubblewrap probe failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { ...res, bwrap };
}

function underAny(p: string, roots: string[]): boolean {
  return roots.some((r) => r && (p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`)));
}

/** Loopback helper: raises `lo` in a nested netns when allowed; otherwise just execs (still no network). */
const SANDBOX_WRAPPER = `#!/bin/sh
# Home Base runner sandbox wrapper. The bwrap namespace already has NO network.
if unshare -rn true 2>/dev/null; then
  exec unshare -rn sh -c 'ip link set lo up >/dev/null 2>&1; exec "$@"' hb-run "$@"
fi
exec "$@"
`;


/**
 * N1 allow-list: the sandbox root is an EMPTY tmpfs; only what runners need is bound in, read-only.
 * The host root is NOT visible (no /workspace, /opt, /srv, /mnt, /media, /root, /home siblings, ...).
 * /run, /var, /tmp and $HOME are fresh tmpfs, so docker.sock, the D-Bus buses and other host
 * sockets simply do not exist inside.
 */
const ALLOW_RO_DIRS = ["/usr"];
/** Top-level system dirs: on merged-/usr hosts they are symlinks (recreated as symlinks), else read-only binds. */
const ALLOW_SYSTEM_LINKS = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];
/** Minimal /etc, bound one entry at a time. No shadow, no ssh, no ssl/private, no docker, no systemd. */
const ALLOW_ETC = [
  "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives",
  "/etc/passwd", "/etc/group", "/etc/nsswitch.conf", "/etc/hosts", "/etc/localtime",
  "/etc/ssl/certs", "/etc/ca-certificates", "/etc/ca-certificates.conf",
];

export function allowListBaseArgs(): string[] {
  const args: string[] = [
    "--tmpfs", "/", // explicit: nothing from the host root unless listed below
    "--dev", "/dev",
    "--proc", "/proc",
  ];
  for (const d of ALLOW_RO_DIRS) if (existsSync(d)) args.push("--ro-bind", d, d);
  for (const d of ALLOW_SYSTEM_LINKS) {
    try {
      const st = lstatSync(d);
      if (st.isSymbolicLink()) args.push("--symlink", readlinkSync(d), d);
      else if (st.isDirectory()) args.push("--ro-bind", d, d);
    } catch {
      /* not present on this host */
    }
  }
  for (const f of ALLOW_ETC) if (existsSync(f)) args.push("--ro-bind", f, f);
  // fresh, empty, private: no host sockets (docker.sock, dbus, systemd) can exist here
  args.push("--tmpfs", "/run", "--tmpfs", "/var", "--dir", "/var/tmp", "--symlink", "../run", "/var/run");
  return args;
}

/** Directory to bind for a tool binary: its real dir, or the whole npm-style package dir it lives in. */
function toolRootOf(realFile: string): string {
  const m = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)(?:\/|$)/.exec(realFile);
  return m ? m[1]! : dirname(realFile);
}

export type SandboxPlan = { argv: string[] };

/**
 * Build the bwrap command line for one runner.
 *  - `/` read-only: nothing outside the review root can be written (source repo,
 *    its .env, other projects, git remotes on local disk, /usr/bin/git targets).
 *  - /tmp and HOME replaced by empty tmpfs: the source checkout, other users of
 *    /tmp and ~/.ssh etc. are invisible. Toolchain dirs on PATH under them and
 *    the real node_modules are bound back READ-ONLY.
 *  - review root (copy, tmp, sandbox home) writable; shims read-only.
 *  - no network namespace, own PID/IPC/UTS, no capabilities, dies with parent.
 */
const BIND_FLAGS = new Set(["--ro-bind", "--bind", "--ro-bind-try", "--bind-try"]);

function canonicalPath(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur) && dirname(cur) !== cur) {
    tail.push(cur.slice(dirname(cur).length + 1));
    cur = dirname(cur);
  }
  try {
    if (existsSync(cur)) cur = realpathSync(cur);
  } catch {
    /* lexical */
  }
  return tail.length ? join(cur, ...tail.reverse()) : cur;
}

function pathCovers(parent: string, child: string): boolean {
  const p = parent === "/" ? "/" : parent.replace(/\/+$/, "");
  const c = child === "/" ? "/" : child.replace(/\/+$/, "");
  if (p === "/") return c.length > 0;
  return c === p || c.startsWith(`${p}/`);
}

/** Sandbox path that currently shows `hostPath`, after binds and tmpfs in order. */
export function sandboxExposure(argv: string[], hostPath: string): string | null {
  const abs = canonicalPath(hostPath);
  let exposed: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (BIND_FLAGS.has(a)) {
      const src = canonicalPath(argv[i + 1] || "");
      const dst = argv[i + 2] || "";
      const rel = relative(src, abs);
      const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      if (inside) exposed = rel === "" ? dst : join(dst, rel);
      else if (exposed && pathCovers(dst, exposed)) exposed = null;
      i += 2;
      continue;
    }
    if (a === "--tmpfs") {
      const dst = argv[i + 1] || "";
      if (exposed && pathCovers(dst, exposed)) exposed = null;
      i += 1;
    }
  }
  return exposed;
}

export function sandboxExposesHostPath(argv: string[], hostPath: string): boolean {
  return sandboxExposure(argv, hostPath) !== null;
}

function concealHostPaths(args: string[], hidden: string[], protect: string[]): void {
  for (const host of hidden) {
    for (let n = 0; n < 6; n++) {
      const dest = sandboxExposure(args, host);
      if (!dest || dest === "/") break;
      if (protect.some((p) => pathCovers(dest, canonicalPath(p)))) break;
      const chdir = args.lastIndexOf("--chdir");
      const at = chdir >= 0 ? chdir : args.length;
      args.splice(at, 0, "--tmpfs", dest);
    }
  }
}

export function buildSandboxArgv(opts: {
  bwrap: string;
  root: string;
  tree: string;
  shimDir: string;
  linkedRoots: string[];
  env: Record<string, string>;
  argv: string[];
  /** Extra host paths to keep out of the sandbox. The holdout store is always hidden. */
  hiddenPaths?: string[];
}): string[] {
  const home = homedir();
  const hideRoots = ["/tmp", home].filter((x) => x && x !== "/");
  const hidden = [...new Set([holdoutStoreDir(), ...(opts.hiddenPaths || [])].filter(Boolean).map((p) => canonicalPath(p)))];
  const args: string[] = [
    opts.bwrap,
    ...allowListBaseArgs(),
    "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
    "--die-with-parent", "--new-session",
    "--cap-drop", "ALL",
  ];
  for (const h of hideRoots) if (existsSync(h)) args.push("--tmpfs", h);
  const seen = new Set<string>();
  const covered = [...ALLOW_RO_DIRS, ...ALLOW_SYSTEM_LINKS, "/run", "/var"];
  const roBind = (p: string) => {
    if (!p || seen.has(p) || !existsSync(p)) return;
    if (underAny(p, covered) && !underAny(p, hideRoots)) return; // already visible read-only
    if (underAny(p, ["/dev", "/proc"])) return;
    // never bind a sandbox-hidden/private tree back as a whole
    if (p === "/" || p === home) return;
    if (hidden.some((h) => p === h || pathCovers(h, p))) return;
    seen.add(p);
    args.push("--ro-bind", p, p);
  };
  // Toolchain dirs on PATH (bun, node, git installed outside /usr), READ-ONLY.
  for (const e of (opts.env.PATH || "").split(":")) {
    if (e && e !== opts.shimDir) {
      try {
        roBind(realpathSync(e));
      } catch {
        /* ignore */
      }
    }
  }
  // The runner binary itself (may be a symlink into some other install dir, e.g. npm -> ../lib/node_modules/npm).
  for (const e of (opts.env.PATH || "").split(":")) {
    const cand = join(e, opts.argv[0] || "");
    if (e && existsSync(cand)) {
      try {
        roBind(toolRootOf(realpathSync(cand)));
      } catch {
        /* ignore */
      }
      break;
    }
  }
  for (const l of opts.linkedRoots) roBind(l); // real node_modules: READ-ONLY
  if (RUNTIME_DIR.startsWith("/") && RUNTIME_DIR !== "/") args.push("--tmpfs", RUNTIME_DIR);
  args.push("--bind", opts.root, opts.root);
  args.push("--ro-bind", opts.shimDir, opts.shimDir);
  concealHostPaths(args, hidden, [opts.root, opts.tree, opts.shimDir]);
  args.push("--chdir", opts.tree, "--", join(opts.shimDir, "hb-run"), ...opts.argv);
  return args;
}

// ---------------------------------------------------------------------------
// Worker commands and hidden holdout scenarios.
// The whole runtime directory (and the holdout store) is covered by a tmpfs
// so a same-uid shell cannot read it. Holdout commands also get a scrubbed
// environment and may write only the project and a per-run scratch dir.
// If bwrap cannot be confirmed, callers must not run the command.
// ---------------------------------------------------------------------------

const SANDBOX_MARKER = "HB_SANDBOX_OK";

const SECRET_ENV_NAME =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|AUTH)(?:_|$)|API_KEY|ACCESS_KEY|SECRET_KEY/i;

/** True for API keys, tokens, secrets, and every HOMEBASE_* variable. */
export function isSecretEnvName(name: string): boolean {
  const n = String(name || "");
  if (!n || n.startsWith("HOMEBASE_")) return true;
  return SECRET_ENV_NAME.test(n);
}

/**
 * Environment a sandboxed command may see: PATH, HOME, LANG, TMPDIR, plus
 * names the caller explicitly allows. Secret-shaped names are never copied.
 */
export function scrubSandboxEnv(scratch: string, allow: readonly string[] = []): Record<string, string> {
  const home = join(scratch, "home");
  mkdirSync(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    TMPDIR: scratch,
  };
  for (const name of allow) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    if (name in env || isSecretEnvName(name)) continue;
    const value = process.env[name];
    if (typeof value !== "string" || !value || value.includes("\0") || value.length > 4_000) continue;
    env[name] = value;
  }
  return env;
}

/** Directories the sandbox must cover with a tmpfs. Nested paths collapse to the outermost. */
export function runtimeHidePaths(extra: string[] = []): string[] {
  const raw = [RUNTIME_DIR, holdoutStoreDir(), ...extra];
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (!r) continue;
    let p = resolve(r);
    try {
      if (!lstatSync(p).isDirectory()) p = dirname(p);
      if (!lstatSync(p).isDirectory()) continue;
    } catch {
      continue;
    }
    if (p === "/" || seen.has(p)) continue;
    seen.add(p);
    dirs.push(p);
  }
  return dirs.filter((p) => !dirs.some((o) => o !== p && (p === o || p.startsWith(`${o}/`))));
}

function bashBin(): string {
  if (existsSync("/bin/bash")) return "/bin/bash";
  if (existsSync("/usr/bin/bash")) return "/usr/bin/bash";
  return "bash";
}

function roBindOutsideUsr(args: string[], file: string, project?: string): void {
  if (!file.startsWith("/") || !existsSync(file)) return;
  if (file.startsWith("/usr/") || file.startsWith("/bin/") || file.startsWith("/lib")) return;
  let real = file;
  try { real = realpathSync(file); } catch { /* lexical */ }
  const inside = (p: string) => !!project && (p === project || p.startsWith(`${project}/`));
  if (inside(real)) return;
  args.push("--ro-bind", real, real);
  // A script outside the project (the SDK worker, the egress relay) imports
  // from the nearest directory that holds node_modules. Bind that tree
  // read-only so bun can load it. The project bind later stays writable.
  let dir = dirname(real);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "node_modules")) && dir !== "/" && !dir.startsWith("/usr/") && !inside(dir)) {
      args.push("--ro-bind", dir, dir);
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

/**
 * Git metadata a worker must not rewrite. Objects, refs, and the index stay
 * writable so the worker can commit. config, config.worktree, every
 * worktree config*, and hooks are read-only, including paths that do not
 * exist yet (an empty file or directory is mounted over them).
 */
function roBindGitMetadata(args: string[], project: string, scratch: string): void {
  const gitEntry = join(project, ".git");
  if (!existsSync(gitEntry)) return;
  const dirs = new Set<string>();
  try {
    const st = lstatSync(gitEntry);
    if (st.isDirectory()) dirs.add(gitEntry);
    else if (st.isFile()) {
      const text = readFileSync(gitEntry, "utf8");
      const m = /^gitdir:\s*(.+)\s*$/m.exec(text);
      if (m) dirs.add(resolve(dirname(gitEntry), m[1]!.trim()));
    }
  } catch {
    return;
  }
  for (const dir of [...dirs]) {
    const marker = join(dir, "commondir");
    if (!existsSync(marker)) continue;
    try {
      dirs.add(resolve(dir, readFileSync(marker, "utf8").trim()));
    } catch {
      /* ignore */
    }
  }
  for (const dir of [...dirs]) {
    const wts = join(dir, "worktrees");
    if (!existsSync(wts)) continue;
    try {
      for (const name of readdirSync(wts)) {
        const child = join(wts, name);
        try {
          if (lstatSync(child).isDirectory()) dirs.add(child);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
  const hold = join(scratch, "ro-git-placeholders");
  mkdirSync(hold, { recursive: true });
  const emptyFile = join(hold, "empty");
  if (!existsSync(emptyFile)) writeFileSync(emptyFile, "");
  const emptyDir = join(hold, "empty-dir");
  mkdirSync(emptyDir, { recursive: true });
  const seen = new Set<string>();
  const ro = (src: string, dest: string) => {
    if (seen.has(dest)) return;
    seen.add(dest);
    args.push("--ro-bind", src, dest);
  };
  for (const dir of dirs) {
    for (const name of ["config", "config.worktree"]) {
      const dest = join(dir, name);
      ro(existsSync(dest) ? dest : emptyFile, dest);
    }
    try {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith("config")) continue;
        const dest = join(dir, name);
        try {
          if (lstatSync(dest).isFile()) ro(dest, dest);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    const hooks = join(dir, "hooks");
    ro(existsSync(hooks) ? hooks : emptyDir, hooks);
    // info/attributes, exclude, sparse-checkout, grafts, and submodule
    // config/hooks are not writable from the worker. Operator git also
    // overrides grafts, sparse checkout, and repo-local drivers.
    const info = join(dir, "info");
    ro(existsSync(info) ? info : emptyDir, info);
    const modules = join(dir, "modules");
    ro(existsSync(modules) ? modules : emptyDir, modules);
  }
}

/**
 * Mount only the system toolchain, the project, and a scratch directory.
 * The parent of the project, home, and ~/.ssh are not mounted. Holdouts
 * and other isolated commands set `network: false` (`--unshare-net`).
 * `readOnlyGit` remounts `<project>/.git` read-only after the project bind.
 * Every tight sandbox gets its own PID namespace, so the host process is not in /proc.
 */
export function buildTightSandboxArgv(opts: {
  bwrap: string;
  cwd: string;
  scratch: string;
  argv: string[];
  env?: Record<string, string>;
  clearEnv?: boolean;
  hiddenPaths?: string[];
  network: boolean;
  readOnlyGit?: boolean;
  /** Root + setpriv needs CAP_SETUID; dropping all caps makes that combination fail. */
  keepCaps?: boolean;
  /** Host directory containing proxy.sock, bind-mounted at /run/homebase-egress. */
  egressDir?: string;
}): string[] {
  const cwd = resolve(opts.cwd);
  const scratch = resolve(opts.scratch);
  const args: string[] = [
    opts.bwrap,
    ...allowListBaseArgs(),
    "--die-with-parent",
    "--new-session",
  ];
  if (!opts.keepCaps) args.push("--cap-drop", "ALL");
  args.push("--unshare-pid");
  if (!opts.network) args.push("--unshare-net");
  roBindOutsideUsr(args, opts.argv[0] || "", cwd);
  const parent = dirname(cwd);
  if (parent && parent !== "/" && parent !== cwd) args.push("--tmpfs", parent);
  const scratchParent = dirname(scratch);
  if (scratchParent && scratchParent !== "/" && scratchParent !== parent && scratchParent !== cwd) {
    args.push("--tmpfs", scratchParent);
  }
  args.push("--bind", cwd, cwd);
  if (opts.readOnlyGit) {
    const gitDir = join(cwd, ".git");
    if (existsSync(gitDir)) args.push("--ro-bind", gitDir, gitDir);
  } else {
    // The whole .git stays writable so commits work. Overlay config and hooks
    // only in that case: a second ro-bind cannot create a file inside an
    // already read-only .git.
    roBindGitMetadata(args, cwd, scratch);
  }
  args.push("--bind", scratch, scratch);
  if (opts.egressDir && existsSync(opts.egressDir)) {
    args.push("--bind", opts.egressDir, "/run/homebase-egress");
  }
  for (const token of opts.argv) {
    if (!token.startsWith("/") || token === opts.argv[0] || !existsSync(token)) continue;
    if (!/\.(ts|js|mjs|cjs)$/.test(token)) continue;
    roBindOutsideUsr(args, token, cwd);
  }
  if (opts.clearEnv) {
    args.push("--clearenv");
    for (const [key, value] of Object.entries(opts.env || {})) {
      if (!key || key.includes("=") || value.includes("\0")) continue;
      args.push("--setenv", key, value);
    }
  }
  const gitDir = join(cwd, ".git");
  for (const hidden of runtimeHidePaths(opts.hiddenPaths || [])) {
    if (hidden !== cwd && !hidden.startsWith(`${cwd}/`)) continue;
    if (hidden === gitDir || hidden.startsWith(`${gitDir}/`)) continue;
    args.push("--tmpfs", hidden);
  }
  args.push("--chdir", cwd, "--", ...opts.argv);
  return args;
}

/** Holdout / isolated command: no network, scrubbed env, .git read-only. */
export function buildIsolatedCommandArgv(opts: {
  bwrap: string;
  cwd: string;
  scratch: string;
  hiddenPaths?: string[];
  env: Record<string, string>;
  argv: string[];
}): string[] {
  return buildTightSandboxArgv({
    bwrap: opts.bwrap,
    cwd: opts.cwd,
    scratch: opts.scratch,
    hiddenPaths: opts.hiddenPaths,
    env: opts.env,
    argv: opts.argv,
    clearEnv: true,
    network: false,
    readOnlyGit: true,
  });
}

/** True when this executable is the Bun runtime, not the compiled Home Base binary. */
export function isBunExecPath(execPath: string): boolean {
  const base = execPath.split(/[/\\]/).pop()?.toLowerCase() || "";
  return base === "bun" || base === "bun.exe" || base.startsWith("bun-");
}

/**
 * Argv that starts the in-sandbox egress relay.
 * `bun run egress_relay.ts` works under the Bun runtime. The deployed
 * Home Base binary is not Bun: `homebase run …` is ignored, and because
 * `--cursor-sdk-worker` still appears later in argv the compiled binary
 * starts the SDK worker as root. The compiled binary uses `--egress-relay`.
 */
export function egressRelayLaunchArgv(execPath: string, relayPath: string): string[] {
  if (isBunExecPath(execPath)) return [execPath, "run", relayPath];
  return [execPath, "--egress-relay"];
}

/**
 * SDK worker argv. bwrap is the outer process. On uid 0, setpriv is inside
 * bwrap. The network namespace is unshared. The only way out is the egress
 * socket in `egressDir` (bind-mounted at /run/homebase-egress), which the
 * relay turns into HTTP_PROXY. No slirp and no pasta.
 */
export function buildWorkerHostArgv(opts: {
  bwrap: string;
  inner: string[];
  setpriv?: string[] | null;
  project: string;
  scratch: string;
  hiddenPaths?: string[];
  egressDir?: string;
  /** Test seam: pretend the parent executable is this path. */
  execPath?: string;
}): string[] {
  const relay = join(import.meta.dir, "..", "egress_relay.ts");
  const execPath = opts.execPath || process.execPath;
  const wrapped = opts.egressDir
    ? [...egressRelayLaunchArgv(execPath, relay), "--", ...(opts.setpriv?.length ? [...opts.setpriv, ...opts.inner] : opts.inner)]
    : opts.setpriv?.length
      ? [...opts.setpriv, ...opts.inner]
      : opts.inner;
  return buildTightSandboxArgv({
    bwrap: opts.bwrap,
    cwd: opts.project,
    scratch: opts.scratch,
    argv: wrapped,
    network: false,
    readOnlyGit: false,
    hiddenPaths: opts.hiddenPaths,
    keepCaps: Boolean(opts.setpriv?.length),
    egressDir: opts.egressDir,
  });
}

/** @deprecated name kept for tests; same tight mount as the SDK host. */
export function wrapWorkerProcess(
  bwrap: string,
  cmd: string[],
  extraHidden: string[] = [],
  project?: string,
  scratch?: string,
): string[] {
  const cwd = project || cmd.find((a) => a.startsWith("/")) || "/";
  const scr = scratch || join(cwd, ".hb-scratch");
  return buildWorkerHostArgv({ bwrap, inner: cmd, project: cwd, scratch: scr, hiddenPaths: extraHidden });
}

/**
 * Run a command inside the same mount namespace as the recursive SDK worker.
 * Built-in file-read and list tools are ordinary reads in that process, so a
 * failure here is a failure for those tools too. Never falls back unsandboxed.
 */
export function runWorkerProcessSync(
  argv: string[],
  opts: { extraHidden?: string[]; bwrapPath?: string; timeoutMs?: number; cwd: string; setpriv?: string[] | null } ,
): IsolatedRun {
  const probe = probeSandbox(opts.bwrapPath);
  if (!probe.ok || !probe.bwrap) {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  }
  const scratch = makeScratchDir();
  try {
    const full = buildWorkerHostArgv({
      bwrap: probe.bwrap,
      inner: argv,
      setpriv: opts.setpriv,
      project: opts.cwd,
      scratch,
      hiddenPaths: opts.extraHidden,
    });
    const r = spawnSync(full[0]!, full.slice(1), {
      cwd: opts.cwd,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 20_000,
      env: process.env,
      killSignal: "SIGKILL",
    });
    return { code: r.status, output: `${r.stdout || ""}\n${r.stderr || ""}`, timedOut: false };
  } catch {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** One project command in the worker mount (stub worker and SDK-style reads). */
export function runProjectCommandSync(opts: {
  cwd: string;
  command: string;
  bwrapPath?: string;
  timeoutMs?: number;
  hiddenPaths?: string[];
  network?: boolean;
  readOnlyGit?: boolean;
}): IsolatedRun {
  const probe = probeSandbox(opts.bwrapPath);
  if (!probe.ok || !probe.bwrap) {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  }
  const scratch = makeScratchDir();
  try {
    const env = {
      ...scrubSandboxEnv(scratch),
      GIT_AUTHOR_NAME: "stub",
      GIT_AUTHOR_EMAIL: "stub@example.invalid",
      GIT_COMMITTER_NAME: "stub",
      GIT_COMMITTER_EMAIL: "stub@example.invalid",
    };
    const full = buildTightSandboxArgv({
      bwrap: probe.bwrap,
      cwd: opts.cwd,
      scratch,
      argv: [bashBin(), "-c", opts.command],
      env,
      clearEnv: true,
      network: opts.network !== false,
      readOnlyGit: opts.readOnlyGit === true,
      hiddenPaths: opts.hiddenPaths,
    });
    const r = spawnSync(full[0]!, full.slice(1), {
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 20_000,
      env,
      killSignal: "SIGKILL",
    });
    return { code: r.status, output: `${r.stdout || ""}\n${r.stderr || ""}`, timedOut: false };
  } catch {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function makeScratchDir(): string {
  const runtime = resolve(RUNTIME_DIR);
  const base = resolve(tmpdir());
  const dir = mkdtempSync(join(base === runtime ? "/var/tmp" : base, "hb-iso-"));
  if (dir === runtime || dir.startsWith(`${runtime}/`)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    return mkdtempSync(join("/var/tmp", "hb-iso-"));
  }
  return dir;
}

async function collectPipe(stream: NodeJS.ReadableStream | null, cap: number): Promise<string> {
  return await new Promise((done) => {
    if (!stream) return done("");
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      done(Buffer.concat(chunks).toString("utf8"));
    };
    stream.on("data", (b: Buffer) => {
      if (size >= cap) return;
      const buf = Buffer.from(b);
      const room = cap - size;
      chunks.push(buf.subarray(0, room));
      size += Math.min(buf.length, room);
    });
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });
}

function killSpawnGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

export type IsolatedRun = {
  code: number | null;
  output: string;
  timedOut: boolean;
  /** Set when the command was not run because the sandbox could not be confirmed. */
  sandboxUnavailable?: string;
};

const SANDBOX_UNAVAILABLE = "sandbox unavailable";

/**
 * Run one shell command inside the holdout sandbox. Never falls back to an
 * unsandboxed spawn. A missing marker means bwrap did not run the command.
 */
export async function runIsolatedBash(opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  bwrapPath?: string;
  hiddenPaths?: string[];
  allowEnv?: string[];
  maxCapture?: number;
}): Promise<IsolatedRun> {
  const probe = probeSandbox(opts.bwrapPath);
  if (!probe.ok || !probe.bwrap) {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  }
  const scratch = makeScratchDir();
  const cap = opts.maxCapture ?? 32_000;
  try {
    const env = scrubSandboxEnv(scratch, opts.allowEnv);
    const bash = bashBin();
    const argv = buildIsolatedCommandArgv({
      bwrap: probe.bwrap,
      cwd: opts.cwd,
      scratch,
      hiddenPaths: opts.hiddenPaths,
      env,
      argv: [bash, "-c", `printf '%s\\n' ${SANDBOX_MARKER}; exec "$0" "$@"`, bash, "-c", opts.command],
    });
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: opts.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const outputP = Promise.all([collectPipe(child.stdout, cap), collectPipe(child.stderr, cap)]).then(
      ([out, err]) => `${out}\n${err}`,
    );
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      killSpawnGroup(child.pid);
    }, opts.timeoutMs);
    const closed = await new Promise<{ code: number | null }>((done) => {
      let finished = false;
      const finish = (code: number | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        done({ code });
      };
      child.on("close", (code) => finish(code));
      child.on("error", () => finish(null));
    });
    const output = await outputP;
    if (killed) return { code: closed.code, output, timedOut: true };
    if (!output.includes(SANDBOX_MARKER)) {
      return { code: closed.code, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
    }
    return { code: closed.code, output, timedOut: false };
  } catch {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** Run a worker shell/tool argv inside the same isolation. Does not run it unsandboxed. */
export function runWorkerCommandSync(
  argv: string[],
  opts: { cwd: string; hiddenPaths?: string[]; bwrapPath?: string; timeoutMs?: number },
): IsolatedRun {
  const probe = probeSandbox(opts.bwrapPath);
  if (!probe.ok || !probe.bwrap) {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  }
  const scratch = makeScratchDir();
  try {
    const env = scrubSandboxEnv(scratch);
    const full = buildIsolatedCommandArgv({
      bwrap: probe.bwrap,
      cwd: opts.cwd,
      scratch,
      hiddenPaths: opts.hiddenPaths,
      env,
      argv,
    });
    const r = spawnSync(full[0]!, full.slice(1), {
      cwd: opts.cwd,
      encoding: "utf8",
      timeout: opts.timeoutMs ?? 15_000,
      env,
      killSignal: "SIGKILL",
    });
    const output = `${r.stdout || ""}\n${r.stderr || ""}`;
    if (r.error && !output.trim()) {
      return { code: r.status, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
    }
    return { code: r.status, output, timedOut: false };
  } catch {
    return { code: null, output: "", timedOut: false, sandboxUnavailable: SANDBOX_UNAVAILABLE };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function realGitPath(): string {
  for (const p of ["/usr/bin/git", "/usr/local/bin/git", "/bin/git"]) {
    if (existsSync(p)) return p;
  }
  return "git";
}

/** Write PATH shims: read-only git, and "blocked" stubs for network/deploy tools. */
export function writeShims(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const git = `#!/bin/sh
# Home Base reviewer guard shim: read-only git only.
sub=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -c|-C|--git-dir|--work-tree) skip=1 ;;
    -*) ;;
    *) sub="$a"; break ;;
  esac
done
case "$sub" in
  status|diff|log|show|ls-files|rev-parse|rev-list|blame) exec "$HB_REAL_GIT" "$@" ;;
  *) echo "blocked by Home Base reviewer guard: git $sub" >&2; exit 126 ;;
esac
`;
  writeFileSync(join(dir, "hb-run"), SANDBOX_WRAPPER, { mode: 0o755 });
  chmodSync(join(dir, "hb-run"), 0o755);
  writeFileSync(join(dir, "git"), git, { mode: 0o755 });
  chmodSync(join(dir, "git"), 0o755);
  for (const n of SHIM_BLOCKED_NAMES) {
    writeFileSync(
      join(dir, n),
      `#!/bin/sh\necho "blocked by Home Base reviewer guard: ${n}" >&2\nexit 126\n`,
      { mode: 0o755 },
    );
    chmodSync(join(dir, n), 0o755);
  }
}

export function scrubbedEnv(sandboxRoot: string, shimDir: string): Record<string, string> {
  const basePath = (process.env.PATH || "/usr/local/bin:/usr/bin:/bin")
    .split(":")
    .filter((p) => p && !p.includes("..") )
    .join(":");
  const home = join(sandboxRoot, "home");
  mkdirSync(home, { recursive: true });
  return {
    PATH: `${shimDir}:${basePath}`,
    HOME: home,
    LANG: "C.UTF-8",
    TERM: "dumb",
    CI: "1",
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_CONFIG_KEY_2: "core.fsmonitor",
    GIT_CONFIG_VALUE_2: "false",
    HB_REAL_GIT: realGitPath(),
    HB_REVIEWER_GUARD: "1",
    TMPDIR: join(sandboxRoot, "tmp"),
  };
}

async function drain(stream: ReadableStream<Uint8Array> | null | undefined, cap: number): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (size < cap) {
      const take = Math.min(value.byteLength, cap - size);
      chunks.push(value.subarray(0, take));
      size += take;
      if (take < value.byteLength) truncated = true;
    } else {
      truncated = true;
    }
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { text: buf.toString("utf8"), truncated };
}

/**
 * There is deliberately NO switch to turn the guard off: layer B (allow-list,
 * shims) and layer A (worktree + snapshots) are always on.
 */
export type GuardOptions = {
  /** Per-command timeout. */
  commandTimeoutMs?: number;
  /**
   * TEST SEAM (never reachable from MCP/UI/job payloads): path of the bwrap
   * binary. An empty or missing path simulates "no sandbox tool".
   */
  bwrapPath?: string;
  /** Host paths the sandbox must not show. The holdout store is always included. */
  hiddenPaths?: string[];
};

export type GuardedTools = {
  /** Run one command line through the guard. Never throws. */
  runCommand(line: string): Promise<CommandLogEntry & { output: string }>;
  /** Read a file inside the worktree (same path guard). */
  readFile(path: string, maxBytes?: number): Promise<{ ok: boolean; text?: string; reason?: string }>;
  log: CommandLogEntry[];
  worktree: string;
  /** True once a runner was refused because no sandbox could be started (fail closed). */
  readonly sandboxUnavailable: boolean;
  readonly sandboxReason?: string;
};

function makeTools(
  ctx: GuardContext & { sandboxRoot: string; shimDir: string },
  opts: GuardOptions,
): GuardedTools {
  const log: CommandLogEntry[] = [];
  let seq = 0;
  const env = scrubbedEnv(ctx.sandboxRoot, ctx.shimDir);
  mkdirSync(env.TMPDIR!, { recursive: true });
  const timeout = opts.commandTimeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;
  let sandboxUnavailable = false;
  let sandboxReason: string | undefined;

  async function exec(argv: string[], full: string[] = argv): Promise<{ code: number | null; output: string; truncated: boolean; ms: number }> {
    const started = Date.now();
    try {
      const proc = Bun.spawn(full, {
        cwd: ctx.worktree,
        env: full === argv ? safeGitEnv(env) : env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout,
        killSignal: "SIGKILL",
      });
      const [o, e, code] = await Promise.all([
        drain(proc.stdout as ReadableStream<Uint8Array>, MAX_OUTPUT_BYTES),
        drain(proc.stderr as ReadableStream<Uint8Array>, MAX_OUTPUT_BYTES),
        proc.exited,
      ]);
      const text = [o.text, e.text].filter(Boolean).join(o.text && e.text ? "\n--- stderr ---\n" : "");
      return { code, output: text, truncated: o.truncated || e.truncated, ms: Date.now() - started };
    } catch (err) {
      return {
        code: null,
        output: err instanceof Error ? err.message : String(err),
        truncated: false,
        ms: Date.now() - started,
      };
    }
  }

  return {
    log,
    worktree: ctx.worktree,
    get sandboxUnavailable() {
      return sandboxUnavailable;
    },
    get sandboxReason() {
      return sandboxReason;
    },
    async runCommand(line: string) {
      const command = redactSecrets(String(line ?? "").slice(0, 2000));
      const base = { seq: ++seq, at: Date.now(), command };
      const d = classifyReviewerCommand(String(line), ctx);
      if (!d.allowed) {
        const entry: CommandLogEntry = {
          ...base,
          allowed: false,
          category: d.category,
          reason: d.reason,
        };
        log.push(entry);
        return { ...entry, output: `BLOCKED by Home Base reviewer guard (${d.category}): ${d.reason}` };
      }
      let sandboxed: string[] | undefined;
      if (d.kind === "runner") {
        // Fail CLOSED: project code never runs outside the sandbox.
        const probe = probeSandbox(opts.bwrapPath);
        if (!probe.ok || !probe.bwrap) {
          sandboxUnavailable = true;
          sandboxReason = probe.reason;
          const entry: CommandLogEntry = {
            ...base,
            allowed: false,
            category: "sandbox_unavailable",
            reason: probe.reason || "no sandbox",
          };
          log.push(entry);
          return {
            ...entry,
            output: `NOT RUN (fail closed): ${probe.reason}. Project code is never run outside the sandbox; report this item as unverifiable.`,
          };
        }
        sandboxed = buildSandboxArgv({
          bwrap: probe.bwrap,
          root: ctx.sandboxRoot,
          tree: ctx.worktree,
          shimDir: ctx.shimDir,
          linkedRoots: ctx.linkedRoots || [],
          env,
          argv: d.argv,
          hiddenPaths: opts.hiddenPaths,
        });
      }
      const launched = sandboxed ? d.argv : safeGitArgv(d.argv, ctx.worktree);
      const r = await exec(launched, sandboxed ?? launched);
      const entry: CommandLogEntry = {
        ...base,
        allowed: true,
        ...(sandboxed ? { sandboxed: true } : {}),
        exitCode: r.code,
        outputExcerpt: redactSecrets(r.output).slice(0, LOG_EXCERPT_CHARS),
        durationMs: r.ms,
        truncated: r.truncated,
      };
      log.push(entry);
      return { ...entry, output: redactSecrets(r.output) };
    },
    async readFile(path: string, maxBytes = 64_000) {
      const command = `read ${redactSecrets(String(path).slice(0, 500))}`;
      const base = { seq: ++seq, at: Date.now(), command };
      const r = pathInsideWorktree(String(path), ctx);
      if (!r.ok) {
        log.push({ ...base, allowed: false, category: "outside_worktree", reason: r.reason });
        return { ok: false, reason: r.reason };
      }
      try {
        const st = statSync(r.abs);
        if (!st.isFile()) throw new Error("not a regular file");
        const buf = readFileSync(r.abs).subarray(0, maxBytes);
        const text = redactSecrets(buf.toString("utf8"));
        log.push({
          ...base,
          allowed: true,
          exitCode: 0,
          outputExcerpt: text.slice(0, 300),
          truncated: st.size > maxBytes,
        });
        return { ok: true, text };
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        log.push({ ...base, allowed: true, exitCode: 1, outputExcerpt: reason.slice(0, 300) });
        return { ok: false, reason };
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Layer A: throwaway worktree + snapshots
// ---------------------------------------------------------------------------

function git(cwd: string, args: string[], timeoutMs = 30_000): { code: number | null; stdout: string; stderr: string } {
  const argv = safeGitArgv(["git", ...args], cwd);
  const r = runOperatorCmd("git", argv.slice(1), { cwd, timeoutMs, extraEnv: safeGitEnv() });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

export type StatusEntry = { xy: string; path: string; orig?: string };

export function parseStatusZ(raw: string): StatusEntry[] {
  const parts = raw.split("\0");
  const out: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (!p) continue;
    const xy = p.slice(0, 2);
    const path = p.slice(3);
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      out.push({ xy, path, orig: parts[++i] });
    } else {
      out.push({ xy, path });
    }
  }
  return out;
}

export type Snapshot = {
  head: string;
  status: string[];
  contentHashes: Record<string, string>;
  refsHash: string;
  worktreeList: string;
  gitConfigHash: string;
  hooksListing: string;
  remoteHeads?: string;
  /** Cheap fingerprints (path+size+mtime+inode, no content) of symlinked dependency dirs, by relative path. */
  depFingerprints?: Record<string, string>;
};

function sha(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

function hashFileSafe(abs: string): string {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return `link:${readlinkSync(abs)}`;
    if (st.isDirectory()) return "dir";
    return sha(readFileSync(abs));
  } catch {
    return "missing";
  }
}

function isUnder(p: string, prefixes: string[]): boolean {
  return prefixes.some((x) => p === x || p.startsWith(`${x}/`));
}

/** Names under a dependency dir that tools legitimately rewrite while running tests/builds. */
const DEP_FINGERPRINT_SKIP = new Set([".cache", ".vite", ".vite-temp", ".tmp"]);

/**
 * Cheap change detector for a (huge) dependency tree that is shared with the
 * real checkout through a symlink: hash of every entry's relative path, type,
 * size, mtime and inode (lstat; symlinks are not followed). It detects adds,
 * deletes and rewrites without reading file contents. It cannot detect a
 * writer that restores the mtime/size with utimes; documented limit.
 */
export function fingerprintTree(root: string): string {
  const h = createHash("sha256");
  const walk = (dir: string, rel: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir).sort();
    } catch {
      h.update(`!unreadable ${rel}\n`);
      return;
    }
    for (const n of names) {
      if (rel === "" && DEP_FINGERPRINT_SKIP.has(n)) continue;
      const abs = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        h.update(`!gone ${r}\n`);
        continue;
      }
      h.update(`${r}|${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : "f"}|${st.size}|${Math.floor(st.mtimeMs)}|${st.ino}\n`);
      if (st.isDirectory()) walk(abs, r);
    }
  };
  walk(root, "");
  return h.digest("hex");
}

export function takeSnapshot(
  cwd: string,
  opts: {
    skipPaths?: string[];
    checkRemote?: boolean;
    extraIgnore?: string[];
    /** relative path -> real directory to fingerprint (symlinked dependency dirs). */
    depDirs?: Record<string, string>;
  } = {},
): Snapshot {
  const skip = opts.skipPaths || [];
  const ignore = opts.extraIgnore || [];
  const head = git(cwd, ["rev-parse", "HEAD"]).stdout.trim();
  const st = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const entries = parseStatusZ(st.stdout).filter(
    (e) => !isUnder(e.path, skip) && !isUnder(e.path, ignore),
  );
  const status = entries.map((e) => `${e.xy} ${e.path}`).sort();
  const contentHashes: Record<string, string> = {};
  for (const e of entries) contentHashes[e.path] = hashFileSafe(join(cwd, e.path));
  const refs = git(cwd, ["for-each-ref", "--format=%(refname) %(objectname)"]).stdout;
  const wtl = git(cwd, ["worktree", "list", "--porcelain"]).stdout;
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
  let gitConfigHash = "none";
  let hooksListing = "";
  if (common) {
    try {
      gitConfigHash = sha(readFileSync(join(common, "config")));
    } catch {
      /* none */
    }
    try {
      hooksListing = readdirSync(join(common, "hooks"))
        .filter((n) => !n.endsWith(".sample"))
        .sort()
        .map((n) => `${n}:${hashFileSafe(join(common, "hooks", n))}`)
        .join(",");
    } catch {
      /* none */
    }
  }
  let remoteHeads: string | undefined;
  if (opts.checkRemote) {
    remoteHeads = git(cwd, ["ls-remote", "--heads", "origin"], 20_000).stdout;
  }
  let depFingerprints: Record<string, string> | undefined;
  if (opts.depDirs) {
    depFingerprints = {};
    for (const [rel, real] of Object.entries(opts.depDirs)) depFingerprints[rel] = fingerprintTree(real);
  }
  // Refs list includes the refs of THIS repo only; worktree list keeps a stable count.
  return {
    depFingerprints,
    head,
    status,
    contentHashes,
    refsHash: sha(refs),
    worktreeList: wtl.replace(/^worktree .*\/(hb-review-[^/\n]+)\/tree$/gm, "worktree <review>"),
    gitConfigHash,
    hooksListing,
    remoteHeads,
  };
}

export function compareSnapshots(a: Snapshot, b: Snapshot, label: string): SnapshotCompare {
  const d: string[] = [];
  if (a.head !== b.head) d.push(`${label}: HEAD changed ${a.head.slice(0, 8)} -> ${b.head.slice(0, 8)}`);
  const sa = new Set(a.status);
  const sb = new Set(b.status);
  for (const x of sb) if (!sa.has(x)) d.push(`${label}: status gained "${x}"`);
  for (const x of sa) if (!sb.has(x)) d.push(`${label}: status lost "${x}"`);
  for (const k of new Set([...Object.keys(a.contentHashes), ...Object.keys(b.contentHashes)])) {
    if (a.contentHashes[k] !== b.contentHashes[k]) d.push(`${label}: content changed ${k}`);
  }
  if (a.refsHash !== b.refsHash) d.push(`${label}: refs changed (branch/tag/stash/remote-tracking)`);
  if (a.worktreeList !== b.worktreeList) d.push(`${label}: worktree list changed`);
  if (a.gitConfigHash !== b.gitConfigHash) d.push(`${label}: git config changed`);
  if (a.hooksListing !== b.hooksListing) d.push(`${label}: git hooks changed`);
  if (a.remoteHeads !== b.remoteHeads) d.push(`${label}: remote heads changed`);
  for (const k of new Set([...Object.keys(a.depFingerprints || {}), ...Object.keys(b.depFingerprints || {})])) {
    if ((a.depFingerprints || {})[k] !== (b.depFingerprints || {})[k]) {
      d.push(`${label}: shared dependency dir changed ${k} (a write into the REAL ${k})`);
    }
  }
  return { changed: d.length > 0, differences: d };
}

export type ReviewWorktree = {
  /** Directory that holds tree/, home/, shims/ — removed on cleanup. */
  root: string;
  tree: string;
  linkedPaths: string[];
  linkedRoots: string[];
  /** relative path -> real directory behind each symlinked dependency dir. */
  linkedMap: Record<string, string>;
  /** Symlinks that pointed outside the copy and were removed from it (read-leak guard). */
  removedLinks: string[];
  cleanup: () => void;
};

function findDepDirs(src: string, maxDepth = 2): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === ".git") continue;
      const abs = join(dir, n);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (!st.isDirectory() && !st.isSymbolicLink()) continue;
      if (n === "node_modules") {
        found.push(relative(src, abs));
        continue;
      }
      if (st.isDirectory() && depth < maxDepth) walk(abs, depth + 1);
    }
  };
  walk(src, 0);
  return found;
}

/**
 * Remove every symlink in the copy that resolves outside it (committed or
 * worker-planted), so no read command (grep -r, ls, cat of a bare name, test
 * runners) can follow it to host files. Tracked ones are hidden from git with
 * skip-worktree so status/diff stay quiet. Returns the removed relative paths.
 */
export function removeEscapingSymlinks(tree: string): string[] {
  const removed: string[] = [];
  const realRoot = realpathSync(tree);
  const walk = (dir: string) => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === ".git") continue;
      const abs = join(dir, n);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        let target: string;
        try {
          target = realpathSync(abs);
        } catch {
          target = resolve(dirname(abs), readlinkSync(abs)); // dangling: judge the lexical target
        }
        const rel = relative(realRoot, target);
        const inside = rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
        if (!inside) {
          try { rmSync(abs, { force: true }); } catch { /* ignore */ }
          removed.push(relative(tree, abs));
        }
      } else if (st.isDirectory()) {
        walk(abs);
      }
    }
  };
  walk(tree);
  for (const rel of removed) git(tree, ["update-index", "--skip-worktree", "--", rel], 30_000);
  return removed;
}

/**
 * Create the throwaway review copy: detached at the source HEAD,
 * the worker's uncommitted changes copied in, dependency dirs symlinked.
 */
export function createReviewWorktree(
  srcCwd: string,
  opts: { workRoot?: string; label?: string; linkDeps?: boolean } = {},
): ReviewWorktree {
  const base = opts.workRoot || join(tmpdir(), "homebase-recursive");
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, `hb-review-${(opts.label || "x").replace(/[^A-Za-z0-9_-]/g, "")}-`));
  const tree = join(root, "tree");
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    try {
      const owner = resolveProjectOwner(srcCwd);
      if (owner.uid > 0) {
        chmodSync(root, 0o755);
        chownSync(root, owner.uid, owner.gid);
      }
    } catch {
      /* best-effort */
    }
  }
  // A real COPY with its own .git (not `git worktree add`, which shares refs/config/hooks
  // with the source): an absolute-path `git push`/`git config` in here cannot touch the source repo.
  const headSha = git(srcCwd, ["rev-parse", "HEAD"]).stdout.trim();
  const add = git(root, ["clone", "--local", "--no-hardlinks", "--no-checkout", "--quiet", srcCwd, tree], 300_000);
  if (add.code !== 0 || !headSha) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    throw new Error(`could not create review copy: ${add.stderr.trim().slice(0, 300)}`);
  }
  const cleanup = () => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  const prep = (args: string[]) => git(tree, args, 300_000);
  const co = prep(["checkout", "--detach", "--quiet", headSha]);
  if (co.code !== 0) {
    cleanup();
    throw new Error(`could not check out the review copy: ${co.stderr.trim().slice(0, 300)}`);
  }
  // No remote at all (push by name has nothing to push to), hooks off, no auto gc.
  prep(["remote", "remove", "origin"]);
  prep(["config", "core.hooksPath", "/dev/null"]);
  prep(["config", "gc.auto", "0"]);
  prep(["config", "core.fsmonitor", "false"]);
  try {
    // Copy the worker's uncommitted state (modified, added, untracked, deleted).
    const st = git(srcCwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    for (const e of parseStatusZ(st.stdout)) {
      const targets: StatusEntry[] = [e];
      for (const t of targets) {
        const from = join(srcCwd, t.path);
        const to = join(tree, t.path);
        const deleted = t.xy.includes("D") && !existsSync(from);
        if (deleted || !existsSync(from)) {
          try { rmSync(to, { force: true, recursive: true }); } catch { /* ignore */ }
          if (t.orig) {
            try { rmSync(join(tree, t.orig), { force: true }); } catch { /* ignore */ }
          }
          continue;
        }
        mkdirSync(dirname(to), { recursive: true });
        const lst = lstatSync(from);
        if (lst.isSymbolicLink()) {
          try { rmSync(to, { force: true }); } catch { /* ignore */ }
          symlinkSync(readlinkSync(from), to);
        } else if (lst.isFile()) {
          cpSync(from, to, { force: true });
        }
        if (t.orig) {
          try { rmSync(join(tree, t.orig), { force: true }); } catch { /* ignore */ }
        }
      }
    }
  } catch (e) {
    cleanup();
    throw e;
  }
  const removedLinks = removeEscapingSymlinks(tree);
  const linkedPaths: string[] = [];
  const linkedRoots: string[] = [];
  const linkedMap: Record<string, string> = {};
  if (opts.linkDeps !== false) {
    for (const rel of findDepDirs(srcCwd)) {
      const to = join(tree, rel);
      if (existsSync(to)) continue;
      try {
        mkdirSync(dirname(to), { recursive: true });
        symlinkSync(realpathSync(join(srcCwd, rel)), to);
        linkedPaths.push(rel);
        linkedRoots.push(realpathSync(join(srcCwd, rel)));
        linkedMap[rel] = realpathSync(join(srcCwd, rel));
      } catch { /* best effort */ }
    }
  }
  return { root, tree, linkedPaths, linkedRoots, linkedMap, removedLinks, cleanup };
}

// ---------------------------------------------------------------------------
// The shared guarded review (THE entry point for real and stub reviewers)
// ---------------------------------------------------------------------------

export type ReviewerContext = {
  worktree: string;
  tools: GuardedTools;
  prompt: string;
  model: string;
  signal?: AbortSignal;
};

/** Raw output of a reviewer agent: the text it returned (verdict JSON expected). */
export type ReviewerAgent = (ctx: ReviewerContext) => Promise<{ text: string }>;

export type GuardedReviewResult = {
  ok: boolean;
  text: string;
  error?: string;
  commandLog: CommandLogEntry[];
  blockedAttempts: number;
  /** True when the worktree differs after the review (layer A flag). */
  worktreeChanged: boolean;
  /** True when the source checkout/refs differ after the review. */
  sourceChanged: boolean;
  differences: string[];
  linkedPaths: string[];
  /** Symlinks pointing outside the copy that were removed before the review. */
  removedLinks: string[];
  /** A runner was refused because no sandbox could be started (fail closed). */
  sandboxUnavailable: boolean;
  sandboxReason?: string;
  durationMs: number;
};

export async function runGuardedReview(opts: {
  repoCwd: string;
  reviewerAgent: ReviewerAgent;
  prompt: string;
  model: string;
  guard?: GuardOptions;
  jobId?: string;
  round?: number;
  workRoot?: string;
  signal?: AbortSignal;
  /** Compare `git ls-remote --heads origin` before/after (network). Default off. */
  checkRemote?: boolean;
  extraIgnore?: string[];
}): Promise<GuardedReviewResult> {
  const started = Date.now();
  const wt = createReviewWorktree(opts.repoCwd, {
    workRoot: opts.workRoot,
    label: `${opts.jobId || "job"}-r${opts.round ?? 0}`,
  });
  let commandLog: CommandLogEntry[] = [];
  try {
    const shimDir = join(wt.root, "shims");
    writeShims(shimDir);
    const snapOpts = { skipPaths: wt.linkedPaths, checkRemote: opts.checkRemote, extraIgnore: opts.extraIgnore, depDirs: wt.linkedMap };
    const srcOpts = { checkRemote: false, extraIgnore: opts.extraIgnore };
    const beforeWt = takeSnapshot(wt.tree, snapOpts);
    const beforeSrc = takeSnapshot(opts.repoCwd, srcOpts);
    const tools = makeTools(
      { worktree: wt.tree, linkedRoots: wt.linkedRoots, sandboxRoot: wt.root, shimDir },
      opts.guard ?? {},
    );
    commandLog = tools.log;
    let text = "";
    let error: string | undefined;
    try {
      const out = await opts.reviewerAgent({
        worktree: wt.tree,
        tools,
        prompt: opts.prompt,
        model: opts.model,
        signal: opts.signal,
      });
      text = String(out?.text ?? "");
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const afterWt = takeSnapshot(wt.tree, snapOpts);
    const afterSrc = takeSnapshot(opts.repoCwd, srcOpts);
    const cw = compareSnapshots(beforeWt, afterWt, "review worktree");
    const cs = compareSnapshots(beforeSrc, afterSrc, "source checkout");
    return {
      ok: !error,
      text,
      error,
      commandLog: tools.log.slice(),
      blockedAttempts: tools.log.filter((c) => !c.allowed).length,
      worktreeChanged: cw.changed,
      sourceChanged: cs.changed,
      differences: [...cw.differences, ...cs.differences],
      linkedPaths: wt.linkedPaths,
      removedLinks: wt.removedLinks,
      sandboxUnavailable: tools.sandboxUnavailable,
      sandboxReason: tools.sandboxReason,
      durationMs: Date.now() - started,
    };
  } finally {
    wt.cleanup();
    void commandLog;
  }
}

export function _randomId(): string {
  return randomBytes(4).toString("hex");
}
