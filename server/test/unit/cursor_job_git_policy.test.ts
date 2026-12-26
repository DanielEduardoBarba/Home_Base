/**
 * A job told not to commit must not commit, push, create a branch, or stash.
 * The handoff text is what the runner receives. Git write tools stay refused
 * unless allowGitWrites is set.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { Project } from "../../src/config";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  handoffPrompt,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { gitStatusSnapshot, runGitAction } from "../../src/git";
import { buildHomebaseTools } from "../../src/homebase_tools";

const dirs: string[] = [];

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-git-policy-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

function project(repo: string): Project {
  return { id: "demo", name: "demo", path: repo, ports: [], actions: [], stateDir: repo };
}

function harness() {
  const releases = new Map<string, () => void>();
  let seen = "";
  const tabs = new Map<string, { id: string; running: boolean; messages: Array<{ role: string; text: string }> }>();
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === "demo" ? { path: "" } : undefined),
    createChat: (_projectId, opts) => {
      const tab = { id: `chat-${tabs.size + 1}`, running: false, messages: [] as Array<{ role: string; text: string }> };
      tabs.set(tab.id, tab);
      void opts;
      return tab as never;
    },
    workspace: () => ({ tabs: [...tabs.values()] }) as never,
    runner: async (_projectId, opts: CursorJobRunOpts) => {
      seen = opts.prompt;
      const tab = tabs.get(opts.chatId);
      if (!tab) throw new Error("missing chat");
      tab.running = true;
      opts.onStarted?.();
      await new Promise<void>((resolve) => {
        releases.set(opts.chatId, () => {
          tab.messages.push({ role: "assistant", text: "Job finished.\nTests: pass" });
          tab.running = false;
          resolve();
        });
      });
    },
    validateModel: async () => {},
    lastRunError: () => undefined,
    modelIds: async () => [],
  });
  return {
    prompt: () => seen,
    release(chatId: string) {
      const fn = releases.get(chatId);
      if (!fn) throw new Error("no release");
      fn();
    },
  };
}

describe("cursor job git policy", () => {
  test("don't commit or push leaves no commit, push, branch, or stash", async () => {
    const repo = initRepo();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
    const branches = execFileSync("git", ["branch"], { cwd: repo, encoding: "utf8" });
    const stashes = execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" });
    const h = harness();
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Don't commit or push. Leave the other branch fix/1.27.2-ipc alone.",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("running");
    const prompt = h.prompt();
    expect(prompt).toContain("Do not commit");
    expect(prompt).toContain("Do not push");
    expect(prompt).toContain("Do not create or switch branches");
    expect(prompt).toContain("Do not stash");
    expect(prompt).not.toContain("development_grok");
    expect(prompt).not.toContain("commit and push");

    const p = project(repo);
    expect(runGitAction(p, { action: "commit", message: "nope" }).ok).toBe(false);
    expect(runGitAction(p, { action: "create_branch", name: "feature/not-allowed" }).ok).toBe(false);
    expect(runGitAction(p, { action: "stash", mode: "push", message: "nope" }).ok).toBe(false);
    expect(runGitAction(p, { action: "push", branch: "feature/not-allowed" }).ok).toBe(false);

    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })).toBe(head);
    expect(execFileSync("git", ["branch"], { cwd: repo, encoding: "utf8" })).toBe(branches);
    expect(execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" })).toBe(stashes);
    h.release(job.chatId);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })).toBe(head);
    expect(execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" })).toBe("");
  });

  test("allowGitWrites names only the requested branch", () => {
    const text = handoffPrompt("Ship the fix", { allowGitWrites: true, branch: "feature/explicit" });
    expect(text).toContain("feature/explicit");
    expect(text).not.toContain("development_grok");
    const unnamed = handoffPrompt("Ship the fix", { allowGitWrites: true });
    expect(unnamed).not.toContain("development_grok");
    expect(unnamed).toContain("explicit non-protected branch");
  });

  test("allowGitWrites job refuses push/commit on a protected branch", async () => {
    const repo = initRepo();
    const cur = execFileSync("git", ["branch", "--show-current"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
    if (cur !== "main") {
      execFileSync("git", ["branch", "-M", "main"], { cwd: repo });
    }
    execFileSync("git", ["checkout", "-b", "feature/prot-guard"], { cwd: repo });
    const h = harness();
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "write on feature only",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      allowGitWrites: true,
      branch: "feature/prot-guard",
    });
    expect(job.status).toBe("running");
    expect(job.namedBranch).toBe("feature/prot-guard");

    const p = project(repo);
    const pushMain = runGitAction(p, { action: "push", branch: "main" }, { surface: "gui" });
    expect(pushMain.ok).toBe(false);
    expect(pushMain.error || "").toMatch(/refusing git writes on protected branch main/i);

    execFileSync("git", ["checkout", "main"], { cwd: repo });
    writeFileSync(join(repo, "prot-blocked.txt"), "nope\n");
    const commitMain = runGitAction(
      p,
      { action: "commit", message: "blocked on main", stageAll: true },
      { surface: "gui" },
    );
    expect(commitMain.ok).toBe(false);
    expect(commitMain.error || "").toMatch(/refusing git writes on protected branch main/i);
    h.release(job.chatId);
  });

  test("git status lists stashes and does not pop them", () => {
    const repo = initRepo();
    writeFileSync(join(repo, "wip.txt"), "wip\n");
    execFileSync("git", ["add", "wip.txt"], { cwd: repo });
    execFileSync("git", ["stash", "push", "-m", "parked wip"], { cwd: repo });
    const before = execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" });
    const snap = gitStatusSnapshot(project(repo));
    expect(snap.ok).toBe(true);
    const stashes = (snap.data as { stashes?: string[] }).stashes || [];
    expect(stashes.some((line) => line.includes("parked wip"))).toBe(true);
    expect(execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" })).toBe(before);

    const tools = buildHomebaseTools("demo", true, {}, "mcp") as Record<
      string,
      { execute: (args: Record<string, unknown>) => Promise<string> }
    >;
    expect(tools.homebase_git_stash).toBeUndefined();
    expect(tools.homebase_git_status).toBeTruthy();
  });

  test("allowGitWrites job refuses commit and push on development", async () => {
    const repo = initRepo();
    execFileSync("git", ["branch", "-M", "main"], { cwd: repo });
    execFileSync("git", ["checkout", "-b", "feature/dev-guard"], { cwd: repo });
    const h = harness();
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "write on feature only",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      allowGitWrites: true,
      branch: "feature/dev-guard",
    });
    expect(job.status).toBe("running");
    const p = project(repo);
    execFileSync("git", ["checkout", "-b", "development"], { cwd: repo });
    const pushDev = runGitAction(p, { action: "push", branch: "development" }, { surface: "mcp", mcpWriteAllowed: true });
    expect(pushDev.ok).toBe(false);
    expect(pushDev.error || "").toMatch(/refusing git writes on protected branch development/i);
    writeFileSync(join(repo, "dev-blocked.txt"), "nope\n");
    const commitDev = runGitAction(
      p,
      { action: "commit", message: "blocked on development", stageAll: true },
      { surface: "mcp", mcpWriteAllowed: true },
    );
    expect(commitDev.ok).toBe(false);
    expect(commitDev.error || "").toMatch(/refusing git writes on protected branch development/i);
    h.release(job.chatId);
  });
});
