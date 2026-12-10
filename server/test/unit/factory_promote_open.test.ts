/**
 * Non-Factory repos keep the pre-floor git behavior. A floor binding comes
 * only from server records. A worker cannot unbind it from inside the repo.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { PROJECTS_PATH, RUNTIME_DIR, upsertProject, type Project } from "../../src/config";
import { classifyRepoBinding } from "../../src/factory/code_quality_gate";
import { runGitAction } from "../../src/git";
import { _setGithubRunnerForTests, connectWorkspaceToGithub, createGithubRepoFromWorkspace } from "../../src/github";
import { buildHomebaseTools } from "../../src/homebase_tools";
import { saveMcpServer } from "../../src/mcp_server";
import { runOperatorCmd } from "../../src/operator_git_env";
import { syncUpstream } from "../../src/recursive/scope";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import { signCleanCommit } from "../helpers/floor_repo";

const FLOORS = join(RUNTIME_DIR, "factory_floors.json");

function git(cwd: string, args: string[]): string {
  const ran = spawnSync(
    "git",
    ["-C", cwd, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args],
    { encoding: "utf8" },
  );
  if (ran.status !== 0) throw new Error(`${args.join(" ")}\n${ran.stderr || ran.stdout}`);
  return ran.stdout;
}

function pair(id: string): { repo: string; remote: string; x: string; y: string; project: Project } {
  const root = mkdtempSync(join(tmpdir(), "hb-open-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  git(root, ["init", "--bare", "-b", "main", remote]);
  git(repo, ["init", "-b", "feature"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  git(repo, ["config", "tag.gpgsign", "false"]);
  git(repo, ["config", "core.fsmonitor", "false"]);
  writeFileSync(join(repo, "src.ts"), "export const ready = 1;\n");
  git(repo, ["add", "src.ts"]);
  git(repo, ["commit", "-m", "x"]);
  const x = git(repo, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(repo, "src.ts"), "export const ready = 2;\n");
  git(repo, ["add", "src.ts"]);
  git(repo, ["commit", "-m", "y"]);
  const y = git(repo, ["rev-parse", "HEAD"]).trim();
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["update-ref", "refs/heads/feature", x]);
  git(repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(repo, ["update-ref", "refs/heads/feature", y]);
  const project = upsertProject({ id, name: id, path: repo, ports: [], actions: [] });
  return { repo, remote, x, y, project };
}

function tip(repo: string, branch = "feature"): string {
  return git(repo, ["rev-parse", `refs/heads/${branch}`]).trim();
}

async function session() {
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Promote-open-route-ok-1!");
  return auth.issueJwt({ kind: "session", subject: "dan" });
}

async function postGit(id: string, body: Record<string, unknown>) {
  const token = await session();
  const csrf = "csrf-open-git";
  return app.request(
    new Request(`http://127.0.0.1/api/projects/${id}/git`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token.token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify(body),
    }),
  );
}

function mcpTool(name: string) {
  saveMcpServer({ allowMcpGitWrite: true, allowMcpGithubRepos: true });
  const tools = buildHomebaseTools("", false, {}, "mcp") as Record<
    string,
    { execute: (args: Record<string, unknown>) => Promise<string> }
  >;
  return tools[name]!;
}

test("a non-Factory repo can push, pull, and merge through the git route and MCP", async () => {
  const fx = pair("open-plain");
  git(fx.repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  git(fx.repo, ["branch", "--set-upstream-to=origin/feature", "feature"]);
  git(fx.repo, ["branch", "other", fx.y]);

  const pushed = runGitAction(fx.project, { action: "push", branch: "other" });
  expect(pushed.ok).toBe(true);
  expect(git(fx.remote, ["rev-parse", "refs/heads/other"]).trim()).toBe(fx.y);

  const pulled = runGitAction(fx.project, { action: "pull" });
  expect(pulled.ok).toBe(true);
  expect(tip(fx.repo)).toBe(fx.y);

  git(fx.repo, ["reset", "--hard", fx.x]);
  const merged = runGitAction(fx.project, { action: "merge", branch: "other" });
  expect(merged.ok).toBe(true);
  expect(tip(fx.repo)).toBe(fx.y);

  git(fx.repo, ["reset", "--hard", fx.x]);
  const routePush = await postGit("open-plain", { action: "push", branch: "other" });
  expect(routePush.status).toBe(200);
  const routePull = await postGit("open-plain", { action: "pull" });
  expect(routePull.status).toBe(200);
  expect(tip(fx.repo)).toBe(fx.y);
  git(fx.repo, ["reset", "--hard", fx.x]);
  const routeMerge = await postGit("open-plain", { action: "merge", branch: "other" });
  expect(routeMerge.status).toBe(200);
  expect(tip(fx.repo)).toBe(fx.y);

  git(fx.repo, ["reset", "--hard", fx.x]);
  const mcpPush = JSON.parse(await mcpTool("homebase_git_push").execute({ projectId: "open-plain", branch: "other" })) as { ok?: boolean };
  expect(mcpPush.ok).toBe(true);
  git(fx.repo, ["reset", "--hard", fx.x]);
  const mcpPull = JSON.parse(await mcpTool("homebase_git_pull").execute({ projectId: "open-plain" })) as { ok?: boolean; error?: string };
  expect(mcpPull.ok).toBe(true);
  expect(tip(fx.repo)).toBe(fx.y);
  git(fx.repo, ["reset", "--hard", fx.x]);
  const mcpMerge = JSON.parse(await mcpTool("homebase_git_merge").execute({ projectId: "open-plain", branch: "other" })) as { ok?: boolean; error?: string };
  expect(mcpMerge.ok).toBe(true);
  expect(tip(fx.repo)).toBe(fx.y);
});

test("a floor repo still pulls a branch that is not the promote target", () => {
  const fx = pair("open-other-pull");
  git(fx.repo, ["branch", "hold", fx.x]);
  git(fx.repo, ["push", "origin", "refs/heads/feature:refs/heads/feature"]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  git(fx.repo, ["branch", "--set-upstream-to=origin/feature", "feature"]);
  signCleanCommit(fx.repo, fx.x, "open-other-pull", "hold");
  const pulled = runGitAction(fx.project, { action: "pull" });
  expect(pulled.ok).toBe(true);
  expect(tip(fx.repo)).toBe(fx.y);
  expect(tip(fx.repo, "hold")).toBe(fx.x);
});

test("a worker cannot unbind a floor repo from inside the checkout", () => {
  const fx = pair("open-unbind");
  git(fx.repo, ["update-ref", "refs/heads/feature", fx.x]);
  signCleanCommit(fx.repo, fx.x, "open-unbind", "feature");
  git(fx.repo, ["update-ref", "refs/heads/feature", fx.y]);
  git(fx.repo, ["config", "core.commentChar", ";"]);
  git(fx.repo, ["remote", "rename", "origin", "elsewhere"]);
  git(fx.repo, ["config", "core.worktree", fx.repo]);
  const pushed = runGitAction(fx.project, { action: "push", branch: "feature" });
  expect(pushed.ok).toBe(false);
  expect(pushed.error || "").toMatch(/sign-off|symlink|cannot be resolved|does not match|does not resolve/);
  const merged = runGitAction(fx.project, { action: "merge", branch: "feature" });
  expect(merged.ok).toBe(false);
  const real = join(fx.repo + "-real");
  renameSync(fx.repo, real);
  symlinkSync(real, fx.repo);
  const after = runGitAction(fx.project, { action: "push", branch: "feature" });
  expect(after.ok).toBe(false);
  expect(after.error || "").toMatch(/symlink/);
  expect(git(real, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.y);
});

test("an unreadable floor list, a missing path, a symlink, and a renamed remote still refuse", () => {
  const fx = pair("open-closed");
  signCleanCommit(fx.repo, fx.x, "open-closed");
  const saved = readFileSync(FLOORS);
  try {
    writeFileSync(FLOORS, "{");
    const listed = runGitAction(fx.project, { action: "push", branch: "feature" });
    expect(listed.ok).toBe(false);
    expect(listed.error || "").toMatch(/unreadable/);
  } finally {
    writeFileSync(FLOORS, saved);
  }

  const missing = pair("open-missing");
  signCleanCommit(missing.repo, missing.x, "open-missing");
  const gone = missing.repo + "-gone";
  renameSync(missing.repo, gone);
  const renamed = runGitAction(missing.project, { action: "push", branch: "feature" });
  expect(renamed.ok).toBe(false);
  expect(renamed.error || "").toMatch(/cannot be resolved|not a directory|missing/);
  expect(classifyRepoBinding("open-missing", missing.repo).kind).toBe("unresolved");

  const linked = pair("open-link");
  signCleanCommit(linked.repo, linked.x, "open-link");
  const moved = linked.repo + "-moved";
  renameSync(linked.repo, moved);
  symlinkSync(moved, linked.repo);
  const viaLink = runGitAction(linked.project, { action: "merge", branch: "feature" });
  expect(viaLink.ok).toBe(false);
  expect(viaLink.error || "").toMatch(/symlink/);

  git(fx.repo, ["update-ref", "refs/heads/feature", fx.x]);
  signCleanCommit(fx.repo, fx.x, "open-closed", "feature");
  git(fx.repo, ["update-ref", "refs/heads/feature", fx.y]);
  git(fx.repo, ["remote", "set-url", "origin", "https://example.invalid/other.git"]);
  const remote = runGitAction(fx.project, { action: "push", branch: "feature" });
  expect(remote.ok).toBe(false);
  expect(remote.error || "").toMatch(/sign-off/);
  expect(tip(fx.repo)).toBe(fx.y);
});

test("connect and both update-ref paths leave the promote branch in place", async () => {
  const fx = pair("open-noref");
  git(fx.repo, ["update-ref", "refs/heads/feature", fx.x]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  signCleanCommit(fx.repo, fx.x, "open-noref", "feature");
  expect(tip(fx.repo)).toBe(fx.x);

  const connected = connectWorkspaceToGithub({
    projectId: "open-noref",
    repo: "acme/not-a-real-repo",
    setUpstream: true,
    surface: "gui",
  });
  expect(connected.ok).toBe(false);
  expect(tip(fx.repo)).toBe(fx.x);

  const token = await session();
  const csrf = "csrf-open-connect";
  const route = await app.request(
    new Request("http://127.0.0.1/api/projects/open-noref/github/connect", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token.token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({ repo: "acme/not-a-real-repo", setUpstream: true }),
    }),
  );
  expect(route.status).toBeGreaterThanOrEqual(400);
  expect(tip(fx.repo)).toBe(fx.x);

  const mcp = JSON.parse(
    await mcpTool("homebase_github_connect_workspace").execute({
      projectId: "open-noref",
      repo: "acme/not-a-real-repo",
      setUpstream: true,
    }),
  ) as { ok?: boolean };
  expect(mcp.ok).toBe(false);
  expect(tip(fx.repo)).toBe(fx.x);

  git(fx.repo, ["branch", "--set-upstream-to=origin/feature", "feature"]);
  const noted = syncUpstream(fx.repo);
  expect(noted.pulled).toBe(false);
  expect(tip(fx.repo)).toBe(fx.x);
  git(fx.repo, ["remote", "set-url", "origin", join(tmpdir(), "hb-missing-remote.git")]);
  const failed = syncUpstream(fx.repo);
  expect(failed.pulled).toBe(false);
  expect(tip(fx.repo)).toBe(fx.x);

  const signer = join(tmpdir(), "hb-signer-fail.sh");
  writeFileSync(signer, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  chmodSync(signer, 0o755);
  git(fx.repo, ["config", "commit.gpgsign", "true"]);
  git(fx.repo, ["config", "gpg.format", "openpgp"]);
  git(fx.repo, ["config", "gpg.program", signer]);
  git(fx.repo, ["config", "user.signingkey", "abc"]);
  const signed = runOperatorCmd("git", ["commit", "--allow-empty", "-m", "should not land"], {
    cwd: fx.repo,
    timeoutMs: 20_000,
  });
  expect(signed.code).not.toBe(0);
  expect(tip(fx.repo)).toBe(fx.x);

  const commitRoute = await postGit("open-noref", { action: "commit", message: "route should not land", stageAll: false });
  expect(commitRoute.status).toBeGreaterThanOrEqual(400);
  expect(tip(fx.repo)).toBe(fx.x);
});

test("an unsigned feature branch push and merge on a floor repo succeed", () => {
  const fx = pair("feat-open");
  git(fx.repo, ["config", "commit.gpgsign", "false"]);
  signCleanCommit(fx.repo, fx.x, "feat-open");
  const pushed = runGitAction(fx.project, { action: "push", branch: "feature" });
  expect(pushed.ok).toBe(true);
  expect(git(fx.remote, ["rev-parse", "refs/heads/feature"]).trim()).toBe(fx.y);
  git(fx.repo, ["branch", "side", fx.y]);
  git(fx.repo, ["reset", "--hard", fx.x]);
  const merged = runGitAction(fx.project, { action: "merge", branch: "side" });
  expect(merged.ok).toBe(true);
  expect(tip(fx.repo)).toBe(fx.y);
});

test("an unreadable floor list blocks writes and leaves reads working", () => {
  const fx = pair("read-write");
  const saved = existsSync(FLOORS) ? readFileSync(FLOORS) : null;
  mkdirSync(dirname(FLOORS), { recursive: true });
  writeFileSync(FLOORS, "{");
  try {
    expect(runGitAction(fx.project, { action: "status" }).ok).toBe(true);
    expect(runGitAction(fx.project, { action: "log" }).ok).toBe(true);
    expect(runGitAction(fx.project, { action: "diff" }).ok).toBe(true);
    expect(runGitAction(fx.project, { action: "branches" }).ok).toBe(true);
    const fetched = runGitAction(fx.project, { action: "fetch" });
    expect(fetched.error || "").not.toMatch(/unreadable/);
    for (const action of [
      { action: "push" as const, branch: "feature" },
      { action: "pull" as const },
      { action: "merge" as const, branch: "feature" },
    ]) {
      const refused = runGitAction(fx.project, action);
      expect(refused.ok).toBe(false);
      expect(refused.error || "").toMatch(/unreadable/);
    }
  } finally {
    if (saved) writeFileSync(FLOORS, saved);
    else rmSync(FLOORS, { force: true });
  }
});

test("HTTP push reports an unreadable project list", async () => {
  const fx = pair("http-unreadable");
  const saved = existsSync(PROJECTS_PATH) ? readFileSync(PROJECTS_PATH) : null;
  try {
    writeFileSync(PROJECTS_PATH, "{");
    const res = await postGit(fx.project.id, { action: "push", branch: "feature" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("project list is unreadable");
  } finally {
    if (saved) writeFileSync(PROJECTS_PATH, saved);
    else rmSync(PROJECTS_PATH, { force: true });
  }
});

test("an unreadable project list is reported as unreadable", () => {
  const fx = pair("proj-list");
  signCleanCommit(fx.repo, fx.x, "proj-list");
  const saved = existsSync(PROJECTS_PATH) ? readFileSync(PROJECTS_PATH) : null;
  try {
    writeFileSync(PROJECTS_PATH, "{");
    const pushed = runGitAction(fx.project, { action: "push", branch: "feature" });
    expect(pushed.ok).toBe(false);
    expect(pushed.error || "").toBe("project list is unreadable");
  } finally {
    if (saved) writeFileSync(PROJECTS_PATH, saved);
    else rmSync(PROJECTS_PATH, { force: true });
  }
});

test("a non-Factory publish is not held for a sign-off", () => {
  const root = mkdtempSync(join(tmpdir(), "hb-open-pub-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  git(root, ["init", "--bare", "-b", "main", remote]);
  git(repo, ["init", "-b", "main"]);
  writeFileSync(join(repo, "README"), "hi\n");
  git(repo, ["add", "README"]);
  git(repo, ["commit", "-m", "init"]);
  upsertProject({ id: "open-pub", name: "open-pub", path: repo, ports: [], actions: [] });
  _setGithubRunnerForTests((cmd, args, opts) => {
    if (cmd === "gh" && args[0] === "auth") {
      return { code: 0, stdout: "Logged in to github.com account acme (keyring)\n", stderr: "" };
    }
    if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
      spawnSync("git", ["remote", "add", "origin", remote], { cwd: repo });
      return { code: 0, stdout: "https://github.com/acme/demo\n", stderr: "" };
    }
    const ran = runOperatorCmd(cmd, args, { cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
    return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
  });
  try {
    const result = createGithubRepoFromWorkspace({
      projectId: "open-pub",
      name: "open-pub",
      confirm: true,
      surface: "gui",
    });
    expect(result.ok).toBe(true);
    const refs = git(remote, ["ls-remote", "."]);
    expect(refs).toContain("refs/heads/development");
    expect(refs).not.toContain("refs/heads/main");
  } finally {
    _setGithubRunnerForTests(null);
  }
});
