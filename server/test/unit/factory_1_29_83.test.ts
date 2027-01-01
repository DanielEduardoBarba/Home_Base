/**
 * Home Base 1.29.83 — security and floor-gap acceptance tests.
 *
 * These cases MUST FAIL on base commit 0648565 (VERSION 1.29.82) and PASS
 * once the 1.29.83 fixes are implemented.
 *
 * 1. Job evidence refuses a symlink evidence root and any symlink path
 *    component / file (lstat), with a clear error code.
 * 2. Job ids are validated against the real 12-hex format before any path join.
 * 3. MCP token remaining life is visible (whoami/status, near-expiry hint, UI list).
 * 4. homebase_cursor_job_followup queues a steer instruction for a running job.
 * 5. Job status reports lastActivityAt / idleSeconds and warns before idle kill.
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
import { PROJECTS_PATH, RUNTIME_DIR, type Project } from "../../src/config";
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
import { listMcpTokens, mintMcpToken, saveMcpServer } from "../../src/mcp_server";
import { listNotifications } from "../../src/notifications";
import { app } from "../../src/app";
import {
  call,
  installOwner,
  mcpCall,
  ownerHeaders,
  ownerToken,
} from "../helpers/mcp_debug_fixture";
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

describe("1.29.83 item 1: job evidence refuses symlink roots and symlink entries", () => {
  test("symlinked evidence folder pointing at the project root cannot read project files", async () => {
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
      if (!listed.ok) {
        expect(listed.code).toBe("evidence_root_symlink");
        expect(listed.error.toLowerCase()).toMatch(/symlink/);
      }

      const read = readJobEvidence({
        projectId: pid,
        jobId: job.id,
        path: "secret-project.txt",
      });
      expect(read.ok).toBe(false);
      if (!read.ok) {
        expect(read.code).toBe("evidence_root_symlink");
      }
      expect(JSON.stringify(read)).not.toContain("PROJECT_ROOT_SECRET");

      const mcpListed = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
      });
      const mcpBody = parseToolJson(mcpListed);
      expect(mcpListed.isError || mcpBody.ok === false).toBe(true);
      expect(mcpListed.text).not.toContain("PROJECT_ROOT_SECRET");
      expect(String(mcpBody.code || "")).toBe("evidence_root_symlink");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("symlink files and symlink path components inside evidence are refused on list and read", async () => {
    const repo = initGitRepo("feature/ev-symlink-file");
    const pid = "ev-symlink-file";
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
      writeFileSync(join(evDir, "ok.md"), "inside evidence\n");
      writeFileSync(join(repo, "outside.txt"), "OUTSIDE_SECRET\n");
      symlinkSync(join(repo, "outside.txt"), join(evDir, "escape.txt"));
      mkdirSync(join(evDir, "real-sub"), { recursive: true });
      writeFileSync(join(evDir, "real-sub", "nested.md"), "nested ok\n");
      symlinkSync(join(evDir, "real-sub"), join(evDir, "linked-sub"));

      const listed = listJobEvidence({ projectId: pid, jobId: job.id });
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        const paths = listed.files.map((f) => f.path);
        expect(paths).toContain("ok.md");
        expect(paths).toContain("real-sub/nested.md");
        expect(paths).not.toContain("escape.txt");
        expect(paths.some((p) => p.startsWith("linked-sub/"))).toBe(false);
      }

      const escapeRead = readJobEvidence({ projectId: pid, jobId: job.id, path: "escape.txt" });
      expect(escapeRead.ok).toBe(false);
      if (!escapeRead.ok) expect(escapeRead.code).toBe("symlink_refused");
      expect(JSON.stringify(escapeRead)).not.toContain("OUTSIDE_SECRET");

      const nestedViaLink = readJobEvidence({
        projectId: pid,
        jobId: job.id,
        path: "linked-sub/nested.md",
      });
      expect(nestedViaLink.ok).toBe(false);
      if (!nestedViaLink.ok) expect(nestedViaLink.code).toBe("symlink_refused");

      const okRead = readJobEvidence({ projectId: pid, jobId: job.id, path: "ok.md" });
      expect(okRead.ok).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 2: job ids are strictly validated before path join", () => {
  test("tampered job ids (.., ., slash, backslash, NUL, wrong format) are rejected with invalid_job_id", async () => {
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

      const badIds = ["..", ".", "../", "foo/bar", "foo\\bar", "abc\0def", "not-a-job-id", "ABCDEF123456", jobA.id + "ff"];
      for (const bad of badIds) {
        const listed = listJobEvidence({ projectId: pid, jobId: bad });
        expect(listed.ok, `list should refuse jobId ${JSON.stringify(bad)}`).toBe(false);
        if (!listed.ok) expect(listed.code).toBe("invalid_job_id");
        expect(JSON.stringify(listed)).not.toContain("JOB_A_EVIDENCE");

        const read = readJobEvidence({ projectId: pid, jobId: bad, path: "a-only.md" });
        expect(read.ok).toBe(false);
        if (!read.ok) expect(read.code).toBe("invalid_job_id");

        const mcpRes = await mcpCall(caller.token, "homebase_job_evidence_read", {
          projectId: pid,
          jobId: bad,
        });
        const body = parseToolJson(mcpRes);
        expect(mcpRes.isError || body.ok === false).toBe(true);
        expect(String(body.code || "")).toBe("invalid_job_id");
        expect(mcpRes.text).not.toContain("JOB_A_EVIDENCE");
      }

      const good = listJobEvidence({ projectId: pid, jobId: jobA.id });
      expect(good.ok).toBe(true);
      if (good.ok) expect(good.files.some((f) => f.path === "a-only.md")).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 3: MCP token remaining-life visibility", () => {
  test("homebase_token_status reports expiresAt and secondsRemaining without token values", async () => {
    const caller = mint("token-status");
    const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, status: true, projects: true });
    expect(tools.homebase_token_status).toBeDefined();

    const res = await mcpCall(caller.token, "homebase_token_status", {});
    expect(res.isError, res.text).toBe(false);
    const body = parseToolJson(res);
    expect(body.ok).toBe(true);
    expect(body.id).toBe(caller.id);
    expect(typeof body.expiresAt).toBe("number");
    expect(typeof body.secondsRemaining).toBe("number");
    expect(Number(body.secondsRemaining)).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain(caller.token);
    expect(String(body.token || "")).toBe("");
    expect(body.nearExpiry).toBe(true);
    expect(String(body.expiryHint || "")).toMatch(/expir/i);
  });

  test("listMcpTokens and GET /api/mcp-server expose remaining life and never token secrets", async () => {
    const minted = mintMcpToken("ui-life");
    const listed = listMcpTokens().find((t) => t.id === minted.id);
    expect(listed).toBeTruthy();
    expect(typeof listed?.accessExpiresAt).toBe("number");
    expect(typeof listed?.secondsRemaining).toBe("number");
    expect(listed?.secondsRemaining || 0).toBeGreaterThan(0);
    expect(JSON.stringify(listed)).not.toContain(minted.accessToken);
    expect(JSON.stringify(listed)).not.toContain(minted.refreshToken);

    const session = await ownerToken();
    const res = await call("/api/mcp-server", "GET", ownerHeaders(session));
    expect(res.status).toBe(200);
    const payload = (await res.json()) as { tokens?: Array<Record<string, unknown>> };
    const row = (payload.tokens || []).find((t) => t.id === minted.id);
    expect(row).toBeTruthy();
    expect(typeof row?.secondsRemaining).toBe("number");
    expect(JSON.stringify(payload)).not.toContain(minted.accessToken);
  });

  test("near-expiry MCP responses include an expiry hint header", async () => {
    const minted = mintMcpToken("near-expiry");
    const tokensPath = join(RUNTIME_DIR, "mcp_tokens.json");
    const file = JSON.parse(readFileSync(tokensPath, "utf8")) as {
      tokens: { id: string; accessExpiresAt?: number }[];
    };
    const rec = file.tokens.find((x) => x.id === minted.id);
    expect(rec).toBeTruthy();
    rec!.accessExpiresAt = Math.floor(Date.now() / 1000) + 120;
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
        params: { name: "homebase_token_status", arguments: {} },
      }),
    });
    expect(res.status).toBe(200);
    const hint =
      res.headers.get("x-homebase-mcp-expiry-hint") ||
      res.headers.get("x-homebase-mcp-seconds-remaining");
    expect(hint).toBeTruthy();
    expect(res.headers.get("x-homebase-mcp-seconds-remaining")).toBeTruthy();
    const text = await res.text();
    expect(text).not.toContain(minted.accessToken);
  });
});

describe("1.29.83 item 4: steer a running cursor job with a follow-up", () => {
  test("homebase_cursor_job_followup queues an instruction on the same job id and records it", async () => {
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

      const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, projects: true });
      expect(tools.homebase_cursor_job_followup).toBeDefined();

      const res = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        projectId: pid,
        jobId: job.id,
        instruction: "Also add remaining-life to the token list",
      });
      expect(res.isError, res.text).toBe(false);
      const body = parseToolJson(res);
      expect(body.ok).toBe(true);
      const returned = (body.job || body) as Record<string, unknown>;
      expect(returned.id || body.jobId).toBe(job.id);

      const live = getCursorJob(job.id);
      expect(live).toBeTruthy();
      expect(live!.id).toBe(job.id);
      expect(live!.status === "running" || live!.status === "queued").toBe(true);
      const followups = (live as { followups?: Array<{ instruction?: string }> }).followups || [];
      expect(followups.some((f) => String(f.instruction || "").includes("remaining-life"))).toBe(true);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !h.prompts.some((p) => p.includes("remaining-life"))) {
        await Bun.sleep(20);
      }
      expect(h.prompts.some((p) => p.includes("remaining-life"))).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("follow-up is refused for finished jobs and for a mismatched project", async () => {
    const repo = initGitRepo("feature/job-followup-refuse");
    const pid = "job-followup-refuse";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Finish quickly",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      const caller = mint("job-followup-refuse");
      const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, projects: true });
      expect(tools.homebase_cursor_job_followup).toBeDefined();

      const wrong = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        jobId: job.id,
        projectId: "some-other-project",
        instruction: "should not apply",
      });
      const wrongBody = parseToolJson(wrong);
      expect(wrong.isError || wrongBody.ok === false).toBe(true);

      h.release(job.chatId);
      await Bun.sleep(50);
      const finished = getCursorJob(job.id);
      expect(finished?.status === "running" || finished?.status === "queued").toBe(false);

      const after = await mcpCall(caller.token, "homebase_cursor_job_followup", {
        jobId: job.id,
        projectId: pid,
        instruction: "too late",
      });
      const afterBody = parseToolJson(after);
      expect(after.isError || afterBody.ok === false).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

describe("1.29.83 item 5: job progress heartbeat and idle warning", () => {
  test("job status reports lastActivityAt and idleSeconds, and warns when idle past the threshold", async () => {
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
      const setIdle = (jobsMod as { _setCursorJobLastActivityForTests?: (id: string, at: number) => void })
        ._setCursorJobLastActivityForTests;
      expect(typeof setIdle).toBe("function");
      setIdle!(job.id, Date.now() - 5_000);

      const status = await mcpCall(caller.token, "homebase_cursor_job_status", { jobId: job.id });
      expect(status.isError, status.text).toBe(false);
      const body = parseToolJson(status);
      const row = (body.job || body) as Record<string, unknown>;
      expect(typeof row.lastActivityAt).toBe("number");
      expect(typeof row.idleSeconds).toBe("number");
      expect(Number(row.idleSeconds)).toBeGreaterThanOrEqual(4);
      expect(row.idleWarning === true || row.progressState === "idle_warning").toBe(true);

      const notes = listNotifications({ limit: 50 });
      const hit = notes.items.some((n) =>
        `${n.title || ""} ${n.body || ""}`.toLowerCase().includes("idle"),
      );
      expect(hit).toBe(true);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});
