/**
 * Git invocations that are not inside bwrap must not honor a repo-local
 * fsmonitor, pager, hooks path, filter, textconv, or external diff.
 * GIT_CONFIG_GLOBAL is an empty file and system config is off. -c flags
 * override the repo config. diff/show/log/blame also pass --no-textconv
 * and --no-ext-diff so named diff drivers do not run.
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

function localDriverOverrides(cwd: string): string[] {
  const listed = spawnSync(
    "git",
    [
      "-C", cwd,
      "-c", "core.fsmonitor=",
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.pager=cat",
      "-c", "diff.external=",
      "config", "--local", "--get-regexp", "^(filter\\.|diff\\.)",
    ],
    { cwd, encoding: "utf8", timeout: 2_000, env: safeGitEnv({ PATH: process.env.PATH, HOME: process.env.HOME }) },
  );
  const extra: string[] = [];
  const seen = new Set<string>();
  for (const line of String(listed.stdout || "").split("\n")) {
    const key = line.split(" ")[0] || "";
    if (!/^(?:filter\.[^.]+\.(?:clean|smudge|process)|diff\.[^.]+\.(?:command|textconv)|diff\.external)$/.test(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    extra.push("-c", `${key}=`);
  }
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
    "-c", "core.fsmonitor=",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.pager=cat",
    "-c", "diff.external=",
    ...(cwd ? localDriverOverrides(cwd) : []),
    "--no-pager",
    ...rest,
  ];
  if (["diff", "show", "log", "blame"].includes(sub) && !out.includes("--no-textconv")) {
    const at = out.indexOf(sub);
    out.splice(at + 1, 0, "--no-textconv", "--no-ext-diff");
  }
  return out;
}
