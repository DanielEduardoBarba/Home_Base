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
import { classifyRepoBinding } from "../../src/factory/code_quality_gate";
import { createFloor, getFloor, _replaceFloorRecord } from "../../src/factory/floors";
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

function ownFeature(repo: string, x: string, y: string, projectId?: string): void {
  git(repo, ["update-ref", "refs/heads/feature", x]);
  signCleanCommit(repo, x, projectId, "feature");
  git(repo, ["update-ref", "refs/heads/feature", y]);
}

test("operator push of Y is refused after sign-off of X", () => {
  const fx = pair();
  ownFeature(fx.repo, fx.x, fx.y);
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
  ownFeature(fx.repo, fx.x, fx.y, "push-route-y");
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
  ownFeature(fx.repo, fx.x, fx.y, "push-mcp-y");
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
  signCleanCommit(fx.repo, fx.x, undefined, "feature");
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
  signCleanCommit(fx.repo, fx.x, "merge-y", "feature");
  const result = runGitAction(project(fx.repo, "merge-y"), { action: "merge", branch: "other" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/sign-off/);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("a promote pull merges the checked sha and does not follow unsigned Y", async () => {
  const fx = pair();
  const id = "pull-race";
  git(fx.repo, ["config", "commit.gpgsign", "false"]);
  git(fx.repo, ["update-ref", "refs/heads/feature", fx.x]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  git(fx.repo, ["push", "--force", "origin", "refs/heads/feature:refs/heads/feature"]);
  signCleanCommit(fx.repo, fx.x, id, "feature");
  git(fx.repo, ["fetch", "origin", "feature"]);
  git(fx.repo, ["branch", "--set-upstream-to=origin/feature", "feature"]);
  const landed = runGitAction(project(fx.repo, id), { action: "pull" });
  expect(landed.ok).toBe(true);
  expect(landed.data?.command).toBe(`git merge --ff-only ${fx.x}`);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);

  const tree = git(fx.repo, ["rev-parse", `${fx.x}^{tree}`]).trim();
  const unsigned = git(fx.repo, ["commit-tree", tree, "-p", fx.x, "-m", "unsigned"]).trim();
  git(fx.repo, ["push", "origin", `${unsigned}:refs/heads/feature`]);
  git(fx.repo, ["update-ref", "refs/remotes/origin/feature", fx.x]);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(unsigned);

  const raced = runGitAction(project(fx.repo, id), { action: "pull" });
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(unsigned);
  if (raced.ok) expect(raced.data?.command).toBe(`git merge --ff-only ${fx.x}`);
  else expect(raced.error || "").toMatch(/sign-off/);

  git(fx.repo, ["update-ref", "refs/remotes/origin/feature", fx.x]);
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Promote-sha-route-ok-1!");
  const session = await auth.issueJwt({ kind: "session", subject: "dan" });
  const csrf = "csrf-promote-pull-race";
  const res = await app.request(
    new Request(`http://127.0.0.1/api/projects/${id}/git`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({ action: "pull" }),
    }),
  );
  const text = await res.text();
  if (res.status === 200) expect(text).toContain(`git merge --ff-only ${fx.x}`);
  else expect(res.status).toBe(400);
  expect(text).not.toContain(unsigned);
  expect(git(fx.repo, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(unsigned);
});

test("fast-forward of Y from a worktree is refused", () => {
  const fx = pair();
  const id = "wt-promote";
  project(fx.repo, id);
  git(fx.repo, ["branch", "promote", fx.x]);
  git(fx.repo, ["push", "origin", `${fx.y}:refs/heads/promote`]);
  signCleanCommit(fx.repo, fx.x, id, "promote");
  git(fx.repo, ["fetch", "origin", "promote"]);
  git(fx.repo, ["branch", "--set-upstream-to=origin/promote", "promote"]);
  const wt = join(fx.repo, "..", "wt");
  git(fx.repo, ["worktree", "add", wt, "promote"]);
  expect(classifyRepoBinding(id, wt).kind).toBe("bound");
  const result = fastForwardCheckout(wt, id);
  expect(result.pulled).toBe(false);
  expect(result.note).toMatch(/sign-off/);
  expect(git(fx.repo, ["rev-parse", "refs/heads/promote"]).trim()).toBe(fx.x);
});

test("a floor record without a promote branch refuses writes", () => {
  const fx = pair();
  const id = "legacy-floor";
  const floorId = signCleanCommit(fx.repo, fx.x, id);
  const floor = getFloor(floorId);
  if (!floor) throw new Error("missing floor");
  const legacy = { ...floor };
  delete legacy.promoteBranch;
  _replaceFloorRecord(legacy);
  const result = runGitAction(project(fx.repo, id), { action: "push", branch: "feature" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/not declared/);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

test("pushing X to floor B's declared promote branch without B's sign-off is refused", () => {
  const fx = pair();
  const id = "own-declared";
  project(fx.repo, id);
  git(fx.repo, ["branch", "promote-b", fx.x]);
  signCleanCommit(fx.repo, fx.x, id);
  createFloor({
    name: "Floor B",
    idea: "owns promote-b",
    createdBy: { type: "human", id: "owner-b" },
    isDevcon1: false,
    workspaceProjectId: id,
    promoteBranch: "promote-b",
  });
  const result = runGitAction(project(fx.repo, id), { action: "push", branch: "promote-b" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/sign-off/);
  const remote = spawnSync("git", ["-C", fx.remote, "rev-parse", "--verify", "refs/heads/promote-b"], { encoding: "utf8" });
  expect(remote.status).not.toBe(0);
});

test("floor A signing X does not authorize floor B's promote branch", () => {
  const fx = pair();
  signCleanCommit(fx.repo, fx.y, "own-b", "feature");
  git(fx.repo, ["update-ref", "refs/heads/feature", fx.x]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  signCleanCommit(fx.repo, fx.x, "own-b");
  const result = runGitAction(project(fx.repo, "own-b"), { action: "push", branch: "feature" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toMatch(/sign-off/);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.x);
});

function statusOf(fn: () => void): number {
  try {
    fn();
    return 200;
  } catch (err) {
    return err instanceof HttpError ? err.status : 0;
  }
}
