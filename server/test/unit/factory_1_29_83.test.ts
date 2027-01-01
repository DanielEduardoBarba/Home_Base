/**
 * Home Base 1.29.83 — QA acceptance tests.
 *
 * Every test MUST FAIL on base commit 0648565 (VERSION 1.29.82) and PASS
 * on the 1.29.83 head. No skips and no conditional expects.
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { BUNDLE_ROOT, PROJECTS_PATH, RUNTIME_DIR, type Project } from "../../src/config";
import {
  _holdActiveCursorJobForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  getCursorJob,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { listJobEvidence, readJobEvidence } from "../../src/job_evidence";
import { MCP_FEATURE_DEFAULTS, buildMcpTools } from "../../src/homebase_tools";
import { mintMcpToken, saveMcpServer } from "../../src/mcp_server";
import { listNotifications } from "../../src/notifications";
import { readGitCommit } from "../../src/system";
import { app } from "../../src/app";
import { installOwner, mcpCall } from "../helpers/mcp_debug_fixture";
import { mint } from "../helpers/mcp_floor_fixture";

const HEAVY_MS = 15_000;
const tempDirs: string[] = [];
let restoreOwner: () => void;
let savedProjectsJson: string | null = null;
const prevGitEnv = process.env.HOMEBASE_OPERATOR_GIT_ENV;
const prevIdleWarn = process.env.HOMEBASE_JOB_IDLE_WARN_MS;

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
  const dir = makeTempDir("hb-12983-git-");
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
  const prompts: string[] = [];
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
      prompts.push(String(opts.prompt || ""));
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
    prompts,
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
});

describe("1.29.83 item 1: evidence symlink root and outside file symlink", () => {
  test("symlink evidence dir to project root refuses list/read of a project file outside evidence roots", async () => {
    const repo = initGitRepo("feature/ev-symlink-root");
    const pid = "ev-symlink-root";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("ev-symlink-root");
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

      writeFileSync(join(repo, "secret-project.txt"), "PROJECT_ROOT_SECRET\n");
      const jobsParent = join(repo, ".homebase", "jobs");
      mkdirSync(jobsParent, { recursive: true });
      symlinkSync(repo, join(jobsParent, job.id));

      const listed = listJobEvidence({ projectId: pid, jobId: job.id });
      expect(listed.ok).toBe(false);
      expect(evidenceCode(listed)).toBe("evidence_root_symlink");
      expect(JSON.stringify(listed)).not.toContain("PROJECT_ROOT_SECRET");

      const read = readJobEvidence({
        projectId: pid,
        jobId: job.id,
        path: "secret-project.txt",
      });
      expect(read.ok).toBe(false);
      expect(evidenceCode(read)).toBe("evidence_root_symlink");
      expect(JSON.stringify(read)).not.toContain("PROJECT_ROOT_SECRET");

      const mcpListed = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
      });
      const mcpBody = parseToolJson(mcpListed);
      expect(mcpBody.ok).toBe(false);
      expect(String(mcpBody.code || "")).toBe("evidence_root_symlink");
      expect(mcpListed.text).not.toContain("PROJECT_ROOT_SECRET");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("a file symlink inside the project pointing outside is still refused", async () => {
    const repo = initGitRepo("feature/ev-symlink-file");
    const pid = "ev-symlink-file";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const outsideDir = makeTempDir("hb-12983-outside-");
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
      writeFileSync(join(evDir, "ok.md"), "inside evidence\n");
      writeFileSync(join(outsideDir, "outside.txt"), "OUTSIDE_SECRET\n");
      symlinkSync(join(outsideDir, "outside.txt"), join(repo, "project-escape.txt"));
      symlinkSync(join(outsideDir, "outside.txt"), join(evDir, "escape.txt"));

      const listed = listJobEvidence({ projectId: pid, jobId: job.id });
      expect(listed.ok).toBe(true);
      expect(listed.ok && "files" in listed ? listed.files.map((f) => f.path) : []).toContain("ok.md");
      expect(listed.ok && "files" in listed ? listed.files.map((f) => f.path) : ["escape.txt"]).not.toContain("escape.txt");

      const escapeRead = readJobEvidence({ projectId: pid, jobId: job.id, path: "escape.txt" });
      expect(escapeRead.ok).toBe(false);
      expect(evidenceCode(escapeRead)).toBe("symlink_refused");
      expect(JSON.stringify(escapeRead)).not.toContain("OUTSIDE_SECRET");

      const projectLinkRead = readJobEvidence({
        projectId: pid,
        jobId: job.id,
        path: "../../../project-escape.txt",
      });
      expect(projectLinkRead.ok).toBe(false);
      expect(JSON.stringify(projectLinkRead)).not.toContain("OUTSIDE_SECRET");

      const okRead = readJobEvidence({ projectId: pid, jobId: job.id, path: "ok.md" });
      expect(okRead.ok).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 2: tampered job ids are refused before listing evidence", () => {
  test("stored job id .., ../x, slash, or empty is refused and no other job evidence is listed; 12-hex still works", async () => {
    const repo = initGitRepo("feature/ev-jobid");
    const pid = "ev-jobid";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("ev-jobid");
    try {
      const jobA = await startCursorJob({
        projectId: pid,
        prompt: "job A",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(jobA.chatId);
      const dirA = join(repo, ".homebase", "jobs", jobA.id);
      mkdirSync(dirA, { recursive: true });
      writeFileSync(join(dirA, "a-only.md"), "JOB_A_EVIDENCE\n");

      const badIds = ["..", "../x", "foo/bar", ""];
      for (const bad of badIds) {
        const listed = listJobEvidence({ projectId: pid, jobId: bad });
        expect(listed.ok).toBe(false);
        expect(evidenceCode(listed)).toBe("invalid_job_id");
        expect(JSON.stringify(listed)).not.toContain("JOB_A_EVIDENCE");

        const read = readJobEvidence({ projectId: pid, jobId: bad, path: "a-only.md" });
        expect(read.ok).toBe(false);
        expect(evidenceCode(read)).toBe("invalid_job_id");
        expect(JSON.stringify(read)).not.toContain("JOB_A_EVIDENCE");

        const mcpRes = await mcpCall(caller.token, "homebase_job_evidence_read", {
          projectId: pid,
          jobId: bad,
        });
        const body = parseToolJson(mcpRes);
        expect(body.ok).toBe(false);
        expect(String(body.code || "")).toBe("invalid_job_id");
        expect(mcpRes.text).not.toContain("JOB_A_EVIDENCE");
      }

      const good = listJobEvidence({ projectId: pid, jobId: jobA.id });
      expect(good.ok).toBe(true);
      expect(good.ok && "files" in good ? good.files.some((f) => f.path === "a-only.md") : false).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 3: token remaining life on system status", () => {
  test("homebase_system_status and homebase_token_status report accessExpiresAt and a warning 5 minutes from expiry", async () => {
    const minted = mintMcpToken("status-life");
    const tokensPath = join(RUNTIME_DIR, "mcp_tokens.json");
    const file = JSON.parse(readFileSync(tokensPath, "utf8")) as {
      tokens: { id: string; accessExpiresAt?: number }[];
    };
    const rec = file.tokens.find((x) => x.id === minted.id);
    expect(rec).toBeTruthy();
    const expiresAt = Math.floor(Date.now() / 1000) + 5 * 60;
    rec!.accessExpiresAt = expiresAt;
    writeFileSync(tokensPath, JSON.stringify(file, null, 2));

    const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, status: true, projects: true });
    expect(tools.homebase_system_status).toBeDefined();
    expect(tools.homebase_token_status).toBeDefined();

    const statusRes = await mcpCall(minted.accessToken, "homebase_system_status", {});
    expect(statusRes.isError).toBe(false);
    const statusBody = parseToolJson(statusRes);
    expect(statusBody.accessExpiresAt).toBe(expiresAt);
    expect(String(statusBody.warning || "")).toMatch(/expir/i);
    expect(JSON.stringify(statusBody)).not.toContain(minted.accessToken);

    const tokenRes = await mcpCall(minted.accessToken, "homebase_token_status", {});
    expect(tokenRes.isError).toBe(false);
    const tokenBody = parseToolJson(tokenRes);
    expect(tokenBody.ok).toBe(true);
    expect(tokenBody.accessExpiresAt).toBe(expiresAt);
    expect(String(tokenBody.expiryHint || tokenBody.warning || "")).toMatch(/expir/i);
    expect(JSON.stringify(tokenBody)).not.toContain(minted.accessToken);
  });

  test("an already-expired token still gets 401 mcp_token_expired", async () => {
    const minted = mintMcpToken("status-expired");
    const tokensPath = join(RUNTIME_DIR, "mcp_tokens.json");
    const file = JSON.parse(readFileSync(tokensPath, "utf8")) as {
      tokens: { id: string; accessExpiresAt?: number }[];
    };
    const rec = file.tokens.find((x) => x.id === minted.id);
    expect(rec).toBeTruthy();
    rec!.accessExpiresAt = Math.floor(Date.now() / 1000) - 30;
    writeFileSync(tokensPath, JSON.stringify(file, null, 2));

    const res = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${minted.accessToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "homebase_system_status", arguments: {} },
      }),
    });
    expect(res.status).toBe(401);
    const payload = (await res.json()) as { detail?: { code?: string } };
    expect(payload.detail?.code).toBe("mcp_token_expired");

    // Combined with the near-expiry system_status contract so this case fails on 0648565.
    const live = mintMcpToken("status-expired-live");
    const liveFile = JSON.parse(readFileSync(tokensPath, "utf8")) as {
      tokens: { id: string; accessExpiresAt?: number }[];
    };
    const liveRec = liveFile.tokens.find((x) => x.id === live.id);
    expect(liveRec).toBeTruthy();
    liveRec!.accessExpiresAt = Math.floor(Date.now() / 1000) + 5 * 60;
    writeFileSync(tokensPath, JSON.stringify(liveFile, null, 2));
    const statusRes = await mcpCall(live.accessToken, "homebase_system_status", {});
    const statusBody = parseToolJson(statusRes);
    expect(statusBody.accessExpiresAt).toBe(liveRec!.accessExpiresAt);
    expect(String(statusBody.warning || "").length).toBeGreaterThan(0);
  });
});

describe("1.29.83 item 4: follow-up keeps job lineage", () => {
  test("homebase_cursor_job_followup keeps the same jobId, rootId, and parentId", async () => {
    const repo = initGitRepo("feature/job-followup");
    const pid = "job-followup";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("job-followup");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Initial scope",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      _holdActiveCursorJobForTests(job.id);
      expect(job.rootId).toBe(job.id);
      expect(job.parentId).toBe(job.id);

      const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, projects: true });
      expect(tools.homebase_cursor_job_followup).toBeDefined();

      const res = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        projectId: pid,
        jobId: job.id,
        instruction: "Also add remaining-life to the token list",
      });
      expect(res.isError).toBe(false);
      const body = parseToolJson(res);
      expect(body.ok).toBe(true);
      const returned = body.job as Record<string, unknown>;
      expect(returned.id).toBe(job.id);
      expect(returned.rootId).toBe(job.id);
      expect(returned.parentId).toBe(job.id);

      const live = getCursorJob(job.id);
      expect(live?.id).toBe(job.id);
      expect(live?.rootId).toBe(job.id);
      expect(live?.parentId).toBe(job.id);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("follow-up is refused on a finished job, an unknown job id, and another project's job", async () => {
    const repo = initGitRepo("feature/job-followup-refuse");
    const pid = "job-followup-refuse";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("job-followup-refuse");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Finish quickly",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, projects: true });
      expect(tools.homebase_cursor_job_followup).toBeDefined();

      const other = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        jobId: job.id,
        projectId: "some-other-project",
        instruction: "should not apply",
      });
      const otherBody = parseToolJson(other);
      expect(otherBody.ok).toBe(false);

      const unknown = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        jobId: "aaaaaaaaaaaa",
        projectId: pid,
        instruction: "unknown job",
      });
      const unknownBody = parseToolJson(unknown);
      expect(unknownBody.ok).toBe(false);

      h.release(job.chatId);
      await Bun.sleep(80);
      const finished = getCursorJob(job.id);
      expect(finished?.status === "running" || finished?.status === "queued").toBe(false);

      const after = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        jobId: job.id,
        projectId: pid,
        instruction: "too late",
      });
      const afterBody = parseToolJson(after);
      expect(afterBody.ok).toBe(false);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 5: idleMs increases, warns, and resets on activity", () => {
  test("running job reports lastActivityAt and idleMs that increase, warns before idle kill, and resets on new activity", async () => {
    process.env.HOMEBASE_JOB_IDLE_WARN_MS = "1000";
    const repo = initGitRepo("feature/job-idle");
    const pid = "job-idle";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("job-idle");
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Long quiet job",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      _holdActiveCursorJobForTests(job.id);
      const jobsMod = await import("../../src/cursor_jobs");
      expect(typeof jobsMod._setCursorJobLastActivityForTests).toBe("function");
      expect(typeof jobsMod.touchCursorJobActivity).toBe("function");
      jobsMod._setCursorJobLastActivityForTests(job.id, Date.now() - 2_000);

      const first = await mcpCall(caller.token, "homebase_cursor_job_status", { jobId: job.id });
      expect(first.isError).toBe(false);
      const firstJob = parseToolJson(first).job as Record<string, unknown>;
      expect(typeof firstJob.lastActivityAt).toBe("number");
      expect(typeof firstJob.idleMs).toBe("number");
      expect(Number(firstJob.idleMs)).toBeGreaterThanOrEqual(2000);
      expect(firstJob.idleWarning).toBe(true);

      await Bun.sleep(1100);
      const second = await mcpCall(caller.token, "homebase_cursor_job_status", { jobId: job.id });
      const secondJob = parseToolJson(second).job as Record<string, unknown>;
      expect(Number(secondJob.idleMs)).toBeGreaterThan(Number(firstJob.idleMs));
      expect(Number(secondJob.lastActivityAt)).toBe(Number(firstJob.lastActivityAt));

      const notes = listNotifications({ limit: 50 });
      expect(notes.items.some((n) => `${n.title || ""} ${n.body || ""}`.toLowerCase().includes("idle"))).toBe(true);

      jobsMod.touchCursorJobActivity(job.id);
      const reset = await mcpCall(caller.token, "homebase_cursor_job_status", { jobId: job.id });
      const resetJob = parseToolJson(reset).job as Record<string, unknown>;
      expect(Number(resetJob.idleMs)).toBeLessThan(1000);
      expect(Number(resetJob.lastActivityAt)).toBeGreaterThan(Number(firstJob.lastActivityAt));
      expect(resetJob.idleWarning).toBe(false);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 6: system status commit matches git HEAD", () => {
  test("homebase_system_status commit is present and equals git rev-parse HEAD of a real temp git repo and the served checkout", async () => {
    const repo = initGitRepo("feature/status-commit");
    const head = git(repo, ["rev-parse", "HEAD"]).trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(readGitCommit(repo)).toBe(head);
    expect(readGitCommit(makeTempDir("hb-12983-nogit-"))).toBeNull();

    const served = git(BUNDLE_ROOT, ["rev-parse", "HEAD"]).trim();
    const caller = mint("status-commit");
    const res = await mcpCall(caller.token, "homebase_system_status", {});
    expect(res.isError).toBe(false);
    const body = parseToolJson(res);
    expect(typeof body.version).toBe("string");
    expect(body.commit).toBe(served);
    expect(String(body.commit)).toMatch(/^[0-9a-f]{40}$/);
  });
});
