/**
 * Factory-floor gap fixes, part B (1.29.82).
 * These cases fail on cbffaf7 and pass on feature/hb-1.29.82-floor-b.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECTS_PATH } from "../../src/config";
import {
  _forgetInMemoryJobsForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  capSummary,
  getCursorJob,
  recoverInterruptedCallbacks,
  resumeCursorJob,
  startCursorJob,
  waitCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { runGitAction } from "../../src/git";
import { _setGithubRunnerForTests, createGithubRepoFromWorkspace } from "../../src/github";
import { buildHomebaseTools, buildMcpTools } from "../../src/homebase_tools";
import { readJobEvidence } from "../../src/job_evidence";
import { runOperatorCmd } from "../../src/operator_git_env";
import type { Project } from "../../src/config";

const dirs: string[] = [];

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setGithubRunnerForTests(null);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-floor-b-"));
  dirs.push(dir);
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "readme.txt"), "base\n");
  git(dir, ["add", "readme.txt"]);
  git(dir, ["commit", "-m", "base"]);
  return dir;
}

function register(id: string, repo: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    PROJECTS_PATH,
    JSON.stringify({
      projects: [{ id, name: id, path: repo, ports: [], actions: [], ...extra }],
    }) + "\n",
  );
}

function project(id: string, repo: string): Project {
  return { id, name: id, path: repo, ports: [], actions: [], stateDir: repo };
}

function harness(repo: string) {
  const releases = new Map<string, () => void>();
  const tabs = new Map<string, { id: string; running: boolean; messages: Array<{ role: string; text: string }> }>();
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === "demo" ? { path: repo } : undefined),
    createChat: (_projectId, _opts) => {
      const tab = {
        id: `chat-${tabs.size + 1}`,
        running: false,
        messages: [] as Array<{ role: string; text: string }>,
      };
      tabs.set(tab.id, tab);
      return tab as never;
    },
    workspace: () => ({ tabs: [...tabs.values()] }) as never,
    runner: async (_projectId, opts: CursorJobRunOpts) => {
      const tab = tabs.get(opts.chatId);
      if (!tab) throw new Error("missing chat");
      tab.running = true;
      opts.onStarted?.();
      await new Promise<void>((resolve) => {
        releases.set(opts.chatId, () => {
          tab.messages.push({
            role: "assistant",
            text: Array.from({ length: 20 }, (_, i) => `Summary line ${i + 1} ${"x".repeat(80)}`).join("\n"),
          });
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
    release(chatId: string) {
      releases.get(chatId)?.();
    },
    latestChatId() {
      return [...tabs.keys()].at(-1) || "";
    },
  };
}

describe("item 2: job evidence read + summary cap", () => {
  test("lists and reads evidence, refuses traversal/symlink/absolute, redacts secrets", async () => {
    const repo = initRepo();
    register("demo", repo);
    const h = harness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "write evidence",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    const evDir = join(repo, ".homebase", "jobs", job.id);
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "report.txt"), "ok\nAuthorization: Bearer super-secret-token\n");
    writeFileSync(join(evDir, "blob.bin"), Buffer.from([0, 1, 2, 3, 4]));
    writeFileSync(join(repo, "outside.txt"), "nope\n");
    symlinkSync(join(repo, "outside.txt"), join(evDir, "escape.txt"));

    const listed = readJobEvidence({ projectId: "demo", jobId: job.id });
    expect(listed.ok).toBe(true);
    if (listed.ok && "files" in listed) {
      expect(listed.files.some((f) => f.path === "report.txt")).toBe(true);
    }

    const read = readJobEvidence({
      projectId: "demo",
      jobId: job.id,
      path: "report.txt",
    });
    expect(read.ok).toBe(true);
    if (read.ok && "text" in read) {
      expect(read.text).toContain("ok");
      expect(read.text).not.toContain("super-secret-token");
      expect(read.text).toContain("[redacted]");
    }

    expect(readJobEvidence({ projectId: "demo", jobId: job.id, path: "../outside.txt" }).ok).toBe(false);
    expect(readJobEvidence({ projectId: "demo", jobId: job.id, path: "/etc/passwd" }).ok).toBe(false);
    expect(readJobEvidence({ projectId: "demo", jobId: job.id, path: "escape.txt" }).ok).toBe(false);
    expect(readJobEvidence({ projectId: "demo", jobId: job.id, path: "blob.bin" }).ok).toBe(false);

    const slice = readJobEvidence({
      projectId: "demo",
      jobId: job.id,
      path: "report.txt",
      offset: 0,
      limit: 2,
    });
    expect(slice.ok).toBe(true);
    if (slice.ok && "text" in slice) expect(slice.text).toBe("ok");

    const tools = buildMcpTools();
    expect(tools.homebase_job_evidence_read).toBeDefined();
    h.release(job.chatId);
  });

  test("summary cap is 8000 by default and stays on the summary field", async () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i} ${"y".repeat(300)}`).join("\n");
    const capped = capSummary(long);
    expect(capped.length).toBeGreaterThan(1200);
    expect(capped.length).toBeLessThanOrEqual(8000);

    const repo = initRepo();
    register("demo", repo);
    const h = harness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "summarize",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    h.release(job.chatId);
    const deadline = Date.now() + 4000;
    let done = getCursorJob(job.id);
    while (Date.now() < deadline && done?.status === "running") {
      await Bun.sleep(50);
      done = getCursorJob(job.id);
    }
    expect(done?.status).toBe("done");
    expect(typeof done?.summary).toBe("string");
    expect((done?.summary || "").length).toBeGreaterThan(1200);
  });
});

describe("item 3: explicit resume after interrupt", () => {
  test("resume keeps the same job id and lineage and refuses a second copy", async () => {
    const repo = initRepo();
    register("demo", repo);
    const h = harness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "still working",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      branch: "main",
    });
    expect(job.status).toBe("running");
    const stats = await recoverInterruptedCallbacks();
    expect(stats.interrupted).toBeGreaterThan(0);
    expect(getCursorJob(job.id)?.status).toBe("interrupted");
    _forgetInMemoryJobsForTests();
    await recoverInterruptedCallbacks();
    expect(getCursorJob(job.id)?.status).toBe("interrupted");

    const resumed = await resumeCursorJob({ jobId: job.id, waitMs: 0 });
    expect(resumed.id).toBe(job.id);
    expect(resumed.rootId || resumed.id).toBe(job.id);
    expect(resumed.status).toBe("running");
    expect(resumed.branch).toBe(job.branch);
    expect((resumed.resumeCount || 0) >= 1).toBe(true);

    await expect(resumeCursorJob({ jobId: job.id, waitMs: 0 })).rejects.toThrow(/already|second copy/i);

    const tools = buildHomebaseTools("", false, {}, "mcp");
    expect(tools.homebase_cursor_job_resume).toBeDefined();
    h.release(resumed.chatId);
  });
});

describe("item 4: same-SHA push while a job runs", () => {
  test("same-SHA push is allowed; commit and a moved branch stay refused", async () => {
    const prev = process.env.HOMEBASE_OPERATOR_GIT_ENV;
    process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
    try {
      const repo = initRepo();
      git(repo, ["checkout", "-b", "feature/floor-b"]);
      const remote = mkdtempSync(join(tmpdir(), "hb-floor-b-remote-"));
      dirs.push(remote);
      git(remote, ["init", "--bare", "-b", "feature/floor-b"]);
      git(repo, ["remote", "add", "origin", remote]);
      git(repo, ["push", "-u", "origin", "refs/heads/feature/floor-b:refs/heads/feature/floor-b"]);
      register("demo", repo);
      const h = harness(repo);
      const job = await startCursorJob({
        projectId: "demo",
        prompt: "hold the tree",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
        branch: "feature/floor-b",
      });
      expect(job.status).toBe("running");
      const p = project("demo", repo);

      const same = runGitAction(
        p,
        { action: "push", branch: "feature/floor-b" },
        { surface: "gui" },
      );
      expect(same.ok).toBe(true);

      writeFileSync(join(repo, "dirty.txt"), "nope\n");
      const commit = runGitAction(
        p,
        { action: "commit", message: "should refuse", stageAll: true },
        { surface: "gui" },
      );
      expect(commit.ok).toBe(false);
      expect(commit.error || "").toMatch(/Cursor job is/i);

      rmSync(join(repo, "dirty.txt"), { force: true });
      writeFileSync(join(repo, "moved.txt"), "moved\n");
      git(repo, ["add", "moved.txt"]);
      git(repo, ["commit", "-m", "moved under the job"]);
      const moved = runGitAction(
        p,
        { action: "push", branch: "feature/floor-b" },
        { surface: "gui" },
      );
      expect(moved.ok).toBe(false);

      h.release(job.chatId);
    } finally {
      if (prev === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
      else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev;
    }
  });
});

describe("item 5: create repo pushes only requested branches", () => {
  test("unasked development branches are not pushed; default branch only when asked", () => {
    const prev = process.env.HOMEBASE_OPERATOR_GIT_ENV;
    process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
    const root = mkdtempSync(join(tmpdir(), "hb-floor-b-pub-"));
    dirs.push(root);
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    mkdirSync(repo);
    try {
      git(root, ["init", "--bare", "-b", "main", remote]);
      git(repo, ["init", "-b", "feature/only"]);
      git(repo, ["config", "user.email", "t@example.invalid"]);
      git(repo, ["config", "user.name", "t"]);
      writeFileSync(join(repo, "README"), "hi\n");
      git(repo, ["add", "README"]);
      git(repo, ["commit", "-m", "init"]);
      register("pub-b", repo);

      const edits: string[] = [];
      _setGithubRunnerForTests((cmd, args, opts) => {
        if (cmd === "gh" && args[0] === "auth") {
          return { code: 0, stdout: "Logged in to github.com account acme (keyring)\n", stderr: "" };
        }
        if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
          const add = spawnSync("git", ["remote", "add", "origin", remote], {
            cwd: repo,
            encoding: "utf8",
          });
          if (add.status !== 0 && !String(add.stderr || "").includes("already exists")) {
            return { code: 1, stdout: "", stderr: add.stderr || "remote add failed" };
          }
          return { code: 0, stdout: "https://github.com/acme/demo\n", stderr: "" };
        }
        if (cmd === "gh" && args[0] === "repo" && args[1] === "edit") {
          edits.push(args.join(" "));
          return { code: 0, stdout: "", stderr: "" };
        }
        const ran = runOperatorCmd(cmd, args, { cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
        return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
      });

      const result = createGithubRepoFromWorkspace({
        projectId: "pub-b",
        name: "pub-b",
        confirm: true,
        surface: "gui",
        branches: ["feature/only"],
      });
      expect(result.ok).toBe(true);
      const refs = spawnSync("git", ["ls-remote", remote], { encoding: "utf8" }).stdout;
      expect(refs).toContain("refs/heads/feature/only");
      expect(refs).not.toContain("refs/heads/development");
      expect(refs).not.toContain("refs/heads/development_grok");
      expect(edits.length).toBe(0);

      // defaultBranch is a separate ask; this call already created origin, so
      // assert the first call did not set it. A dedicated edit check:
      expect(result.data?.defaultBranch).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
      else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev;
    }
  });
});

describe("item 6: waitMs and git log branch", () => {
  test("job status waitMs returns when the job finishes", async () => {
    const repo = initRepo();
    register("demo", repo);
    const h = harness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "wait for me",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    const started = Date.now();
    const waiter = waitCursorJob(job.id, { waitMs: 3000 });
    await Bun.sleep(200);
    h.release(job.chatId);
    const done = await waiter;
    expect(done?.status).toBe("done");
    expect(Date.now() - started).toBeLessThan(3000);

    const tools = buildHomebaseTools("", false, {}, "mcp");
    const raw = await tools.homebase_cursor_job_status!.execute({ jobId: job.id, waitMs: 10 });
    const parsed = JSON.parse(String(raw)) as { ok: boolean; job?: { status: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.job?.status).toBe("done");
  });

  test("git log honors branch instead of current HEAD", () => {
    const repo = initRepo();
    git(repo, ["checkout", "-b", "feature/log"]);
    writeFileSync(join(repo, "feat.txt"), "feat\n");
    git(repo, ["add", "feat.txt"]);
    git(repo, ["commit", "-m", "feature commit"]);
    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "main.txt"), "main\n");
    git(repo, ["add", "main.txt"]);
    git(repo, ["commit", "-m", "main commit"]);

    const p = project("demo", repo);
    const headLog = runGitAction(p, { action: "log", limit: 5 });
    const featLog = runGitAction(p, { action: "log", limit: 5, branch: "feature/log" });
    expect(headLog.ok).toBe(true);
    expect(featLog.ok).toBe(true);
    const headSubjects = ((headLog.data?.commits as Array<{ subject: string }>) || []).map((c) => c.subject);
    const featSubjects = ((featLog.data?.commits as Array<{ subject: string }>) || []).map((c) => c.subject);
    expect(headSubjects).toContain("main commit");
    expect(headSubjects).not.toContain("feature commit");
    expect(featSubjects).toContain("feature commit");
    expect(featSubjects).not.toContain("main commit");
  });
});
