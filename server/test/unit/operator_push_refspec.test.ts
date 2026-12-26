/**
 * Operator push must not follow HEAD, packed-refs, or branch.*.merge.
 * The destination in the refspec is what the protected-branch check sees.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runGitAction, isArgvAllowed, type GitAction } from "../../src/git";
import { explicitPushPlan } from "../../src/operator_push";
import type { Project } from "../../src/config";

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-c", "push.gpgSign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
}

function sha(cwd: string, ref: string): string {
  const r = spawnSync("git", ["rev-parse", "--verify", ref], { cwd, encoding: "utf8" });
  if (r.status !== 0) return "";
  return (r.stdout || "").trim();
}

function setup(): { repo: string; remote: string; main: string; feature: string; project: Project } {
  const root = mkdtempSync(join(tmpdir(), "hb-push-spec-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  git(root, ["init", "--bare", "-b", "main", remote]);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.email", "t@example.invalid"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "README"), "main\n");
  git(repo, ["add", "README"]);
  git(repo, ["commit", "-m", "main"]);
  const main = sha(repo, "HEAD");
  git(repo, ["branch", "feature"]);
  git(repo, ["checkout", "feature"]);
  writeFileSync(join(repo, "README"), "feature\n");
  git(repo, ["add", "README"]);
  git(repo, ["commit", "-m", "feature"]);
  const feature = sha(repo, "HEAD");
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "origin", "refs/heads/main:refs/heads/main"]);
  git(repo, ["checkout", "feature"]);
  const project = {
    id: "push-spec",
    name: "push-spec",
    path: repo,
    ports: [],
    actions: [],
  } as unknown as Project;
  return { repo, remote, main, feature, project };
}

test("explicit push plan names full refs and refuses protected destinations and HEAD", () => {
  const ok = explicitPushPlan("feature/login");
  expect("error" in ok).toBe(false);
  if (!("error" in ok)) {
    expect(ok.refspec).toBe("refs/heads/feature/login:refs/heads/feature/login");
    expect(ok.dest).toBe("feature/login");
    expect(ok.args).toEqual(["push", "-u", "origin", ok.refspec]);
    expect(ok.args.join(" ")).not.toContain("HEAD");
  }
  expect(explicitPushPlan("HEAD")).toEqual({ error: "push requires an explicit branch, not HEAD" });
  expect(explicitPushPlan("")).toEqual({ error: "push requires an explicit branch" });
  for (const name of ["main", "master", "development", "development_grok", "refs/heads/main"]) {
    const refused = explicitPushPlan(name);
    expect("error" in refused).toBe(true);
    if ("error" in refused) expect(refused.error).toContain("protected");
  }
  const mainAllowed = explicitPushPlan("main", { allowProtected: true });
  expect("error" in mainAllowed).toBe(true);
  const dev = explicitPushPlan("development", { allowProtected: true });
  const grok = explicitPushPlan("development_grok", { allowProtected: true });
  expect("error" in dev).toBe(false);
  expect("error" in grok).toBe(false);
  expect(isArgvAllowed(["push", "-u", "origin", "refs/heads/feature:refs/heads/feature"])).toBe(true);
});

function pushFeature(project: Project): ReturnType<typeof runGitAction> {
  const action: GitAction = { action: "push", branch: "feature" };
  return runGitAction(project, action);
}

test("push with HEAD pointed at main still pushes only refs/heads/feature", () => {
  const fx = setup();
  git(fx.repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const result = pushFeature(fx.project);
  expect(result.ok).toBe(true);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
  expect(sha(fx.remote, "refs/heads/feature")).toBe(fx.feature);
});

test("push ignores a rewritten refs/heads/main and a packed-refs main entry", () => {
  const fx = setup();
  git(fx.repo, ["checkout", "main"]);
  writeFileSync(join(fx.repo, "README"), "sneak\n");
  git(fx.repo, ["add", "README"]);
  git(fx.repo, ["commit", "-m", "on-main"]);
  git(fx.repo, ["checkout", "feature"]);
  const packed = `${fx.main} refs/heads/main\n`;
  rmSync(join(fx.repo, ".git", "refs", "heads", "main"));
  writeFileSync(join(fx.repo, ".git", "packed-refs"), `# pack-refs with: peeled fully-peeled sorted\n${packed}`);
  const result = pushFeature(fx.project);
  expect(result.ok).toBe(true);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
  expect(sha(fx.remote, "refs/heads/feature")).toBe(fx.feature);
});

test("push ignores branch.feature.merge pointed at main", () => {
  const fx = setup();
  git(fx.repo, ["config", "branch.feature.remote", "origin"]);
  git(fx.repo, ["config", "branch.feature.merge", "refs/heads/main"]);
  const result = pushFeature(fx.project);
  expect(result.ok).toBe(true);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
  expect(sha(fx.remote, "refs/heads/feature")).toBe(fx.feature);
});

test("MCP push of an explicit protected branch is refused and the remote ref stays", () => {
  const fx = setup();
  git(fx.repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const result = runGitAction(
    fx.project,
    { action: "push", branch: "main" },
    { surface: "mcp", mcpWriteAllowed: true },
  );
  expect(result.ok).toBe(false);
  expect(result.error || "").toContain("refusing to push protected branch main");
  expect(result.data?.needsConfirm).toBeUndefined();
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
  expect(sha(fx.remote, "refs/heads/feature")).toBe("");
});

test("GUI push of a protected branch asks for confirm and does not push yet", () => {
  const fx = setup();
  git(fx.repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const result = runGitAction(
    fx.project,
    { action: "push", branch: "main" },
    { surface: "gui" },
  );
  expect(result.ok).toBe(false);
  expect(result.error || "").toContain("refusing to push protected branch main");
  expect(result.data?.needsConfirm).toBe(true);
  expect(result.data?.code).toBe("protected_branch");
  expect(result.data?.branch).toBe("main");
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
});

test("GUI confirmed protected push runs and updates the remote", () => {
  const fx = setup();
  // Make local main ahead of remote so a confirmed push has something to send.
  git(fx.repo, ["checkout", "main"]);
  writeFileSync(join(fx.repo, "README"), "main-ahead\n");
  git(fx.repo, ["add", "README"]);
  git(fx.repo, ["commit", "-m", "ahead"]);
  const ahead = sha(fx.repo, "HEAD");
  const result = runGitAction(
    fx.project,
    { action: "push", branch: "main", confirmProtected: true },
    { surface: "gui" },
  );
  expect(result.ok).toBe(true);
  expect(sha(fx.remote, "refs/heads/main")).toBe(ahead);
});

test("MCP cannot bypass protected refuse with confirmProtected", () => {
  const fx = setup();
  const result = runGitAction(
    fx.project,
    { action: "push", branch: "main", confirmProtected: true },
    { surface: "mcp", mcpWriteAllowed: true },
  );
  expect(result.ok).toBe(false);
  expect(result.error || "").toContain("refusing to push protected branch main");
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
});

test("push without a branch does not read HEAD", () => {
  const fx = setup();
  const result = runGitAction(fx.project, { action: "push" });
  expect(result.ok).toBe(false);
  expect(result.error || "").toContain("explicit branch");
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
});

test("confirmProtected plan allows protected destinations", () => {
  const ok = explicitPushPlan("main", { confirmProtected: true });
  expect("error" in ok).toBe(false);
  if (!("error" in ok)) {
    expect(ok.dest).toBe("main");
    expect(ok.refspec).toBe("refs/heads/main:refs/heads/main");
  }
});

test("MCP push of development_grok is allowed and updates only that remote ref", () => {
  const fx = setup();
  git(fx.repo, ["branch", "development_grok", "feature"]);
  git(fx.repo, ["push", "origin", "refs/heads/development_grok:refs/heads/development_grok"]);
  git(fx.repo, ["checkout", "development_grok"]);
  writeFileSync(join(fx.repo, "README"), "grok-ahead\n");
  git(fx.repo, ["add", "README"]);
  git(fx.repo, ["commit", "-m", "grok-ahead"]);
  const ahead = sha(fx.repo, "HEAD");
  const result = runGitAction(
    fx.project,
    { action: "push", branch: "development_grok" },
    { surface: "mcp", mcpWriteAllowed: true },
  );
  expect(result.ok).toBe(true);
  expect(sha(fx.remote, "refs/heads/development_grok")).toBe(ahead);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
});

test("MCP still refuses development and main, and confirmProtected cannot bypass them", () => {
  const fx = setup();
  git(fx.repo, ["branch", "development", "main"]);
  git(fx.repo, ["push", "origin", "refs/heads/development:refs/heads/development"]);
  const devBefore = sha(fx.remote, "refs/heads/development");
  for (const branch of ["development", "main", "master"]) {
    const refused = runGitAction(
      fx.project,
      { action: "push", branch, confirmProtected: true },
      { surface: "mcp", mcpWriteAllowed: true },
    );
    expect(refused.ok).toBe(false);
    expect(refused.error || "").toContain(`refusing to push protected branch ${branch}`);
  }
  expect(sha(fx.remote, "refs/heads/development")).toBe(devBefore);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
  const planDev = explicitPushPlan("development", { allowMcpDevelopmentGrok: true });
  const planMain = explicitPushPlan("main", { allowMcpDevelopmentGrok: true });
  expect("error" in planDev).toBe(true);
  expect("error" in planMain).toBe(true);
  const planGrok = explicitPushPlan("development_grok", { allowMcpDevelopmentGrok: true });
  expect("error" in planGrok).toBe(false);
});

test("GUI push of development_grok still asks for confirm", () => {
  const fx = setup();
  git(fx.repo, ["branch", "development_grok", "feature"]);
  git(fx.repo, ["push", "origin", "refs/heads/development_grok:refs/heads/development_grok"]);
  const before = sha(fx.remote, "refs/heads/development_grok");
  const result = runGitAction(
    fx.project,
    { action: "push", branch: "development_grok" },
    { surface: "gui" },
  );
  expect(result.ok).toBe(false);
  expect(result.data?.needsConfirm).toBe(true);
  expect(sha(fx.remote, "refs/heads/development_grok")).toBe(before);
});

function mcpPush(project: Project, branch: string) {
  return runGitAction(
    project,
    { action: "push", branch },
    { surface: "mcp", mcpWriteAllowed: true },
  );
}

function seedBranch(fx: ReturnType<typeof setup>, name: string): string {
  git(fx.repo, ["branch", name, "feature"]);
  git(fx.repo, ["push", "origin", `refs/heads/${name}:refs/heads/${name}`]);
  git(fx.repo, ["checkout", name]);
  writeFileSync(join(fx.repo, "README"), `${name}-ahead\n`);
  git(fx.repo, ["add", "README"]);
  git(fx.repo, ["commit", "-m", `${name}-ahead`]);
  return sha(fx.repo, "HEAD");
}

test("QA: MCP push moves refs/heads/development_grok and Development_Grok on the bare remote", () => {
  for (const name of ["development_grok", "Development_Grok"]) {
    const fx = setup();
    const ahead = seedBranch(fx, name);
    const beforeMain = sha(fx.remote, "refs/heads/main");
    const result = mcpPush(fx.project, name);
    expect(result.ok).toBe(true);
    expect(sha(fx.remote, `refs/heads/${name}`)).toBe(ahead);
    expect(sha(fx.remote, "refs/heads/main")).toBe(beforeMain);
  }
});

test("QA: MCP refuses development, main, master, case variants, and refs/heads prefixes", () => {
  const fx = setup();
  git(fx.repo, ["branch", "development", "main"]);
  git(fx.repo, ["push", "origin", "refs/heads/development:refs/heads/development"]);
  git(fx.repo, ["branch", "master", "main"]);
  git(fx.repo, ["push", "origin", "refs/heads/master:refs/heads/master"]);
  const before = {
    development: sha(fx.remote, "refs/heads/development"),
    main: sha(fx.remote, "refs/heads/main"),
    master: sha(fx.remote, "refs/heads/master"),
  };
  const cases: Array<[string, string]> = [
    ["development", "development"],
    ["Development", "Development"],
    ["refs/heads/development", "development"],
    ["main", "main"],
    ["MAIN", "MAIN"],
    ["refs/heads/main", "main"],
    ["master", "master"],
    ["Master", "Master"],
    ["refs/heads/master", "master"],
  ];
  for (const [branch, dest] of cases) {
    const refused = mcpPush(fx.project, branch);
    expect(refused.ok).toBe(false);
    expect(refused.error || "").toContain(`refusing to push protected branch ${dest}`);
  }
  expect(sha(fx.remote, "refs/heads/development")).toBe(before.development);
  expect(sha(fx.remote, "refs/heads/main")).toBe(before.main);
  expect(sha(fx.remote, "refs/heads/master")).toBe(before.master);
});

test("QA: force, HEAD, empty branch, and colon refspec stay refused", () => {
  const fx = setup();
  const before = sha(fx.remote, "refs/heads/main");
  for (const branch of ["--force", "+development_grok", "HEAD", "", "feature:main", "refs/heads/feature:refs/heads/main"]) {
    const refused = mcpPush(fx.project, branch);
    expect(refused.ok).toBe(false);
  }
  expect(sha(fx.remote, "refs/heads/main")).toBe(before);
  expect(sha(fx.remote, "refs/heads/feature")).toBe("");
});

test("QA: feature-branch MCP push still succeeds", () => {
  const fx = setup();
  const result = mcpPush(fx.project, "feature");
  expect(result.ok).toBe(true);
  expect(sha(fx.remote, "refs/heads/feature")).toBe(fx.feature);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
});

test("QA: shared protected set still includes development_grok, development, main, and master", async () => {
  const { protectedPushBranches } = await import("../../src/operator_push");
  const set = protectedPushBranches();
  for (const name of ["development_grok", "development", "main", "master"]) {
    expect(set.has(name)).toBe(true);
  }
});

test("QA: GUI confirm for development and main is unchanged", () => {
  const fx = setup();
  git(fx.repo, ["branch", "development", "main"]);
  git(fx.repo, ["push", "origin", "refs/heads/development:refs/heads/development"]);
  const devBefore = sha(fx.remote, "refs/heads/development");
  for (const branch of ["development", "main"]) {
    const result = runGitAction(
      fx.project,
      { action: "push", branch },
      { surface: "gui" },
    );
    expect(result.ok).toBe(false);
    expect(result.data?.needsConfirm).toBe(true);
  }
  expect(sha(fx.remote, "refs/heads/development")).toBe(devBefore);
  expect(sha(fx.remote, "refs/heads/main")).toBe(fx.main);
});
