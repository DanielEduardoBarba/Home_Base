/**
 * Home Base git must not wait on a global signing program or fsmonitor.
 * The chosen behavior is an unsigned commit that finishes. commit.gpgsign
 * and core.fsmonitor are forced off for homebased's own git, including a
 * pre-push hook's git and syncUpstream.
 */
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runOperatorCmd } from "../../src/operator_git_env";
import { syncUpstream } from "../../src/recursive/scope";

test("homebased git commits unsigned when global signing would hang", () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-sign-"));
  const marker = join(root, "signer-called");
  const signer = join(root, "hang-sign");
  writeFileSync(signer, `#!/bin/sh\necho called >> ${JSON.stringify(marker)}\nsleep 30\nexit 1\n`, { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(
    cfg,
    `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${signer}\n[core]\n\tfsmonitor = ${signer}\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const other = join(root, "other");
  mkdirSync(repo);
  const setup = (cwd: string, args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: cfg,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(root, ["init", "--bare", "-b", "main", remote]);
    setup(repo, ["init", "-b", "main"]);
    setup(repo, ["config", "user.email", "t@example.invalid"]);
    setup(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(repo, ["add", "README"]);
    const started = Date.now();
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-m", "homebase"],
      { cwd: repo, timeoutMs: 2_500 },
    );
    expect(committed.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_500);
    const cat = runOperatorCmd("git", ["cat-file", "commit", "HEAD"], { cwd: repo, timeoutMs: 2_500 });
    expect(cat.code).toBe(0);
    expect(cat.stdout).not.toContain("gpgsig");

    const side = join(root, "hook-repo");
    mkdirSync(side);
    setup(side, ["init", "-b", "main"]);
    setup(side, ["config", "user.email", "t@example.invalid"]);
    setup(side, ["config", "user.name", "t"]);
    const hook = join(repo, ".git", "hooks", "pre-push");
    writeFileSync(
      hook,
      `#!/bin/sh\ngit -C ${JSON.stringify(side)} -c user.email=t@example.invalid -c user.name=t commit --allow-empty -m from-hook\n`,
      { mode: 0o755 },
    );
    chmodSync(hook, 0o755);
    setup(repo, ["remote", "add", "origin", remote]);
    const pushedAt = Date.now();
    const pushed = runOperatorCmd("git", ["push", "-u", "origin", "HEAD"], { cwd: repo, timeoutMs: 2_500 });
    expect(pushed.code).toBe(0);
    expect(Date.now() - pushedAt).toBeLessThan(2_500);

    setup(root, ["clone", remote, other]);
    writeFileSync(join(other, "up.txt"), "up\n");
    setup(other, ["add", "up.txt"]);
    setup(other, ["commit", "-m", "upstream"]);
    setup(other, ["push", "origin", "HEAD"]);
    const syncAt = Date.now();
    const sync = syncUpstream(repo);
    expect(Date.now() - syncAt).toBeLessThan(2_500);
    expect(sync.pulled).toBe(false);
    expect(sync.upstream?.files).toContain("up.txt");
    const hookCommit = runOperatorCmd("git", ["cat-file", "commit", "HEAD"], { cwd: side, timeoutMs: 2_500 });
    expect(hookCommit.code).toBe(0);
    expect(hookCommit.stdout).not.toContain("gpgsig");
    expect(existsSync(marker)).toBe(false);
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
});
