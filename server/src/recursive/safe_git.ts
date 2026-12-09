/**
 * Git invocations that are not inside bwrap must not honor a repo-local
 * fsmonitor, pager, hooks path, ssh command, filter, textconv, or external diff,
 * including values pulled in by include.path, includeIf, or config.worktree.
 * GIT_CONFIG_GLOBAL is an empty file and system config is off. -c flags
 * override every dangerous key discovered with
 * `git config --show-origin --list --includes` and worktree scope.
 * diff/show/log/blame also pass --no-textconv and --no-ext-diff.
 * Signer programs are blanked and log.showSignature is forced off, so
 * `git log` / `--show-signature` cannot run a repo-configured gpg program.
 */
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let emptyConfig: string | null = null;

export function emptyGitConfigFile(): string {
  if (emptyConfig && existsSync(emptyConfig)) return emptyConfig;
  emptyConfig = join(tmpdir(), "homebase-empty.gitconfig");
  if (!existsSync(emptyConfig)) writeFileSync(emptyConfig, "");
  return emptyConfig;
}

function emptyGraftFile(): string {
  const path = join(tmpdir(), "homebase-empty-grafts");
  if (!existsSync(path)) writeFileSync(path, "");
  return path;
}

export function safeGitEnv(base: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string") env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = emptyGitConfigFile();
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_PAGER = "cat";
  env.PAGER = "cat";
  env.GIT_GRAFT_FILE = emptyGraftFile();
  return env;
}

function gitSubcommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if (a === "-c" || a === "-C" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      i += 1;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a;
  }
  return "";
}

const DANGEROUS_KEY =
  /^(?:core\.(?:fsmonitor|hookspath|pager|sshcommand)|diff\.external|filter\.[^.]+\.(?:clean|smudge|process|required)|diff\.[^.]+\.(?:command|textconv)|merge\.[^.]+\.driver|alias\..+)$/i;

function listGitConfig(cwd: string, extra: string[]): string {
  const r = spawnSync(
    "git",
    [
      "-C", cwd,
      "-c", "core.fsmonitor=",
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.pager=cat",
      "-c", "core.sshCommand=",
      "-c", "diff.external=",
      ...extra,
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 3_000,
      env: safeGitEnv({ PATH: process.env.PATH, HOME: process.env.HOME }),
    },
  );
  return String(r.stdout || "");
}

/** Dangerous keys from the main config, includes, includeIf, and config.worktree. */
export function discoveredGitOverrides(cwd: string): string[] {
  const blobs = [
    listGitConfig(cwd, ["config", "--show-origin", "--list", "--includes"]),
    listGitConfig(cwd, ["config", "--worktree", "--show-origin", "--list"]),
  ];
  const fixed = new Map<string, string>([
    ["core.fsmonitor", "core.fsmonitor="],
    ["core.hookspath", "core.hooksPath=/dev/null"],
    ["core.pager", "core.pager=cat"],
    ["core.sshcommand", "core.sshCommand="],
    ["diff.external", "diff.external="],
    ["gpg.program", "gpg.program="],
    ["gpg.openpgp.program", "gpg.openpgp.program="],
    ["gpg.ssh.program", "gpg.ssh.program="],
    ["gpg.x509.program", "gpg.x509.program="],
    ["gpg.ssh.allowedsignersfile", "gpg.ssh.allowedSignersFile="],
    ["log.showsignature", "log.showSignature=false"],
    ["core.sparsecheckout", "core.sparseCheckout=false"],
  ]);
  for (const blob of blobs) {
    for (const line of blob.split("\n")) {
      const body = line.includes("\t") ? line.slice(line.indexOf("\t") + 1) : line;
      const eq = body.indexOf("=");
      if (eq <= 0) continue;
      const key = body.slice(0, eq).trim();
      if (!DANGEROUS_KEY.test(key)) continue;
      const id = key.toLowerCase();
      if (fixed.has(id)) continue;
      fixed.set(id, /\.required$/i.test(key) ? `${key}=false` : `${key}=`);
    }
  }
  const extra: string[] = [];
  for (const value of fixed.values()) extra.push("-c", value);
  return extra;
}

/** Prefix a git argv so repo-local drivers and the pager cannot run. */
export function safeGitArgv(argv: string[], cwd?: string): string[] {
  const bin = argv[0] || "";
  if (bin !== "git" && !bin.endsWith("/git")) return argv;
  const rest = argv.slice(1).filter((a) => a !== "--no-pager");
  const sub = gitSubcommand(rest);
  const out = [
    bin,
    ...(cwd ? discoveredGitOverrides(cwd) : [
      "-c", "core.fsmonitor=",
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.pager=cat",
      "-c", "core.sshCommand=",
      "-c", "diff.external=",
      "-c", "gpg.program=",
      "-c", "gpg.openpgp.program=",
      "-c", "gpg.ssh.program=",
      "-c", "gpg.x509.program=",
      "-c", "gpg.ssh.allowedSignersFile=",
      "-c", "log.showSignature=false",
      "-c", "core.sparseCheckout=false",
    ]),
    "--no-pager",
    ...rest,
  ];
  if (["diff", "show", "log", "blame"].includes(sub) && !out.includes("--no-textconv")) {
    const at = out.indexOf(sub);
    out.splice(at + 1, 0, "--no-textconv", "--no-ext-diff");
  }
  return out;
}
