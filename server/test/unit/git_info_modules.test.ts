/**
 * .git/info and .git/modules must not supply commands or history to
 * operator git or the safe-git paths (reviewer exec, guard git(), holdout).
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runOperatorCmd } from "../../src/operator_git_env";
import { safeGitArgv, safeGitEnv } from "../../src/recursive/safe_git";

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
  return (r.stdout || "").trim();
}

test("operator git ignores info attributes, exclude, sparse-checkout, grafts, and module hooks", () => {
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const root = mkdtempSync(join(tmpdir(), "hb-info-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  const ran = join(root, "ran.sh");
  writeFileSync(ran, `#!/bin/sh\necho RAN >> ${JSON.stringify(marker)}\ncat\n`, { mode: 0o755 });
  chmodSync(ran, 0o755);
  mkdirSync(repo);
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  process.env.GIT_CONFIG_GLOBAL = join(root, "empty-gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
  try {
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.invalid"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "f.txt"), "hello\n");
    git(repo, ["add", "f.txt"]);
    git(repo, ["commit", "-m", "init"]);
    const rootCommit = git(repo, ["rev-parse", "HEAD"]);

    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=evil\n");
    writeFileSync(join(repo, ".git", "info", "exclude"), `#!/bin/sh\necho RAN >> ${JSON.stringify(marker)}\n`);
    chmodSync(join(repo, ".git", "info", "exclude"), 0o755);
    writeFileSync(join(repo, ".git", "info", "sparse-checkout"), "/*\n!f.txt\n");
    writeFileSync(join(repo, ".git", "info", "grafts"), `${rootCommit} ${rootCommit}\n`);
    git(repo, ["config", "filter.evil.clean", ran]);
    git(repo, ["config", "filter.evil.required", "true"]);
    git(repo, ["config", "core.sparseCheckout", "true"]);
    git(repo, ["config", "alias.status", `!echo RAN >> ${JSON.stringify(marker)}`]);

    const modHooks = join(repo, ".git", "modules", "evil", "hooks");
    mkdirSync(modHooks, { recursive: true });
    const hook = join(modHooks, "pre-commit");
    writeFileSync(hook, `#!/bin/sh\necho RAN >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    chmodSync(hook, 0o755);
    const modCfg = join(repo, ".git", "modules", "evil", "config");
    writeFileSync(modCfg, `[core]\n\thooksPath = ${modHooks}\n\tfsmonitor = ${ran}\n[alias]\n\tcommit = !echo RAN >> ${JSON.stringify(marker)}\n`);
    git(repo, ["config", "include.path", modCfg]);

    writeFileSync(join(repo, "g.txt"), "more\n");
    const added = runOperatorCmd("git", ["add", "g.txt"], { cwd: repo, timeoutMs: 15_000 });
    expect(added.code).toBe(0);
    const committed = runOperatorCmd("git", ["commit", "-m", "second"], { cwd: repo, timeoutMs: 15_000 });
    expect(committed.code).toBe(0);
    const listed = runOperatorCmd("git", ["ls-files"], { cwd: repo, timeoutMs: 15_000 });
    expect(listed.stdout).toContain("f.txt");
    expect(listed.stdout).toContain("g.txt");
    const parents = runOperatorCmd("git", ["rev-list", "--parents", "-1", rootCommit], { cwd: repo, timeoutMs: 15_000 });
    expect(parents.stdout.trim().split(/\s+/)).toEqual([rootCommit]);
    expect(existsSync(marker)).toBe(false);

    const safeEnv = safeGitEnv({ PATH: process.env.PATH, HOME: process.env.HOME });
    const statusArgv = safeGitArgv(["git", "status", "--porcelain"], repo);
    const safe = spawnSync(statusArgv[0]!, statusArgv.slice(1), {
      cwd: repo,
      encoding: "utf8",
      env: safeEnv,
    });
    expect(safe.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
    const parentArgv = safeGitArgv(["git", "rev-list", "--parents", "-1", rootCommit], repo);
    const safeParents = spawnSync(parentArgv[0]!, parentArgv.slice(1), {
      cwd: repo,
      encoding: "utf8",
      env: safeEnv,
    });
    expect((safeParents.stdout || "").trim().split(/\s+/)).toEqual([rootCommit]);
  } finally {
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
  }
});
