/**
 * Home Base 1.29.84 — QA acceptance tests.
 *
 * Every test MUST FAIL on base commit 6ae52d8 (VERSION 1.29.83) and PASS
 * on the 1.29.84 head. No skips and no conditional expects.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { PROJECTS_PATH, type Project } from "../../src/config";
import {
  _holdActiveCursorJobForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  cancelCursorJob,
  getCursorJob,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { jobStallMs } from "../../src/cursor";
import { listJobEvidence, readJobEvidence } from "../../src/job_evidence";
import { MCP_FEATURE_DEFAULTS, buildMcpTools } from "../../src/homebase_tools";
import { saveMcpServer } from "../../src/mcp_server";
import { listNotifications } from "../../src/notifications";
import { installOwner, mcpCall } from "../helpers/mcp_debug_fixture";
import { mint } from "../helpers/mcp_floor_fixture";

const HEAVY_MS = 15_000;
const tempDirs: string[] = [];
let restoreOwner: () => void;
let savedProjectsJson: string | null = null;
const prevGitEnv = process.env.HOMEBASE_OPERATOR_GIT_ENV;
const prevIdleWarn = process.env.HOMEBASE_JOB_IDLE_WARN_MS;
const prevStall = process.env.HOMEBASE_JOB_STALL_MS;

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function initGitRepo(branch = "main"): string {
  const dir = makeTempDir("hb-12984-git-");
  git(dir, ["init", "-b", branch]);
  git(dir, ["config", "user.email", "qa@example.invalid"]);
  git(dir, ["config", "user.name", "QA"]);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function registerProjectInConfig(id: string, dir: string): void {
  let existing: Array<Record<string, unknown>> = [];
  if (existsSync(PROJECTS_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(PROJECTS_PATH, "utf8")) as { projects?: Array<Record<string, unknown>> };
      if (Array.isArray(parsed.projects)) existing = parsed.projects;
    } catch {
      existing = [];
    }
  }
  const next = existing.filter((p) => p.id !== id);
  next.push({ id, name: id, path: dir, ports: [], actions: [] } satisfies Partial<Project> as Record<string, unknown>);
  writeFileSync(PROJECTS_PATH, JSON.stringify({ projects: next }, null, 2) + "\n");
}

function makeCursorHarness(projectId: string, repoPath: string) {
  const releases = new Map<string, (reply?: string) => void>();
  const tabs = new Map<string, { id: string; running: boolean; messages: Array<{ role: string; text: string }> }>();
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === projectId ? { path: repoPath } : undefined),
    createChat: () => {
      const tab = {
        id: `chat-${tabs.size + 1}`,
        running: false,
        messages: [] as Array<{ role: string; text: string }>,
      };
      tabs.set(tab.id, tab);
      return tab as never;
    },
    workspace: () => ({ tabs: [...tabs.values()] }) as never,
    runner: async (_pid, opts: CursorJobRunOpts) => {
      const tab = tabs.get(opts.chatId);
      if (!tab) throw new Error("missing chat");
      tab.running = true;
      opts.onStarted?.();
      await new Promise<void>((resolve) => {
        releases.set(opts.chatId, (reply = "Job finished.\nTests: pass") => {
          tab.messages.push({ role: "assistant", text: reply });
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
    release(chatId: string, reply?: string) {
      const fn = releases.get(chatId);
      if (fn) fn(reply);
    },
    releaseAll() {
      for (const fn of [...releases.values()]) fn();
      releases.clear();
    },
  };
}

function parseToolJson(res: { isError: boolean; text: string }): Record<string, unknown> {
  try {
    return JSON.parse(res.text) as Record<string, unknown>;
  } catch {
    return { raw: res.text };
  }
}

function evidenceCode(result: { ok: boolean; code?: string }): string {
  return String(result.code || "");
}

function idleNotesFor(jobId: string) {
  return listNotifications({ limit: 100 }).items.filter((n) => {
    const title = String(n.title || "").toLowerCase();
    const metaJob = String((n.meta as { jobId?: string } | undefined)?.jobId || "");
    return title.includes("cursor job idle") && metaJob === jobId;
  });
}

async function loadIdleSweeper() {
  const jobsMod = await import("../../src/cursor_jobs");
  expect(typeof jobsMod.sweepCursorJobIdleWarnings).toBe("function");
  expect(typeof jobsMod.startCursorJobIdleSweeper).toBe("function");
  expect(typeof jobsMod.stopCursorJobIdleSweeper).toBe("function");
  expect(typeof jobsMod.cursorJobIdleSweeperRunning).toBe("function");
  expect(typeof jobsMod._setCursorJobNowForTests).toBe("function");
  expect(typeof jobsMod._setCursorJobLastActivityForTests).toBe("function");
  expect(typeof jobsMod.touchCursorJobActivity).toBe("function");
  expect(typeof jobsMod.jobIdleWarnMs).toBe("function");
  return jobsMod;
}

beforeAll(() => {
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  if (existsSync(PROJECTS_PATH)) {
    savedProjectsJson = readFileSync(PROJECTS_PATH, "utf8");
  }
  restoreOwner = installOwner();
  saveMcpServer({
    enabled: true,
    features: {
      ...MCP_FEATURE_DEFAULTS,
      factory: true,
      projects: true,
      status: true,
      notifications: true,
    },
  });
});

afterAll(() => {
  _setCursorJobDepsForTests(null);
  _resetCursorJobsForTests();
  restoreOwner();
  if (savedProjectsJson !== null) {
    writeFileSync(PROJECTS_PATH, savedProjectsJson);
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
  if (prevGitEnv === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
  else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevGitEnv;
  if (prevIdleWarn === undefined) delete process.env.HOMEBASE_JOB_IDLE_WARN_MS;
  else process.env.HOMEBASE_JOB_IDLE_WARN_MS = prevIdleWarn;
  if (prevStall === undefined) delete process.env.HOMEBASE_JOB_STALL_MS;
  else process.env.HOMEBASE_JOB_STALL_MS = prevStall;
});

beforeEach(() => {
  _setCursorJobDepsForTests(null);
  _resetCursorJobsForTests();
  _holdActiveCursorJobForTests(null);
});

afterEach(() => {
  _setCursorJobDepsForTests(null);
  _resetCursorJobsForTests();
  _holdActiveCursorJobForTests(null);
  if (prevIdleWarn === undefined) delete process.env.HOMEBASE_JOB_IDLE_WARN_MS;
  else process.env.HOMEBASE_JOB_IDLE_WARN_MS = prevIdleWarn;
  if (prevStall === undefined) delete process.env.HOMEBASE_JOB_STALL_MS;
  else process.env.HOMEBASE_JOB_STALL_MS = prevStall;
});

describe("1.29.84 item 1: idle warning sweeper without polling", () => {
  test("a running job nobody polls gets exactly one idle notification before the stall kill", async () => {
    process.env.HOMEBASE_JOB_IDLE_WARN_MS = "200";
    process.env.HOMEBASE_JOB_STALL_MS = "2000";
    const jobsMod = await loadIdleSweeper();
    expect(jobsMod.jobIdleWarnMs()).toBeLessThan(jobStallMs("idle-warn"));

    const repo = initGitRepo("feature/idle-sweep");
    const pid = "idle-sweep";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Quiet job nobody polls",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      _holdActiveCursorJobForTests(job.id);

      let now = Date.now();
      jobsMod._setCursorJobNowForTests(() => now);
      jobsMod._setCursorJobLastActivityForTests(job.id, now - 400);

      expect(idleNotesFor(job.id).length).toBe(0);
      const first = jobsMod.sweepCursorJobIdleWarnings(now);
      expect(first.warned).toBe(1);
      expect(idleNotesFor(job.id).length).toBe(1);

      const still = getCursorJob(job.id);
      expect(still?.status).toBe("running");

      now += 2_500;
      expect(now - (still?.lastActivityAt || 0)).toBeGreaterThanOrEqual(jobStallMs(job.id));
      await cancelCursorJob({ projectId: pid, jobId: job.id });
      const afterKill = getCursorJob(job.id);
      expect(afterKill?.status === "running" || afterKill?.status === "queued").toBe(false);
      jobsMod.sweepCursorJobIdleWarnings(now);
      expect(idleNotesFor(job.id).length).toBe(1);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("activity resets the idle episode so a later idle period can warn again", async () => {
    process.env.HOMEBASE_JOB_IDLE_WARN_MS = "200";
    process.env.HOMEBASE_JOB_STALL_MS = "5000";
    const jobsMod = await loadIdleSweeper();
    const repo = initGitRepo("feature/idle-reset");
    const pid = "idle-reset";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Idle then active then idle",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      _holdActiveCursorJobForTests(job.id);

      let now = Date.now();
      jobsMod._setCursorJobNowForTests(() => now);
      jobsMod._setCursorJobLastActivityForTests(job.id, now - 400);
      jobsMod.sweepCursorJobIdleWarnings(now);
      expect(idleNotesFor(job.id).length).toBe(1);

      now += 50;
      jobsMod.touchCursorJobActivity(job.id, now);
      jobsMod.sweepCursorJobIdleWarnings(now);
      expect(idleNotesFor(job.id).length).toBe(1);

      now += 400;
      jobsMod.sweepCursorJobIdleWarnings(now);
      expect(idleNotesFor(job.id).length).toBe(2);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("repeated sweeps do not emit duplicate idle notifications", async () => {
    process.env.HOMEBASE_JOB_IDLE_WARN_MS = "200";
    process.env.HOMEBASE_JOB_STALL_MS = "5000";
    const jobsMod = await loadIdleSweeper();
    const repo = initGitRepo("feature/idle-dup");
    const pid = "idle-dup";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Stay idle across sweeps",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      _holdActiveCursorJobForTests(job.id);

      const now = Date.now();
      jobsMod._setCursorJobNowForTests(() => now);
      jobsMod._setCursorJobLastActivityForTests(job.id, now - 400);
      expect(jobsMod.sweepCursorJobIdleWarnings(now).warned).toBe(1);
      expect(jobsMod.sweepCursorJobIdleWarnings(now).warned).toBe(0);
      expect(jobsMod.sweepCursorJobIdleWarnings(now + 10).warned).toBe(0);
      expect(idleNotesFor(job.id).length).toBe(1);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("the idle sweeper stops on shutdown and a misconfigured warn threshold is clamped below stall", async () => {
    process.env.HOMEBASE_JOB_IDLE_WARN_MS = "9000";
    process.env.HOMEBASE_JOB_STALL_MS = "1000";
    const jobsMod = await loadIdleSweeper();
    expect(jobsMod.jobIdleWarnMs()).toBeLessThan(jobStallMs("idle-warn"));
    expect(jobsMod.jobIdleWarnMs()).toBe(999);

    const repo = initGitRepo("feature/idle-stop");
    const pid = "idle-stop";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Sweeper shutdown",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      _holdActiveCursorJobForTests(job.id);

      jobsMod.startCursorJobIdleSweeper({ intervalMs: 50 });
      expect(jobsMod.cursorJobIdleSweeperRunning()).toBe(true);
      jobsMod.stopCursorJobIdleSweeper();
      expect(jobsMod.cursorJobIdleSweeperRunning()).toBe(false);

      jobsMod._setCursorJobLastActivityForTests(job.id, Date.now() - 5_000);
      await Bun.sleep(150);
      expect(idleNotesFor(job.id).length).toBe(0);
    } finally {
      jobsMod.stopCursorJobIdleSweeper();
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.84 item 2: evidence hard links are refused", () => {
  test("a hard link in evidence to a project file is omitted from listing and refused on read; a normal file still reads", async () => {
    const repo = initGitRepo("feature/ev-hardlink");
    const pid = "ev-hardlink";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("ev-hardlink");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      writeFileSync(join(repo, "secret-project.txt"), "PROJECT_HARDLINK_SECRET\n");
      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "ok.md"), "inside evidence\n");
      linkSync(join(repo, "secret-project.txt"), join(evDir, "stolen.txt"));

      const listed = listJobEvidence({ projectId: pid, jobId: job.id });
      expect(listed.ok).toBe(true);
      const paths = listed.ok && "files" in listed ? listed.files.map((f) => f.path) : [];
      expect(paths).toContain("ok.md");
      expect(paths).not.toContain("stolen.txt");
      expect(JSON.stringify(listed)).not.toContain("PROJECT_HARDLINK_SECRET");

      const stolen = readJobEvidence({ projectId: pid, jobId: job.id, path: "stolen.txt" });
      expect(stolen.ok).toBe(false);
      expect(evidenceCode(stolen)).toBe("hardlink_refused");
      expect(JSON.stringify(stolen)).not.toContain("PROJECT_HARDLINK_SECRET");

      const okRead = readJobEvidence({ projectId: pid, jobId: job.id, path: "ok.md" });
      expect(okRead.ok).toBe(true);
      expect(okRead.ok && "text" in okRead ? okRead.text : "").toContain("inside evidence");

      const mcpStolen = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        path: "stolen.txt",
      });
      const mcpBody = parseToolJson(mcpStolen);
      expect(mcpBody.ok).toBe(false);
      expect(String(mcpBody.code || "")).toBe("hardlink_refused");
      expect(mcpStolen.text).not.toContain("PROJECT_HARDLINK_SECRET");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.84 item 3: dead realpath comparison removed from inspectEvidenceRoot", () => {
  test("inspectEvidenceRoot no longer compares realpathSync(abs) to itself, and a normal evidence root still lists", async () => {
    const src = await Bun.file(new URL("../../src/job_evidence.ts", import.meta.url)).text();
    expect(src).not.toContain("const expected = realpathSync(abs)");
    expect(src).toContain("if (!insideRoot(projectReal, real))");

    const repo = initGitRepo("feature/ev-realpath");
    const pid = "ev-realpath";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "ok.md"), "realpath cleanup still lists\n");

      const listed = listJobEvidence({ projectId: pid, jobId: job.id });
      expect(listed.ok).toBe(true);
      expect(listed.ok && "files" in listed ? listed.files.map((f) => f.path) : []).toContain("ok.md");

      const okRead = readJobEvidence({ projectId: pid, jobId: job.id, path: "ok.md" });
      expect(okRead.ok).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

function jobEvidenceRoot(jobId: string): string {
  return `.homebase/jobs/${jobId}`;
}

function snapshotTree(dir: string): string {
  if (!existsSync(dir)) return "missing";
  const rows: string[] = [];
  const walk = (cur: string, rel: string) => {
    const st = lstatSync(cur);
    rows.push(`${rel}|${st.mode}|${st.size}|${st.mtimeMs}|${st.nlink}|${st.isSymbolicLink() ? "lnk" : st.isDirectory() ? "dir" : "file"}`);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    for (const name of readdirSync(cur).sort()) {
      walk(join(cur, name), rel ? `${rel}/${name}` : name);
    }
  };
  walk(dir, "");
  return rows.join("\n");
}

describe("1.29.84 item 4: job evidence root selection (gap 18)", () => {
  test("homebase_job_evidence_read with root = project job evidence folder reads a real file there; docs/factory read still works", async () => {
    const repo = initGitRepo("feature/gap18-read");
    const pid = "gap18-read";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("gap18-read");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      const jobRoot = jobEvidenceRoot(job.id);
      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "job-note.md"), "JOB_EVIDENCE_FILE\n");
      mkdirSync(join(repo, "docs", "factory"), { recursive: true });
      writeFileSync(join(repo, "docs", "factory", "qa.md"), "FACTORY_EVIDENCE_FILE\n");

      const jobRead = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobRoot,
        path: "job-note.md",
      });
      expect(jobRead.isError).toBe(false);
      const jobBody = parseToolJson(jobRead);
      expect(jobBody.ok).toBe(true);
      expect(String(jobBody.text || "")).toContain("JOB_EVIDENCE_FILE");
      expect(String(jobBody.root || jobRoot)).toContain(".homebase/jobs/");

      const factoryRead = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: "docs/factory",
        path: "qa.md",
      });
      expect(factoryRead.isError).toBe(false);
      const factoryBody = parseToolJson(factoryRead);
      expect(factoryBody.ok).toBe(true);
      expect(String(factoryBody.text || "")).toContain("FACTORY_EVIDENCE_FILE");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("symlink pointing outside the job evidence folder is refused for a file and for the folder itself", async () => {
    const repo = initGitRepo("feature/gap18-symlink");
    const pid = "gap18-symlink";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("gap18-symlink");
    const outsideDir = makeTempDir("hb-12984-gap18-out-");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      writeFileSync(join(outsideDir, "outside.txt"), "OUTSIDE_GAP18_SECRET\n");
      mkdirSync(join(repo, "docs", "factory"), { recursive: true });
      writeFileSync(join(repo, "docs", "factory", "qa.md"), "FACTORY_OK\n");

      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "ok.md"), "inside job evidence\n");
      symlinkSync(join(outsideDir, "outside.txt"), join(evDir, "escape.txt"));

      const fileLink = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "escape.txt",
      });
      const fileBody = parseToolJson(fileLink);
      expect(fileBody.ok).toBe(false);
      expect(String(fileBody.code || "")).toBe("symlink_refused");
      expect(fileLink.text).not.toContain("OUTSIDE_GAP18_SECRET");

      rmSync(evDir, { recursive: true, force: true });
      mkdirSync(join(repo, ".homebase", "jobs"), { recursive: true });
      symlinkSync(outsideDir, evDir);

      const folderLink = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "outside.txt",
      });
      const folderBody = parseToolJson(folderLink);
      expect(folderBody.ok).toBe(false);
      expect(String(folderBody.code || "")).toBe("evidence_root_symlink");
      expect(folderLink.text).not.toContain("OUTSIDE_GAP18_SECRET");

      const factoryRead = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: "docs/factory",
        path: "qa.md",
      });
      expect(parseToolJson(factoryRead).ok).toBe(true);
      expect(String(parseToolJson(factoryRead).text || "")).toContain("FACTORY_OK");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("hard-linked file in the job evidence folder is refused with hardlink_refused, same as docs/factory", async () => {
    const repo = initGitRepo("feature/gap18-hardlink");
    const pid = "gap18-hardlink";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("gap18-hardlink");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      writeFileSync(join(repo, "secret-project.txt"), "PROJECT_GAP18_HARDLINK\n");
      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "ok.md"), "inside job evidence\n");
      linkSync(join(repo, "secret-project.txt"), join(evDir, "stolen.txt"));

      mkdirSync(join(repo, "docs", "factory"), { recursive: true });
      writeFileSync(join(repo, "docs", "factory", "qa.md"), "FACTORY_OK\n");
      linkSync(join(repo, "secret-project.txt"), join(repo, "docs", "factory", "stolen.txt"));

      const jobStolen = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "stolen.txt",
      });
      const jobBody = parseToolJson(jobStolen);
      expect(jobBody.ok).toBe(false);
      expect(String(jobBody.code || "")).toBe("hardlink_refused");
      expect(jobStolen.text).not.toContain("PROJECT_GAP18_HARDLINK");

      const factoryStolen = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: "docs/factory",
        path: "stolen.txt",
      });
      const factoryBody = parseToolJson(factoryStolen);
      expect(factoryBody.ok).toBe(false);
      expect(String(factoryBody.code || "")).toBe("hardlink_refused");
      expect(factoryStolen.text).not.toContain("PROJECT_GAP18_HARDLINK");

      const jobOk = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "ok.md",
      });
      expect(parseToolJson(jobOk).ok).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("path with .., an absolute path, or an unknown root value is refused", async () => {
    const repo = initGitRepo("feature/gap18-paths");
    const pid = "gap18-paths";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("gap18-paths");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      writeFileSync(join(repo, "secret-outside.txt"), "OUTSIDE_PATH_SECRET\n");
      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      writeFileSync(join(evDir, "ok.md"), "inside job evidence\n");
      mkdirSync(join(repo, "docs", "factory"), { recursive: true });
      writeFileSync(join(repo, "docs", "factory", "qa.md"), "FACTORY_OK\n");

      const traversal = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "../../../secret-outside.txt",
      });
      expect(parseToolJson(traversal).ok).toBe(false);
      expect(traversal.text).not.toContain("OUTSIDE_PATH_SECRET");

      const absolute = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: join(repo, "secret-outside.txt"),
      });
      expect(parseToolJson(absolute).ok).toBe(false);
      expect(absolute.text).not.toContain("OUTSIDE_PATH_SECRET");

      const unknown = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: "docs/other",
        path: "qa.md",
      });
      const unknownBody = parseToolJson(unknown);
      expect(unknownBody.ok).toBe(false);
      expect(String(unknownBody.code || "")).toBe("unknown_root");
      expect(unknown.text).not.toContain("FACTORY_OK");
      expect(unknown.text).not.toContain("inside job evidence");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("another project's job evidence folder is refused", async () => {
    const repoA = initGitRepo("feature/gap18-proja");
    const repoB = initGitRepo("feature/gap18-projb");
    const pidA = "gap18-proja";
    const pidB = "gap18-projb";
    registerProjectInConfig(pidA, repoA);
    registerProjectInConfig(pidB, repoB);
    const hA = makeCursorHarness(pidA, repoA);
    const caller = mint("gap18-cross");
    try {
      const jobA = await startCursorJob({
        projectId: pidA,
        prompt: "Collect QA evidence",
        cwd: repoA,
        waitMs: 0,
        source: "mcp",
      });
      hA.release(jobA.chatId);
      _holdActiveCursorJobForTests(jobA.id);

      const evA = join(repoA, ".homebase", "jobs", jobA.id);
      mkdirSync(evA, { recursive: true });
      writeFileSync(join(evA, "a.md"), "PROJECT_A_EVIDENCE\n");
      const evB = join(repoB, ".homebase", "jobs", jobA.id);
      mkdirSync(evB, { recursive: true });
      writeFileSync(join(evB, "b.md"), "PROJECT_B_SECRET_EVIDENCE\n");

      const crossProject = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pidB,
        jobId: jobA.id,
        root: jobEvidenceRoot(jobA.id),
        path: "b.md",
      });
      const crossBody = parseToolJson(crossProject);
      expect(crossBody.ok).toBe(false);
      expect(String(crossBody.code || "")).toBe("job_project_mismatch");
      expect(crossProject.text).not.toContain("PROJECT_B_SECRET_EVIDENCE");
      expect(crossProject.text).not.toContain("PROJECT_A_EVIDENCE");

      const foreignRoot = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pidA,
        jobId: jobA.id,
        root: evB,
        path: "b.md",
      });
      const foreignBody = parseToolJson(foreignRoot);
      expect(foreignBody.ok).toBe(false);
      expect(String(foreignBody.code || "")).toBe("unknown_root");
      expect(foreignRoot.text).not.toContain("PROJECT_B_SECRET_EVIDENCE");

      const own = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pidA,
        jobId: jobA.id,
        root: jobEvidenceRoot(jobA.id),
        path: "a.md",
      });
      expect(parseToolJson(own).ok).toBe(true);
      expect(String(parseToolJson(own).text || "")).toContain("PROJECT_A_EVIDENCE");
    } finally {
      hA.releaseAll();
    }
  }, HEAVY_MS);

  test("the tool cannot create, modify, or delete anything in the job evidence folder", async () => {
    const repo = initGitRepo("feature/gap18-readonly");
    const pid = "gap18-readonly";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("gap18-readonly");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);
      _holdActiveCursorJobForTests(job.id);

      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      const note = join(evDir, "job-note.md");
      writeFileSync(note, "JOB_EVIDENCE_FILE\n");
      mkdirSync(join(repo, "docs", "factory"), { recursive: true });
      writeFileSync(join(repo, "docs", "factory", "qa.md"), "FACTORY_EVIDENCE_FILE\n");
      const before = snapshotTree(evDir);
      const beforeText = readFileSync(note, "utf8");
      const beforeMtime = statSync(note).mtimeMs;

      const tools = buildMcpTools();
      expect(tools.homebase_job_evidence_read).toBeDefined();
      expect(tools.homebase_job_evidence_write).toBeUndefined();
      expect(tools.homebase_job_evidence_delete).toBeUndefined();
      expect(tools.homebase_job_evidence_create).toBeUndefined();

      const read = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "job-note.md",
      });
      expect(parseToolJson(read).ok).toBe(true);

      const factoryRead = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: "docs/factory",
        path: "qa.md",
      });
      expect(parseToolJson(factoryRead).ok).toBe(true);
      expect(String(parseToolJson(factoryRead).text || "")).toContain("FACTORY_EVIDENCE_FILE");

      await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "job-note.md",
        text: "OVERWRITE_ATTEMPT",
        content: "OVERWRITE_ATTEMPT",
        write: true,
        delete: true,
      });
      await mcpCall(caller.token, "homebase_job_evidence_write", {
        projectId: pid,
        jobId: job.id,
        root: jobEvidenceRoot(job.id),
        path: "job-note.md",
        text: "OVERWRITE_ATTEMPT",
      });

      expect(readFileSync(note, "utf8")).toBe(beforeText);
      expect(statSync(note).mtimeMs).toBe(beforeMtime);
      expect(snapshotTree(evDir)).toBe(before);
      expect(existsSync(join(evDir, "created.md"))).toBe(false);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

async function loadCommitResolver() {
  const sys = await import("../../src/system");
  expect(typeof sys.resolveServedCommit).toBe("function");
  return sys.resolveServedCommit;
}

describe("1.29.84 item 5: served commit stamp (gap 17)", () => {
  test("no .git and a COMMIT file: commit equals the COMMIT SHA", async () => {
    const resolveServedCommit = await loadCommitResolver();
    const dir = makeTempDir("hb-12984-commit-file-");
    writeFileSync(join(dir, "VERSION"), "1.29.84\n");
    const sha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    writeFileSync(join(dir, "COMMIT"), `${sha}\n`);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(resolveServedCommit({ bundleRoot: dir, repoRoot: dir })).toBe(sha);
  });

  test("neither .git nor COMMIT: commit is null and does not throw", async () => {
    const resolveServedCommit = await loadCommitResolver();
    const dir = makeTempDir("hb-12984-commit-none-");
    writeFileSync(join(dir, "VERSION"), "1.29.84\n");
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(existsSync(join(dir, "COMMIT"))).toBe(false);
    expect(resolveServedCommit({ bundleRoot: dir, repoRoot: dir })).toBeNull();
  });

  test("dev checkout with .git and no COMMIT: commit equals git rev-parse HEAD", async () => {
    const resolveServedCommit = await loadCommitResolver();
    const repo = initGitRepo("feature/commit-dev");
    const head = git(repo, ["rev-parse", "HEAD"]).trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(repo, ".git"))).toBe(true);
    expect(existsSync(join(repo, "COMMIT"))).toBe(false);
    expect(resolveServedCommit({ bundleRoot: repo, repoRoot: repo })).toBe(head);
  });

  test("COMMIT is accepted only as an exact 40-hex SHA; a trailing newline is ok and anything else is ignored", async () => {
    const resolveServedCommit = await loadCommitResolver();
    const sha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const okDir = makeTempDir("hb-12984-commit-ok-");
    writeFileSync(join(okDir, "COMMIT"), sha);
    expect(resolveServedCommit({ bundleRoot: okDir, repoRoot: okDir })).toBe(sha);

    const nlDir = makeTempDir("hb-12984-commit-nl-");
    writeFileSync(join(nlDir, "COMMIT"), `${sha}\n`);
    expect(resolveServedCommit({ bundleRoot: nlDir, repoRoot: nlDir })).toBe(sha);

    for (const bad of [
      "bbbbbbb",
      `${sha} `,
      ` ${sha}`,
      `${sha}\nextra\n`,
      "not-a-sha",
      `${sha}0`,
      "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB!",
    ]) {
      const dir = makeTempDir("hb-12984-commit-bad-");
      writeFileSync(join(dir, "COMMIT"), bad);
      expect(resolveServedCommit({ bundleRoot: dir, repoRoot: dir })).toBeNull();
    }
  });

  test("deploy/build stamping writes COMMIT equal to the source checkout HEAD", async () => {
    const resolveServedCommit = await loadCommitResolver();
    const repo = initGitRepo("feature/commit-stamp");
    const head = git(repo, ["rev-parse", "HEAD"]).trim();
    const dest = makeTempDir("hb-12984-commit-stamp-");
    const build = readFileSync(join(import.meta.dir, "../../..", "build.sh"), "utf8");
    const startGit = build.indexOf("git_in_root() {");
    const endGit = build.indexOf("\n}\n", startGit);
    const startWrite = build.indexOf("write_commit_file() {");
    expect(startGit).toBeGreaterThanOrEqual(0);
    expect(startWrite).toBeGreaterThanOrEqual(0);
    const endWrite = build.indexOf("\n}\n", startWrite);
    const script = [
      `ROOT=${JSON.stringify(repo)}`,
      build.slice(startGit, endGit + 3),
      build.slice(startWrite, endWrite + 3),
      `write_commit_file ${JSON.stringify(dest)}`,
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(dest, "COMMIT"), "utf8")).toBe(`${head}\n`);
    expect(resolveServedCommit({ bundleRoot: dest, repoRoot: dest })).toBe(head);
  });
});



