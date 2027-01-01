/** 1.29.88 — factory git reads work when the workspace repo has a different owner (safe.directory). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitSpawnEnv } from "../../src/git";
import { readSpecMdAtSha, resolveSpecSha } from "../../src/factory/spec_review";

const SPEC = "# MonoFone spec\n\nfixture\n";

function sh(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

describe("1.29.88 factory git safe.directory", () => {
  let repo = "";
  let head = "";
  const prior = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "hb-1-29-88-"));
    sh(repo, ["init", "-q"]);
    mkdirSync(join(repo, "docs", "factory"), { recursive: true });
    writeFileSync(join(repo, "docs", "factory", "spec.md"), SPEC);
    sh(repo, ["add", "docs/factory/spec.md"]);
    sh(repo, ["-c", "user.email=qa@test", "-c", "user.name=qa", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "spec"]);
    head = sh(repo, ["rev-parse", "HEAD"]);
    // Git treats the repo as owned by another user, like homebased (root) reading a seat user's workspace.
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  });

  afterEach(() => {
    if (prior === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = prior;
    rmSync(repo, { recursive: true, force: true });
  });

  test("the simulated foreign owner really fails plain git", () => {
    const r = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", env: { ...process.env } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("dubious ownership");
  });

  test("gitSpawnEnv carries safe.directory=*", () => {
    const env = gitSpawnEnv({ PATH: process.env.PATH });
    const n = Number(env.GIT_CONFIG_COUNT);
    const pairs = Array.from({ length: n }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
    expect(pairs).toContainEqual(["safe.directory", "*"]);
  });

  test("spec review resolves HEAD and reads spec.md in a foreign-owned repo", () => {
    expect(resolveSpecSha(repo, "")).toBe(head);
    expect(resolveSpecSha(repo, head.slice(0, 7))).toBe(head);
    expect(readSpecMdAtSha(repo, head)).toBe(SPEC);
  });
});
