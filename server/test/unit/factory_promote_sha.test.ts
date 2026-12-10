/**
 * Every promote, push, publish, and release path refuses a commit that is
 * not the signed CLEAN sha. Sign-off of X does not authorize Y.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { upsertProject, type Project } from "../../src/config";
import { _setAuditorRepoForTests, auditClaim } from "../../src/factory/auditor";
import { createFloor } from "../../src/factory/floors";
import { PHASE4_TARGET_BRANCH, planRelease } from "../../src/factory/phase4";
import { recordSignoff } from "../../src/factory/signoffs";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import { applySettingsPatch } from "../../src/factory/settings";
import { runGitAction } from "../../src/git";
import { _setGithubRunnerForTests, createGithubRepoFromWorkspace } from "../../src/github";
import { buildHomebaseTools } from "../../src/homebase_tools";
import { saveMcpServer } from "../../src/mcp_server";
import { runOperatorCmd } from "../../src/operator_git_env";
import { fastForwardCheckout } from "../../src/recursive/scope";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import { signCleanCommit, storeCleanReview } from "../helpers/floor_repo";

function git(cwd: string, args: string[]): string {
  const ran = spawnSync(
    "git",
    ["-C", cwd, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args],
    { encoding: "utf8" },
  );
  if (ran.status !== 0) throw new Error(`${args.join(" ")}\n${ran.stderr || ran.stdout}`);
  return ran.stdout;
}

function unpublished(): { repo: string; remote: string; x: string; y: string } {
  const root = mkdtempSync(join(tmpdir(), "hb-promote-pub-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  git(root, ["init", "--bare", "-b", "main", remote]);
  git(repo, ["init", "-b", "feature"]);
  writeFileSync(join(repo, "src.ts"), "export const ready = 1;\n");
  git(repo, ["add", "src.ts"]);
  git(repo, ["commit", "-m", "x"]);
  const x = git(repo, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(repo, "src.ts"), "export function featureMarkerLanded() {\n  return true;\n}\n");
  git(repo, ["add", "src.ts"]);
  git(repo, ["commit", "-m", "y"]);
  const y = git(repo, ["rev-parse", "HEAD"]).trim();
  return { repo, remote, x, y };
}

function pair(): { repo: string; remote: string; x: string; y: string } {
  const root = mkdtempSync(join(tmpdir(), "hb-promote-sha-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  git(root, ["init", "--bare", "-b", "main", remote]);
  git(repo, ["init", "-b", "feature"]);
  writeFileSync(join(repo, "src.ts"), "export const ready = 1;\n");
  git(repo, ["add", "src.ts"]);
  git(repo, ["commit", "-m", "x"]);
  const x = git(repo, ["rev-parse", "HEAD"]).trim();
  writeFileSync(
    join(repo, "src.ts"),
    "export function featureMarkerLanded() {\n  return true;\n}\n",
  );
  git(repo, ["add", "src.ts"]);
  git(repo, ["commit", "-m", "y"]);
  const y = git(repo, ["rev-parse", "HEAD"]).trim();
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["update-ref", "refs/heads/feature", x]);
  git(repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(repo, ["update-ref", "refs/heads/feature", y]);
  return { repo, remote, x, y };
}

function project(repo: string, id: string): Project {
  upsertProject({ id, name: id, path: repo, ports: [], actions: [] });
  return { id, name: id, path: repo, ports: [], actions: [], stateDir: "" };
}

test("operator push of Y is refused after sign-off of X", () => {
  const fx = pair();
  signCleanCommit(fx.repo, fx.x);
  const result = runGitAction(project(fx.repo, "push-y"), { action: "push", branch: "feature" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/sign-off/);
  const remote = git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim();
  expect(remote).toBe(fx.x);
});

test("the git push route refuses Y", async () => {
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Promote-sha-route-ok-1!");
  const session = await auth.issueJwt({ kind: "session", subject: "dan" });
  const fx = pair();
  signCleanCommit(fx.repo, fx.x);
  const id = "push-route-y";
  project(fx.repo, id);
  const csrf = "csrf-promote-push";
  const res = await app.request(
    new Request(`http://127.0.0.1/api/projects/${id}/git`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({ action: "push", branch: "feature" }),
    }),
  );
  expect(res.status).toBe(400);
  expect(await res.text()).toMatch(/sign-off/);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("MCP homebase_git_push refuses Y", async () => {
  saveMcpServer({ allowMcpGitWrite: true });
  const fx = pair();
  signCleanCommit(fx.repo, fx.x);
  const id = "push-mcp-y";
  project(fx.repo, id);
  const tools = buildHomebaseTools("", false, {}, "mcp") as Record<
    string,
    { execute: (args: Record<string, unknown>) => Promise<string> }
  >;
  const raw = await tools.homebase_git_push!.execute({ projectId: id, branch: "feature" });
  const body = JSON.parse(raw) as { ok?: boolean; error?: string };
  expect(body.ok).toBe(false);
  expect(body.error || "").toMatch(/sign-off/);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("github publish of Y is refused", () => {
  const fx = unpublished();
  signCleanCommit(fx.repo, fx.x, "pub-y");
  _setGithubRunnerForTests((cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "auth") {
      return { code: 0, stdout: "Logged in to github.com account acme (keyring)\n", stderr: "" };
    }
    if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
      spawnSync("git", ["remote", "add", "origin", fx.remote], { cwd: fx.repo });
      return { code: 0, stdout: "https://github.com/acme/demo\n", stderr: "" };
    }
    const ran = runOperatorCmd(cmd, args, { cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
    return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
  });
  try {
    const result = createGithubRepoFromWorkspace({
      projectId: "pub-y",
      name: "pub-y",
      confirm: true,
      surface: "gui",
    });
    expect(result.ok).toBe(false);
    expect(result.error || "").toMatch(/sign-off/);
  } finally {
    _setGithubRunnerForTests(null);
  }
});

test("MCP homebase_github_create_repo refuses Y", async () => {
  saveMcpServer({ allowMcpGitWrite: true, allowMcpGithubRepos: true });
  const fx = unpublished();
  signCleanCommit(fx.repo, fx.x, "pub-mcp-y");
  _setGithubRunnerForTests((cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "auth") {
      return { code: 0, stdout: "Logged in to github.com account acme (keyring)\n", stderr: "" };
    }
    if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
      spawnSync("git", ["remote", "add", "origin", fx.remote], { cwd: fx.repo });
      return { code: 0, stdout: "https://github.com/acme/demo\n", stderr: "" };
    }
    const ran = runOperatorCmd(cmd, args, { cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
    return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
  });
  try {
    const tools = buildHomebaseTools("", false, {}, "mcp") as Record<
      string,
      { execute: (args: Record<string, unknown>) => Promise<string> }
    >;
    const raw = await tools.homebase_github_create_repo!.execute({
      projectId: "pub-mcp-y",
      name: "pub-mcp-y",
      confirm: true,
    });
    const body = JSON.parse(raw) as { ok?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(body.error || "").toMatch(/sign-off/);
  } finally {
    _setGithubRunnerForTests(null);
  }
});

test("phase4 plan and execute of Y are refused", async () => {
  const fx = pair();
  const projectId = "phase4-y";
  upsertProject({ id: projectId, name: projectId, path: fx.repo, ports: [], actions: [] });
  const floor = createFloor({
    name: "Phase4 exact",
    idea: "plan y",
    createdBy: { type: "human", id: "owner" },
    isDevcon1: true,
    workspaceProjectId: projectId,
  });
  applySettingsPatch(floor.id, { phase4Enabled: true, auditorEnabled: true }, { actor: { type: "human", id: "owner" } });
  _setAuditorRepoForTests(floor.id, fx.repo);
  storeCleanReview(floor.id, fx.x);
  recordSignoff({
    floorId: floor.id,
    role: "qa",
    stage: "release",
    actor: verifiedHumanFromSession({ sub: "owner" }),
    evidence: [{ type: "report", kind: "qa_report", ref: "reports/qa.txt" }],
    commit: fx.x,
  });
  const recorded = await auditClaim({
    floorId: floor.id,
    step: "dev",
    ask: "check the integration head",
    claim: "feature marker landed",
    evidence: [
      { type: "commit", ref: fx.y },
      { type: "file", ref: "diff.txt" },
    ],
    dev: { diff: "feature marker landed", buildOk: true, outOfScope: [], feature: "feature marker landed" },
    commitSha: fx.y,
  });
  expect(recorded.record?.verdict).toBe("match");
  const body = {
    floorId: floor.id,
    actor: { type: "human" as const, id: "owner" },
    specId: "spec_1",
    integrationBranch: "integration",
    targetBranch: PHASE4_TARGET_BRANCH,
    commit: fx.y,
    fingerprint: { previous: "abc123def456", current: "abc123def456" },
  };
  expect(statusOf(() => planRelease(body))).toBe(409);
  expect(statusOf(() => planRelease({ ...body, execute: true }))).toBe(409);
});

test("fast-forward of Y is refused", () => {
  const fx = pair();
  git(fx.repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  git(fx.repo, ["branch", "--set-upstream-to=origin/feature", "feature"]);
  signCleanCommit(fx.repo, fx.x);
  const result = fastForwardCheckout(fx.repo);
  expect(result.pulled).toBe(false);
  expect(result.note).toMatch(/sign-off/);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("MCP homebase_git_pull refuses Y", async () => {
  saveMcpServer({ allowMcpGitWrite: true });
  const fx = pair();
  git(fx.repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  signCleanCommit(fx.repo, fx.x, undefined, "feature");
  const id = "pull-mcp-y";
  project(fx.repo, id);
  const tools = buildHomebaseTools("", false, {}, "mcp") as Record<
    string,
    { execute: (args: Record<string, unknown>) => Promise<string> }
  >;
  const raw = await tools.homebase_git_pull!.execute({ projectId: id });
  const body = JSON.parse(raw) as { ok?: boolean; error?: string };
  expect(body.ok).toBe(false);
  expect(body.error || "").toMatch(/sign-off/);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("git pull of Y is refused", () => {
  const fx = pair();
  git(fx.repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  git(fx.repo, ["branch", "--set-upstream-to=origin/feature", "feature"]);
  signCleanCommit(fx.repo, fx.x, undefined, "feature");
  const result = runGitAction(project(fx.repo, "pull-y"), { action: "pull" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/sign-off/);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("git merge of Y is refused", () => {
  const fx = pair();
  git(fx.repo, ["branch", "other", fx.y]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  signCleanCommit(fx.repo, fx.x);
  const result = runGitAction(project(fx.repo, "merge-y"), { action: "merge", branch: "other" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/sign-off/);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

function statusOf(fn: () => void): number {
  try {
    fn();
    return 200;
  } catch (err) {
    return err instanceof HttpError ? err.status : 0;
  }
}
