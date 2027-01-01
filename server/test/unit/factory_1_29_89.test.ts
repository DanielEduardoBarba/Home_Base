/** 1.29.89 — remaining git spawns use gitSpawnEnv (safe.directory) on foreign-owned repos. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as consoleLog from "../../src/console_log";
import { gitSpawnEnv } from "../../src/git_env";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import {
  _resetBotTriggersForTests,
  createBotTrigger,
  getBotTrigger,
  pollGitTrigger,
} from "../../src/bot_triggers";
import { _resetCloudAgentsForTests } from "../../src/cloud_agents";
import { auditClaim, _setAuditorRepoForTests } from "../../src/factory/auditor";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { explicitPushPlan } from "../../src/operator_push";
import { readGitCommit, resolveServedCommit } from "../../src/system";

const actor = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const priorOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;

function restoreOwnerEnv() {
  if (priorOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
  else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = priorOwner;
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return (r.stdout || "").trim();
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initRepo(prefix: string): { dir: string; head: string } {
  const dir = tempDir(prefix);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "qa@test"]);
  git(dir, ["config", "user.name", "qa"]);
  writeFileSync(join(dir, "README.md"), "fixture\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return { dir, head: git(dir, ["rev-parse", "HEAD"]).toLowerCase() };
}

function initBareRemote(): { bare: string; head: string; branch: string } {
  const work = initRepo("hb-1-29-89-work-");
  writeFileSync(join(work.dir, "lamp.ts"), 'export const porchLamp = "add the porch lamp";\n');
  git(work.dir, ["add", "lamp.ts"]);
  git(work.dir, ["commit", "-q", "-m", "lamp"]);
  const head = git(work.dir, ["rev-parse", "HEAD"]).toLowerCase();
  const branch = git(work.dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const bare = tempDir("hb-1-29-89-bare-");
  git(bare, ["init", "-q", "--bare"]);
  git(work.dir, ["remote", "add", "origin", bare]);
  git(work.dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  return { bare, head, branch };
}

function assumeForeignOwner() {
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
}

function envHasSafeDirectory(env: NodeJS.ProcessEnv | undefined): boolean {
  if (!env) return false;
  const n = Number(env.GIT_CONFIG_COUNT || "0");
  for (let i = 0; i < n; i++) {
    if (env[`GIT_CONFIG_KEY_${i}`] === "safe.directory" && env[`GIT_CONFIG_VALUE_${i}`] === "*") return true;
  }
  return String(env.GIT_CONFIG_GLOBAL || "").includes("homebase-git-safe-");
}

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _resetBotTriggersForTests();
  _resetCloudAgentsForTests();
  _setAuditorRepoForTests(null, null);
});

afterEach(() => {
  restoreOwnerEnv();
  _setAuditorRepoForTests(null, null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("1.29.89 gitSpawnEnv on remaining call sites", () => {
  test("auditor gitRead reads HEAD and a file on a foreign-owned repo", async () => {
    const repo = tempDir("hb-1-29-89-aud-");
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "qa@test"]);
    git(repo, ["config", "user.name", "qa"]);
    writeFileSync(join(repo, "lamp.ts"), 'export const porchLamp = "add the porch lamp";\n');
    git(repo, ["add", "lamp.ts"]);
    git(repo, ["commit", "-q", "-m", "lamp"]);
    const head = git(repo, ["rev-parse", "HEAD"]).toLowerCase();
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const floor = createFloor({
      name: "AuditForeign",
      idea: "read the commit",
      createdBy: actor,
      isDevcon1: false,
    });
    applySettingsPatch(floor.id, { auditorEnabled: true }, { actor });
    _setAuditorRepoForTests(floor.id, repo);
    assumeForeignOwner();

    const matched = await auditClaim({
      floorId: floor.id,
      step: "dev",
      ask: "add the porch lamp",
      claim: "add the porch lamp",
      commitSha: head,
      evidence: [
        { type: "commit", ref: head },
        { type: "file", ref: "lamp.ts" },
      ],
      dev: {
        diff: "add the porch lamp",
        buildOk: true,
        outOfScope: [],
        feature: "add the porch lamp",
      },
    });
    expect(matched.record?.verdict).toBe("match");
    expect(matched.record?.evidenceShows).toContain("lamp.ts");
  });

  test("served commit resolves to the 40-hex HEAD on a foreign-owned checkout", () => {
    const { dir, head } = initRepo("hb-1-29-89-sys-");
    assumeForeignOwner();
    expect(readGitCommit(dir)).toBe(head);
    expect(resolveServedCommit({ bundleRoot: dir, repoRoot: dir })).toBe(head);
  });

  test("COMMIT-file fallback still returns the stamped SHA under the foreign-owner flag", () => {
    const dir = tempDir("hb-1-29-89-commit-");
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    writeFileSync(join(dir, "COMMIT"), `${sha}\n`);
    assumeForeignOwner();
    expect(resolveServedCommit({ bundleRoot: dir, repoRoot: dir })).toBe(sha);
  });

  test("served commit stays null when neither .git nor COMMIT exists", () => {
    const dir = tempDir("hb-1-29-89-none-");
    writeFileSync(join(dir, "VERSION"), "1.29.89\n");
    assumeForeignOwner();
    expect(resolveServedCommit({ bundleRoot: dir, repoRoot: dir })).toBeNull();
    expect(readGitCommit(dir)).toBeNull();
  });

  test("bot git trigger ls-remote reads a local bare remote under the foreign-owner flag", async () => {
    const { bare, head, branch } = initBareRemote();
    const bot = await createBot({ name: "GitForeign" });
    const { trigger } = createBotTrigger(bot.id, {
      kind: "git",
      remote: "https://github.com/o/r.git",
      ref: `refs/heads/${branch}`,
      wakePrompt: "New commits landed.",
    });
    assumeForeignOwner();
    const spawn = spyOn(childProcess, "spawn");
    try {
      const row = getBotTrigger(trigger.id)!;
      const polled = await pollGitTrigger({ ...row, remote: bare, ref: `refs/heads/${branch}` });
      expect(polled.reason).toBe("baseline");
      expect(getBotTrigger(trigger.id)?.lastSeen).toBe(head);
      const gitCalls = spawn.mock.calls.filter((call) => call[0] === "git");
      expect(gitCalls.length).toBeGreaterThan(0);
      const opts = gitCalls[0]?.[2] as { env?: NodeJS.ProcessEnv } | undefined;
      expect(envHasSafeDirectory(opts?.env)).toBe(true);
    } finally {
      spawn.mockRestore();
    }
  });

  test("cloud agents ls-remote lists heads from a local bare remote under the foreign-owner flag", async () => {
    const { bare, head, branch } = initBareRemote();
    assumeForeignOwner();
    const cloud = await import("../../src/cloud_agents");
    const lookup = (cloud as { _cloudAgentGitLsRemoteForTests?: (repoUrl: string) => { heads: string[] } })
      ._cloudAgentGitLsRemoteForTests;
    expect(typeof lookup).toBe("function");
    const listing = lookup!(bare);
    expect(listing.heads).toContain(branch);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("operator push branch check accepts a good name and rejects a bad one under the foreign-owner flag", () => {
    assumeForeignOwner();
    const ok = explicitPushPlan("feature/hb-1-29-89");
    expect("error" in ok).toBe(false);
    if (!("error" in ok)) {
      expect(ok.dest).toBe("feature/hb-1-29-89");
      expect(ok.refspec).toBe("refs/heads/feature/hb-1-29-89:refs/heads/feature/hb-1-29-89");
    }
    expect(explicitPushPlan("bad name")).toEqual({ error: "invalid push branch" });
  });
});

describe("1.29.89 gitSpawnEnv global config write", () => {
  test("calling gitSpawnEnv twice writes the safe.directory file once", () => {
    const home = tempDir("hb-1-29-89-home-");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = qa\n");
    const first = gitSpawnEnv({ ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "" });
    const dest = String(first.GIT_CONFIG_GLOBAL || "");
    expect(dest).toContain("homebase-git-safe-");
    expect(existsSync(dest)).toBe(true);
    const before = statSync(dest);
    const writes = spyOn(fs, "writeFileSync");
    try {
      const second = gitSpawnEnv({ ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "" });
      expect(second.GIT_CONFIG_GLOBAL).toBe(dest);
      const destWrites = writes.mock.calls.filter((call) => String(call[0] || "").startsWith(dest));
      expect(destWrites).toHaveLength(0);
    } finally {
      writes.mockRestore();
    }
    const after = statSync(dest);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test("the written global config includes ~/.gitconfig and safe.directory=*", () => {
    const home = tempDir("hb-1-29-89-include-");
    const gitconfig = join(home, ".gitconfig");
    writeFileSync(gitconfig, "[user]\n\temail = qa@test\n");
    const env = gitSpawnEnv({ ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "" });
    const dest = String(env.GIT_CONFIG_GLOBAL || "");
    const text = readFileSync(dest, "utf8");
    expect(text).toContain("[include]");
    expect(text).toContain(gitconfig);
    expect(text).toMatch(/\[safe\]/);
    expect(text).toMatch(/directory\s*=\s*\*/);
  });

  test("a write failure does not throw and leaves GIT_CONFIG_GLOBAL unset", () => {
    const home = tempDir("hb-1-29-89-fail-");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = fail\n");
    const writes = spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw new Error("disk full");
    });
    const log = spyOn(consoleLog, "logError").mockImplementation(() => {});
    try {
      let env: NodeJS.ProcessEnv | undefined;
      expect(() => {
        env = gitSpawnEnv({ PATH: process.env.PATH, HOME: home });
      }).not.toThrow();
      expect(env?.GIT_CONFIG_GLOBAL).toBeUndefined();
      expect(log.mock.calls.length).toBeGreaterThan(0);
    } finally {
      log.mockRestore();
      writes.mockRestore();
    }
  });
});
