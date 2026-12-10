/**
 * Publish pushes development and development_grok only after this call's
 * ls-remote shows an empty remote. HEAD is not the branch name. main is never
 * pushed. A remote that already has refs is refused and left unchanged.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PROJECTS_PATH } from "../../src/config";
import { _setGithubRunnerForTests, createGithubRepoFromWorkspace } from "../../src/github";
import { runOperatorCmd } from "../../src/operator_git_env";
import { signCleanCommit } from "../helpers/floor_repo";

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
}

function ls(remote: string): string {
  const r = spawnSync("git", ["ls-remote", remote], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || "ls-remote");
  return r.stdout;
}

function publish(repo: string, remote: string, id: string) {
  writeFileSync(
    PROJECTS_PATH,
    JSON.stringify({ projects: [{ id, name: id, path: repo, ports: [], actions: [] }] }) + "\n",
  );
  _setGithubRunnerForTests((cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "auth") {
      return { code: 0, stdout: "Logged in to github.com account acme (keyring)\n", stderr: "" };
    }
    if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
      const add = spawnSync("git", ["remote", "add", "origin", remote], { cwd: repo, encoding: "utf8" });
      if (add.status !== 0 && !String(add.stderr || "").includes("already exists")) {
        return { code: 1, stdout: "", stderr: add.stderr || "remote add failed" };
      }
      return { code: 0, stdout: "https://github.com/acme/demo\n", stderr: "" };
    }
    const ran = runOperatorCmd(cmd, args, { cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
    return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
  });
  try {
    return createGithubRepoFromWorkspace({ projectId: id, name: id, confirm: true, surface: "gui" });
  } finally {
    _setGithubRunnerForTests(null);
  }
}

test("HEAD planted at main publishes development branches and does not push main", () => {
  const prev = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  const root = mkdtempSync(join(tmpdir(), "hb-pub-main-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  try {
    git(root, ["init", "--bare", "-b", "main", remote]);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.invalid"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "README"), "hi\n");
    git(repo, ["add", "README"]);
    git(repo, ["commit", "-m", "init"]);
    const sha = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    git(repo, ["branch", "development", sha]);
    git(repo, ["branch", "development_grok", sha]);
    signCleanCommit(repo, sha, "pub-main", "development");
    signCleanCommit(repo, sha, "pub-main", "development_grok");
    git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    const result = publish(repo, remote, "pub-main");
    expect(result.ok).toBe(true);
    const refs = ls(remote);
    expect(refs).not.toContain("refs/heads/main");
    expect(refs).toContain("refs/heads/development\n");
    expect(refs).toContain("refs/heads/development_grok\n");
  } finally {
    if (prev === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev;
  }
});

test("HEAD at development_grok with an existing remote branch is refused and the remote is unchanged", () => {
  const prev = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  const root = mkdtempSync(join(tmpdir(), "hb-pub-exist-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  mkdirSync(repo);
  mkdirSync(seed);
  try {
    git(root, ["init", "--bare", "-b", "development_grok", remote]);
    git(seed, ["init", "-b", "development_grok"]);
    git(seed, ["config", "user.email", "t@example.invalid"]);
    git(seed, ["config", "user.name", "t"]);
    writeFileSync(join(seed, "README"), "remote\n");
    git(seed, ["add", "README"]);
    git(seed, ["commit", "-m", "remote"]);
    git(seed, ["remote", "add", "origin", remote]);
    git(seed, ["push", "origin", "refs/heads/development_grok:refs/heads/development_grok"]);
    git(seed, ["push", "origin", "refs/heads/development_grok:refs/heads/development"]);
    const before = ls(remote);
    git(repo, ["init", "-b", "development_grok"]);
    git(repo, ["config", "user.email", "t@example.invalid"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "README"), "local\n");
    git(repo, ["add", "README"]);
    git(repo, ["commit", "-m", "local"]);
    git(repo, ["symbolic-ref", "HEAD", "refs/heads/development_grok"]);
    const result = publish(repo, remote, "pub-exist");
    expect(result.ok).toBe(false);
    expect(result.error || "").toContain("remote already has refs");
    expect(ls(remote)).toBe(before);
  } finally {
    if (prev === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev;
  }
});

test("a fresh empty remote allows development and development_grok", () => {
  const prev = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  const root = mkdtempSync(join(tmpdir(), "hb-pub-empty-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  try {
    git(root, ["init", "--bare", "--initial-branch=development", remote]);
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "t@example.invalid"]);
    git(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "README"), "hi\n");
    git(repo, ["add", "README"]);
    git(repo, ["commit", "-m", "init"]);
    const sha = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    git(repo, ["branch", "development", sha]);
    git(repo, ["branch", "development_grok", sha]);
    signCleanCommit(repo, sha, "pub-empty", "development");
    signCleanCommit(repo, sha, "pub-empty", "development_grok");
    expect(ls(remote)).toBe("");
    const result = publish(repo, remote, "pub-empty");
    expect(result.ok).toBe(true);
    const refs = ls(remote);
    expect(refs).toContain("refs/heads/development\n");
    expect(refs).toContain("refs/heads/development_grok\n");
    expect(refs).not.toContain("refs/heads/main");
  } finally {
    if (prev === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev;
  }
});
