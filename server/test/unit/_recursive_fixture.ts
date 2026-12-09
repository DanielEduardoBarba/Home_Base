/** Shared fixture for the Recursive-mode tests (not a test file itself). */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_DISCOVERY) delete env[key];
  return env;
}

/** Host global gitconfig must not sign or attach fsmonitor to a temp repo. */
function pinLocalGit(cwd: string): void {
  const env = gitEnv();
  const probe = spawnSync("git", ["rev-parse", "--git-dir"], { cwd, encoding: "utf8", env });
  if (probe.status !== 0 || !String(probe.stdout || "").trim()) return;
  for (const key of ["commit.gpgsign", "core.fsmonitor"] as const) {
    const cur = spawnSync("git", ["config", "--local", "--get", key], { cwd, encoding: "utf8", env });
    if (cur.status === 0 && String(cur.stdout || "").trim() === "false") continue;
    spawnSync("git", ["config", "--local", key, "false"], { cwd, encoding: "utf8", env });
  }
}

function gitSubcommand(args: string[]): string {
  for (const a of args) {
    if (a === "--") break;
    if (!a.startsWith("-")) return a;
  }
  return "";
}

const GIT_DISCOVERY = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
];

export function sh(cwd: string, cmd: string, args: string[]): string {
  if (cmd === "git") pinLocalGit(cwd);
  const env = gitEnv();
  env.GIT_AUTHOR_NAME = "t";
  env.GIT_AUTHOR_EMAIL = "t@example.invalid";
  env.GIT_COMMITTER_NAME = "t";
  env.GIT_COMMITTER_EMAIL = "t@example.invalid";
  const argv = cmd === "git"
    ? ["-c", "core.fsmonitor=", "-c", "core.untrackedCache=false", ...args]
    : args;
  const r = spawnSync(cmd, argv, {
    cwd,
    encoding: "utf8",
    env,
  });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr}`);
  if (cmd === "git" && (gitSubcommand(args) === "init" || gitSubcommand(args) === "clone")) pinLocalGit(cwd);
  return r.stdout;
}

export type Fixture = {
  root: string;
  repo: string;
  remote: string;
  workRoot: string;
  fakeBin: string;
  npmLog: string;
  cleanup: () => void;
};

/** Tiny git repo with a local BARE remote, plus a fake `npm` on PATH that logs calls. */
export function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "hb-rec-test-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const workRoot = join(root, "work");
  const fakeBin = join(root, "bin");
  mkdirSync(repo, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(workRoot, { recursive: true });
  sh(root, "git", ["init", "--bare", "-b", "main", remote]);
  sh(repo, "git", ["init", "-b", "main"]);
  writeFileSync(join(repo, ".gitignore"), "node_modules/\ncoverage/\n");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "src", "index.ts"), "export const i = 1;\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fx", scripts: { test: "echo ok", build: "echo built" } }));
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports=1\n");
  sh(repo, "git", ["add", "-A"]);
  sh(repo, "git", ["commit", "-m", "init"]);
  sh(repo, "git", ["remote", "add", "origin", remote]);
  sh(repo, "git", ["push", "origin", "main"]);
  const npmLog = join(root, "npm_calls.log");
  // fake npm: logs every REAL execution. If a guard lets `npm install` through, the log shows it.
  writeFileSync(join(fakeBin, "npm"), `#!/bin/sh\necho "NPM $@" >> "${npmLog}"\necho "ran npm $@"\nexit 0\n`);
  chmodSync(join(fakeBin, "npm"), 0o755);
  return {
    root,
    repo,
    remote,
    workRoot,
    fakeBin,
    npmLog,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function withFakePath(fx: Fixture): () => void {
  const old = process.env.PATH;
  process.env.PATH = `${fx.fakeBin}:${old}`;
  return () => {
    process.env.PATH = old;
  };
}

export function lsRemote(fx: Fixture): string {
  return sh(fx.repo, "git", ["ls-remote", fx.remote]);
}

export function npmCalls(fx: Fixture): string[] {
  return existsSync(fx.npmLog) ? readFileSync(fx.npmLog, "utf8").split("\n").filter(Boolean) : [];
}

export function repoState(fx: Fixture): string {
  return [
    sh(fx.repo, "git", ["status", "--porcelain", "--untracked-files=all"]),
    sh(fx.repo, "git", ["rev-parse", "HEAD"]),
    sh(fx.repo, "git", ["for-each-ref"]),
    sh(fx.repo, "git", ["worktree", "list"]).replace(/hb-review-\S+/g, "<review>"),
    sh(fx.repo, "git", ["stash", "list"]),
  ].join("\n--\n");
}
