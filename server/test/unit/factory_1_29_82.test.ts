/**
 * Home Base 1.29.82 — Factory-floor gap acceptance tests (QA).
 *
 * All tests in this file MUST FAIL on base commit cbffaf7 (VERSION 1.29.81)
 * for missing behavior, and PASS once the 1.29.82 fixes are implemented.
 *
 * ============================================================================
 * CONTRACT (for Developer implementation)
 * ============================================================================
 *
 * 1. Owner spec approval (in-app owner-approval request, no debug MCP):
 *    - MCP tool: `homebase_factory_spec_approval_request` (feature: "factory";
 *      available when MCP debug access is OFF).
 *      Args: `{ floorId: string, note?: string }`
 *      Returns: `{ ok: true, approvalId: string, floorId: string, stage: string, kind: "factory_spec_approve" }`
 *    - Registers a non-blocking owner-approval card (`kind: "factory_spec_approve"`,
 *      never auto-approved even if approval policy is "auto") visible in
 *      `GET /api/cursor/approvals` (`pending[]`) with `id === approvalId`,
 *      `kind === "factory_spec_approve"`, and detail referencing `floorId`.
 *    - Approving the card as the owner in the Home Base app via
 *      `resolveApproval(approvalId, true)` (the app WebSocket approve handler)
 *      approves the spec Dan gate (`hasDanSignoff(floorId, "spec") === true`),
 *      removes the card from `GET /api/cursor/approvals`, and appends a
 *      `signoff` entry to the floor ledger (`actor.type === "human"`,
 *      `data.role === "spec"`, `data.danGate === true`, `data.via !== "mcp-debug"`).
 *    - Declining via `resolveApproval(approvalId, false)` removes the card,
 *      keeps `hasDanSignoff(floorId, "spec") === false`, and writes no signoff.
 *
 * 2. Scoped, read-only job evidence MCP tool + raised job summary cap:
 *    - MCP tool: `homebase_job_evidence_read` (feature: "projects"; read-only).
 *      Args: `{ projectId: string, jobId: string, path?: string, offset?: number, limit?: number, maxBytes?: number, encoding?: "utf8" | "base64" }`
 *      Reads ONLY files inside the project's evidence roots (`evidencePath`,
 *      `.homebase/jobs/<jobId>/`, `docs/factory/`) for a job belonging to `projectId`.
 *      Returns `{ ok: true, projectId, jobId, path, text, bytes, truncated, encoding, redacted: true }`.
 *      Refuses path traversal (`../`, absolute paths), symlinks escaping the root,
 *      files outside the evidence roots, and binary files unless `encoding: "base64"`.
 *      Redacts secrets in output and never modifies or creates files.
 *    - `capSummary(raw: string): string` in `server/src/cursor_jobs.ts` preserves
 *      summaries of at least 3,000 characters intact (cap raised from 1,200 to 8,000).
 *
 * 3. Jobs survive a Home Base restart (auto-resume OR single MCP resume call):
 *    - After simulated restart (`_forgetInMemoryJobsForTests()` +
 *      `await recoverInterruptedCallbacks()`), a previously running job is EITHER:
 *      (a) auto-resumed (`status === "running" | "queued"`, preserving `id` or
 *          `rootJobId === original.id`), OR
 *      (b) resumable with one MCP call `homebase_cursor_job_resume({ jobId })`
 *          (feature: "projects") returning `{ ok: true, job }` where `job.status`
 *          is not `"interrupted"` and lineage links to the original job
 *          (`job.id === original.id || job.rootId === original.id || job.parentId === original.id ||
 *            job.rootJobId === original.id || job.parentJobId === original.id || job.resumedFromJobId === original.id`),
 *          and refuses a duplicate resume while already running.
 *
 * 4. Same-SHA git push allowed while a job is running on the project:
 *    - `runGitAction(project, { action: "push", branch }, { surface: "mcp" | "gui" })`:
 *      When a non-`allowGitWrites` job is running on `projectId`, pushing a
 *      non-protected branch whose tip SHA equals the job's starting/current HEAD
 *      SHA is ALLOWED.
 *    - Pushing a branch pointing to a DIFFERENT SHA while the job is running
 *      is STILL REFUSED.
 *
 * 5. `homebase_github_create_repo` pushes only requested branches:
 *    - `createGithubRepoFromWorkspace` and MCP tool `homebase_github_create_repo`
 *      accept optional `branches?: string[]`.
 *    - When `branches` is provided (e.g. `["feature/init"]`), ONLY those
 *      branches are pushed to `origin`; `development` and `development_grok`
 *      are NOT created or pushed unasked, and no `gh repo edit --default-branch`
 *      is invoked unasked.
 *
 * 6. `homebase_cursor_job_status` honors `waitMs`, and `homebase_git_log` honors `branch`:
 *    - `homebase_cursor_job_status` accepts `waitMs?: number`: blocks until the
 *      job leaves `running`/`queued` or `waitMs` elapses, returning the latest job.
 *    - `homebase_git_log` (and `runGitAction` `{ action: "log", limit?, branch? }`)
 *      accepts `branch?: string` and returns commits from that branch rather than
 *      HEAD; rejects flag-like branch names (starting with `-`).
 *
 * 7. Verifier registration writes a ledger entry:
 *    - `registerFloorVerifier({ floorId, tokenId, botId, actor })` appends a
 *      ledger entry to `readEntries(floorId)` (preserving `verifyChain(floorId).ok`)
 *      whose `data` records `tokenId`, `botId`, and `role`.
 *
 * 8. 1.29.81 low findings:
 *    - Heavy tests in `test/unit/mcp_debug_access_settings.test.ts` have explicit
 *      per-test timeouts (> 5000 ms).
 *    - Real in-app notification history: real security/settings events triggered
 *      through Home Base routes (e.g. `POST /api/settings/mcp-debug-access`)
 *      are recorded in in-app history returned by `GET /api/notifications`
 *      even when host desktop notifications are OFF (not via manual `pushNotification`).
 * ============================================================================
 */
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { listPending, resolveApproval, setPolicy } from "../../src/approvals";
import { PROJECTS_PATH, RUNTIME_DIR, SECURITY_DIR, type Project } from "../../src/config";
import {
  _forgetInMemoryJobsForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  capSummary,
  getCursorJob,
  recoverInterruptedCallbacks,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { _resetDesktopNotifyForTests } from "../../src/desktop_notify";
import { DESKTOP_NOTIFICATIONS_FILE, setDesktopNotifications } from "../../src/desktop_notify_settings";
import { addFactoryBot } from "../../src/factory/bots";
import { getFloor } from "../../src/factory/floors";
import { readEntries, verifyChain } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, hasDanSignoff } from "../../src/factory/lifecycle";
import { registerFloorVerifier } from "../../src/factory/operator";
import { runGitAction } from "../../src/git";
import { _setGithubRunnerForTests } from "../../src/github";
import { MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { saveMcpServer } from "../../src/mcp_server";
import { runOperatorCmd } from "../../src/operator_git_env";
import {
  OWNER,
  ROUTE as DEBUG_ROUTE,
  call,
  clearToggle,
  installOwner,
  mcpCall,
  ownerHeaders,
  ownerToken,
} from "../helpers/mcp_debug_fixture";
import {
  cleanupFloors,
  dan,
  humanFloor,
  mint,
  project as makeFloorProject,
  resetFloors,
} from "../helpers/mcp_floor_fixture";

const HEAVY_MS = 15_000;
const tempDirs: string[] = [];
let restoreOwner: () => void;
let savedProjectsJson: string | null = null;
const prevGitEnv = process.env.HOMEBASE_OPERATOR_GIT_ENV;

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
  const dir = makeTempDir("hb-12982-git-");
  git(dir, ["init", "-b", branch]);
  git(dir, ["config", "user.email", "qa@example.invalid"]);
  git(dir, ["config", "user.name", "QA"]);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function makeProject(id: string, dir: string): Project {
  return { id, name: id, path: dir, ports: [], actions: [], stateDir: dir };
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
  next.push({ id, name: id, path: dir, ports: [], actions: [] });
  writeFileSync(PROJECTS_PATH, JSON.stringify({ projects: next }, null, 2) + "\n");
}

function specFloor() {
  const f = humanFloor({ qaAttested: false });
  approveDanGate({ floorId: f.floorId, gate: "brief", actor: dan });
  advanceFactoryFloor({ floorId: f.floorId, actor: dan });
  expect(getFloor(f.floorId)!.stage).toBe("spec1");
  return f;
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

beforeAll(() => {
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  if (existsSync(PROJECTS_PATH)) {
    savedProjectsJson = readFileSync(PROJECTS_PATH, "utf8");
  }
  restoreOwner = installOwner();
  saveMcpServer({
    enabled: true,
    allowMcpGitWrite: true,
    allowMcpGithubRepos: true,
    features: {
      ...MCP_FEATURE_DEFAULTS,
      factory: true,
      projects: true,
      notifications: true,
    },
  });
});

afterAll(() => {
  _setGithubRunnerForTests(null);
  _setCursorJobDepsForTests(null);
  _resetCursorJobsForTests();
  cleanupFloors();
  clearToggle();
  restoreOwner();
  if (savedProjectsJson !== null) {
    writeFileSync(PROJECTS_PATH, savedProjectsJson);
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
  if (prevGitEnv === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
  else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevGitEnv;
});

beforeEach(() => {
  clearToggle();
  resetFloors();
  setPolicy("ask");
  _setGithubRunnerForTests(null);
  _setCursorJobDepsForTests(null);
  _resetCursorJobsForTests();
  _resetDesktopNotifyForTests();
  rmSync(join(SECURITY_DIR, DESKTOP_NOTIFICATIONS_FILE), { force: true });
  rmSync(join(RUNTIME_DIR, "app_pin.json"), { force: true });
});

afterEach(() => {
  _setGithubRunnerForTests(null);
  _setCursorJobDepsForTests(null);
  _resetCursorJobsForTests();
  cleanupFloors();
  clearToggle();
});

// ============================================================================
// 1. Owner spec approval via Home Base app owner-approval request (no debug MCP)
// ============================================================================
describe("1.29.82 item 1: owner spec approval via in-app approval request", () => {
  test("requests owner approval without debug MCP, shows in /api/cursor/approvals, and approving writes a human ledger signoff", async () => {
    const f = specFloor();
    const caller = mint("spec-req-op");
    // Even if policy is "auto", spec approval must NEVER auto-approve.
    setPolicy("auto");

    const reqRes = await mcpCall(caller.token, "homebase_factory_spec_approval_request", {
      floorId: f.floorId,
      note: "Ready for Dan spec1 sign-off",
    });
    expect(reqRes.isError, `expected homebase_factory_spec_approval_request to succeed without debug MCP, got: ${reqRes.text}`).toBe(false);
    const body = parseToolJson(reqRes);
    expect(body.ok).toBe(true);
    const approvalId = String(body.approvalId || "");
    expect(approvalId.length).toBeGreaterThan(0);
    expect(hasDanSignoff(f.floorId, "spec")).toBe(false);

    // Card must appear in the Home Base app's pending approvals list.
    const listed = await call("/api/cursor/approvals", "GET", ownerHeaders(await ownerToken()));
    expect(listed.status).toBe(200);
    const pending = ((await listed.json()) as { pending?: Array<{ id: string; kind: string; detail?: string }> }).pending || [];
    const card = pending.find((p) => p.id === approvalId);
    expect(card).toBeDefined();
    expect(card!.kind).toBe("factory_spec_approve");
    expect(String(card!.detail || "")).toContain(f.floorId);

    // Owner approves the card in the Home Base app.
    const resolved = resolveApproval(approvalId, true, f.sha);
    expect(resolved.ok).toBe(true);
    expect(listPending().some((p) => p.id === approvalId)).toBe(false);
    expect(hasDanSignoff(f.floorId, "spec")).toBe(true);

    // Approval must be recorded in the floor ledger as a human signoff (not mcp-debug).
    const entries = readEntries(f.floorId);
    const signoff = entries.find(
      (e) =>
        e.kind === "signoff" &&
        (e.data as Record<string, unknown> | undefined)?.role === "spec" &&
        (e.data as Record<string, unknown> | undefined)?.danGate === true,
    );
    expect(signoff).toBeDefined();
    expect(signoff!.actor.type).toBe("human");
    expect((signoff!.data as Record<string, unknown> | undefined)?.via).not.toBe("mcp-debug");
    expect(verifyChain(f.floorId).ok).toBe(true);
  }, HEAVY_MS);

  test("declining an owner spec approval request keeps the spec gate unapproved with no signoff ledger entry", async () => {
    const f = specFloor();
    const caller = mint("spec-req-decline");
    const beforeCount = readEntries(f.floorId).length;

    const reqRes = await mcpCall(caller.token, "homebase_factory_spec_approval_request", {
      floorId: f.floorId,
    });
    expect(reqRes.isError, `missing homebase_factory_spec_approval_request: ${reqRes.text}`).toBe(false);
    const approvalId = String(parseToolJson(reqRes).approvalId || "");
    expect(approvalId.length).toBeGreaterThan(0);

    const resolved = resolveApproval(approvalId, false, f.sha);
    expect(resolved.ok).toBe(true);
    expect(hasDanSignoff(f.floorId, "spec")).toBe(false);
    const signoffs = readEntries(f.floorId).filter(
      (e) => e.kind === "signoff" && (e.data as Record<string, unknown> | undefined)?.role === "spec",
    );
    expect(signoffs).toHaveLength(0);
    expect(readEntries(f.floorId).length).toBe(beforeCount);
  }, HEAVY_MS);
});

// ============================================================================
// 2. Scoped, read-only job evidence MCP tool + raised job summary cap
// ============================================================================
describe("1.29.82 item 2: job evidence read MCP tool and raised summary cap", () => {
  test("homebase_job_evidence_read reads files under .homebase/jobs/<jobId>/ read-only, redacts secrets, refuses traversal/outside/binary", async () => {
    const repo = initGitRepo("feature/ev-read");
    const pid = "evread-demo";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("ev-reader");

    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Collect QA evidence",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      h.release(job.chatId);

      const evDir = join(repo, ".homebase", "jobs", job.id);
      mkdirSync(evDir, { recursive: true });
      const evFile = join(evDir, "qa-report.md");
      const binFile = join(evDir, "shot.bin");
      const outsideFile = join(repo, "secret-outside.txt");
      const escapeLink = join(evDir, "escape.txt");
      const fakeSecret = "ghp_1234567890abcdefghijklmnopqrstuv1234";
      writeFileSync(evFile, `# QA Evidence\nPASS 12/12\ntoken=${fakeSecret}\n`);
      writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
      writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n");
      symlinkSync(outsideFile, escapeLink);
      const mtimeBefore = statSync(evFile).mtimeMs;

      // Valid read inside .homebase/jobs/<jobId>/
      const okRes = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        path: "qa-report.md",
      });
      expect(okRes.isError, `expected homebase_job_evidence_read to exist and succeed, got: ${okRes.text}`).toBe(false);
      const okBody = parseToolJson(okRes);
      expect(okBody.ok).toBe(true);
      const readText = String(okBody.text ?? okBody.content ?? "");
      expect(readText).toContain("PASS 12/12");
      expect(readText).not.toContain(fakeSecret);
      expect(statSync(evFile).mtimeMs).toBe(mtimeBefore);

      // Binary file refused unless encoding=base64
      const binRefused = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        path: "shot.bin",
      });
      const binRefusedBody = parseToolJson(binRefused);
      expect(binRefused.isError || binRefusedBody.ok === false, "binary file without base64 must be refused").toBe(true);

      const binOk = await mcpCall(caller.token, "homebase_job_evidence_read", {
        projectId: pid,
        jobId: job.id,
        path: "shot.bin",
        encoding: "base64",
      });
      expect(binOk.isError).toBe(false);
      expect(parseToolJson(binOk).ok).toBe(true);

      // Path traversal, absolute path, and symlink escape must all be refused.
      for (const badPath of ["../../../secret-outside.txt", "../secret-outside.txt", outsideFile, "/etc/hosts", "escape.txt"]) {
        const badRes = await mcpCall(caller.token, "homebase_job_evidence_read", {
          projectId: pid,
          jobId: job.id,
          path: badPath,
        });
        const badBody = parseToolJson(badRes);
        expect(badRes.isError || badBody.ok === false, `expected refusal for path: ${badPath}`).toBe(true);
        expect(badRes.text).not.toContain("TOP_SECRET_OUTSIDE");
      }
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("job summary cap is raised above 1,200 chars and preserves a 3,000-character summary intact", () => {
    const line = "A".repeat(600);
    const longSummary = [line, line, line, line, line].join("\n");
    expect(longSummary.length).toBe(3004);
    const capped = capSummary(longSummary);
    expect(capped.length).toBeGreaterThanOrEqual(3000);
    expect(capped).toBe(longSummary);
  });
});

// ============================================================================
// 3. Jobs survive a Home Base restart (auto-resume or single MCP resume call)
// ============================================================================
describe("1.29.82 item 3: jobs survive Home Base restart with lineage preserved", () => {
  test("running job is auto-resumed or resumable via one homebase_cursor_job_resume call keeping lineage", async () => {
    const repo = initGitRepo("feature/restart-test");
    const pid = "restart-demo";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("job-resumer");

    try {
      const original = await startCursorJob({
        projectId: pid,
        prompt: "Long running task across restart",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      expect(original.status).toBe("running");

      // Simulate Home Base restart: drop in-memory jobs and run startup recovery.
      _forgetInMemoryJobsForTests();
      await recoverInterruptedCallbacks();

      const afterRestart = getCursorJob(original.id);
      expect(afterRestart).toBeDefined();

      if (afterRestart!.status === "running" || afterRestart!.status === "queued") {
        // Option A: auto-resumed with same job id / lineage.
        expect(afterRestart!.id).toBe(original.id);
      } else {
        // Option B: single MCP resume call keeping the same job lineage.
        const resumeRes = await mcpCall(caller.token, "homebase_cursor_job_resume", {
          jobId: original.id,
        });
        expect(
          resumeRes.isError,
          `job was marked ${afterRestart!.status} on restart and homebase_cursor_job_resume failed: ${resumeRes.text}`,
        ).toBe(false);
        const body = parseToolJson(resumeRes);
        expect(body.ok).toBe(true);
        const resumed = body.job as Record<string, unknown> | undefined;
        expect(resumed).toBeDefined();
        expect(resumed!.status).not.toBe("interrupted");
        const linked =
          resumed!.id === original.id ||
          resumed!.rootId === original.id ||
          resumed!.parentId === original.id ||
          resumed!.rootJobId === original.id ||
          resumed!.parentJobId === original.id ||
          resumed!.resumedFromJobId === original.id;
        expect(linked).toBe(true);
        // Duplicate resume while already running must be refused.
        const dupRes = await mcpCall(caller.token, "homebase_cursor_job_resume", {
          jobId: original.id,
        });
        const dupBody = parseToolJson(dupRes);
        expect(dupRes.isError || dupBody.ok === false, "duplicate resume while running must be refused").toBe(true);
      }
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

// ============================================================================
// 4. Same-SHA git push allowed while a job is running (different SHA refused)
// ============================================================================
describe("1.29.82 item 4: same-SHA git push allowed while a job is running", () => {
  test("pushing the same SHA is allowed while a job runs; pushing a different SHA is still refused", async () => {
    const root = makeTempDir("hb-12982-same-sha-");
    const remote = join(root, "remote.git");
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(root, ["init", "--bare", "-b", "main", remote]);
    git(repo, ["init", "-b", "feature/same-sha"]);
    git(repo, ["config", "user.email", "qa@example.invalid"]);
    git(repo, ["config", "user.name", "QA"]);
    writeFileSync(join(repo, "a.txt"), "v1\n");
    git(repo, ["add", "a.txt"]);
    git(repo, ["commit", "-m", "v1"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]).trim();

    // Create a second branch with a DIFFERENT SHA before starting the job.
    git(repo, ["checkout", "-b", "feature/diff-sha"]);
    writeFileSync(join(repo, "b.txt"), "v2\n");
    git(repo, ["add", "b.txt"]);
    git(repo, ["commit", "-m", "v2"]);
    const diffSha = git(repo, ["rev-parse", "HEAD"]).trim();
    expect(diffSha).not.toBe(baseSha);

    // Return to baseSha on feature/same-sha and wire origin.
    git(repo, ["checkout", "feature/same-sha"]);
    git(repo, ["remote", "add", "origin", remote]);

    const pid = "same-sha-demo";
    registerProjectInConfig(pid, repo);
    const proj = makeProject(pid, repo);
    const h = makeCursorHarness(pid, repo);

    try {
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Read-only analysis while operator pushes same SHA",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      expect(job.status).toBe("running");

      // Same SHA push must be allowed even though the job is running without allowGitWrites.
      const samePush = runGitAction(
        proj,
        { action: "push", branch: "feature/same-sha" },
        { surface: "gui" },
      );
      expect(samePush.ok, `expected same-SHA push to succeed while job runs, got: ${samePush.error}`).toBe(true);
      const remoteRefs = git(root, ["ls-remote", remote]);
      expect(remoteRefs).toContain(`${baseSha}\trefs/heads/feature/same-sha`);

      // Different SHA push must still be refused while the job is running.
      const diffPush = runGitAction(
        proj,
        { action: "push", branch: "feature/diff-sha" },
        { surface: "gui" },
      );
      expect(diffPush.ok).toBe(false);
      expect(git(root, ["ls-remote", remote])).not.toContain("refs/heads/feature/diff-sha");
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);
});

// ============================================================================
// 5. homebase_github_create_repo pushes only asked-for branches
// ============================================================================
describe("1.29.82 item 5: homebase_github_create_repo pushes only requested branches", () => {
  test("pushes only the requested branch and does not push development/development_grok or change default branch unasked", async () => {
    const root = makeTempDir("hb-12982-gh-create-");
    const remote = join(root, "remote.git");
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(root, ["init", "--bare", "-b", "main", remote]);
    git(repo, ["init", "-b", "feature/only-this"]);
    git(repo, ["config", "user.email", "qa@example.invalid"]);
    git(repo, ["config", "user.name", "QA"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    git(repo, ["add", "README.md"]);
    git(repo, ["commit", "-m", "init"]);

    const pid = "gh-create-only-asked";
    registerProjectInConfig(pid, repo);
    const ghCalls: string[][] = [];

    _setGithubRunnerForTests((cmd, args, opts) => {
      if (cmd === "gh") ghCalls.push([...args]);
      if (cmd === "gh" && args[0] === "auth") {
        return { code: 0, stdout: "Logged in to github.com account acme (keyring)\n", stderr: "" };
      }
      if (cmd === "gh" && args[0] === "repo" && args[1] === "create") {
        const add = spawnSync("git", ["remote", "add", "origin", remote], { cwd: repo, encoding: "utf8" });
        if (add.status !== 0 && !String(add.stderr || "").includes("already exists")) {
          return { code: 1, stdout: "", stderr: add.stderr || "remote add failed" };
        }
        return { code: 0, stdout: "https://github.com/acme/only-asked\n", stderr: "" };
      }
      const ran = runOperatorCmd(cmd, args, { cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
      return { code: ran.code, stdout: ran.stdout, stderr: ran.stderr };
    });

    const caller = mint("gh-create-caller");
    const res = await mcpCall(caller.token, "homebase_github_create_repo", {
      projectId: pid,
      name: "only-asked",
      visibility: "private",
      confirm: true,
      branches: ["feature/only-this"],
    });
    expect(res.isError, `homebase_github_create_repo failed: ${res.text}`).toBe(false);
    const body = parseToolJson(res);
    expect(body.ok).toBe(true);

    const refs = git(root, ["ls-remote", remote]);
    expect(refs).toContain("refs/heads/feature/only-this");
    expect(refs).not.toContain("refs/heads/development_grok");
    expect(refs).not.toContain("refs/heads/development\n");
    // Must not call gh repo edit --default-branch unasked.
    expect(ghCalls.some((argv) => argv.includes("--default-branch"))).toBe(false);
  }, HEAVY_MS);
});

// ============================================================================
// 6. homebase_cursor_job_status waitMs & homebase_git_log branch
// ============================================================================
describe("1.29.82 item 6: cursor_job_status waitMs and git_log branch", () => {
  test("homebase_cursor_job_status honors waitMs: wakes on completion and blocks until timeout when still running", async () => {
    const repo = initGitRepo("feature/waitms");
    const pid = "waitms-demo";
    registerProjectInConfig(pid, repo);
    const h = makeCursorHarness(pid, repo);
    const caller = mint("waitms-caller");

    try {
      // Case A: job completes after ~150ms while status waits up to 2000ms.
      const job = await startCursorJob({
        projectId: pid,
        prompt: "Quick finishing job",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      expect(job.status).toBe("running");
      setTimeout(() => h.release(job.chatId), 150);

      const t0 = Date.now();
      const waited = await mcpCall(caller.token, "homebase_cursor_job_status", {
        jobId: job.id,
        waitMs: 2000,
      });
      const elapsed = Date.now() - t0;
      expect(waited.isError).toBe(false);
      const waitedBody = parseToolJson(waited);
      expect((waitedBody.job as { status?: string } | undefined)?.status).toBe("done");
      expect(elapsed).toBeLessThan(1800);

      // Case B: job stays running; waitMs=250 must block at least ~200ms before returning running.
      const job2 = await startCursorJob({
        projectId: pid,
        prompt: "Still running job",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
      });
      const t1 = Date.now();
      const timed = await mcpCall(caller.token, "homebase_cursor_job_status", {
        jobId: job2.id,
        waitMs: 250,
      });
      const elapsed2 = Date.now() - t1;
      expect(timed.isError).toBe(false);
      expect((parseToolJson(timed).job as { status?: string } | undefined)?.status).toBe("running");
      expect(elapsed2).toBeGreaterThanOrEqual(200);
    } finally {
      h.releaseAll();
    }
  }, HEAVY_MS);

  test("homebase_git_log honors the branch parameter and rejects flag-like branch names", async () => {
    const repo = initGitRepo("main");
    writeFileSync(join(repo, "main-only.txt"), "main\n");
    git(repo, ["add", "main-only.txt"]);
    git(repo, ["commit", "-m", "commit-only-on-main"]);

    git(repo, ["checkout", "-b", "other-branch", "HEAD~1"]);
    writeFileSync(join(repo, "other-only.txt"), "other\n");
    git(repo, ["add", "other-only.txt"]);
    git(repo, ["commit", "-m", "commit-only-on-other-branch"]);

    // Stay checked out on main so HEAD != other-branch.
    git(repo, ["checkout", "main"]);

    const pid = "git-log-branch-demo";
    registerProjectInConfig(pid, repo);
    const caller = mint("git-log-caller");

    const res = await mcpCall(caller.token, "homebase_git_log", {
      projectId: pid,
      branch: "other-branch",
      limit: 5,
    });
    expect(res.isError).toBe(false);
    const body = parseToolJson(res);
    const commits = ((body.data as { commits?: Array<{ subject: string }> } | undefined)?.commits) || [];
    const subjects = commits.map((c) => c.subject);
    expect(subjects).toContain("commit-only-on-other-branch");
    expect(subjects).not.toContain("commit-only-on-main");

    // Flag injection must be rejected.
    const bad = await mcpCall(caller.token, "homebase_git_log", {
      projectId: pid,
      branch: "--all",
      limit: 5,
    });
    const badBody = parseToolJson(bad);
    expect(bad.isError || badBody.ok === false).toBe(true);
  }, HEAVY_MS);
});

// ============================================================================
// 7. Verifier registration writes a ledger entry
// ============================================================================
describe("1.29.82 item 7: verifier registration writes a ledger entry", () => {
  test("registerFloorVerifier appends a valid ledger entry recording tokenId, botId, and role", async () => {
    const f = humanFloor({ git: false, qaAttested: false });
    const floor = getFloor(f.floorId)!;
    const qaBot = await addFactoryBot(floor, "qa_tester", { name: "QA Verifier" });
    const verifierToken = mint("verifier-ledger");
    const before = readEntries(f.floorId);

    registerFloorVerifier({
      floorId: f.floorId,
      tokenId: verifierToken.id,
      botId: qaBot.id,
      actor: dan,
    });

    const after = readEntries(f.floorId);
    expect(after.length).toBeGreaterThan(before.length);
    const added = after.slice(before.length);
    const regEntry = added.find((e) => {
      const d = (e.data || {}) as Record<string, unknown>;
      return d.tokenId === verifierToken.id && d.botId === qaBot.id && d.role === "qa_tester";
    });
    expect(regEntry, "expected a ledger entry with data.{tokenId, botId, role}").toBeDefined();
    expect(verifyChain(f.floorId).ok).toBe(true);
  }, HEAVY_MS);
});

// ============================================================================
// 8. 1.29.81 low findings: heavy test timeouts + real in-app history test
// ============================================================================
describe("1.29.82 item 8: 1.29.81 low findings (heavy test timeouts & real in-app history)", () => {
  test("heavy tests in mcp_debug_access_settings.test.ts declare explicit per-test timeouts > 5000ms", () => {
    const src = readFileSync(join(import.meta.dir, "mcp_debug_access_settings.test.ts"), "utf8");
    const hasTimeoutConst = /(?:const|let)\s+\w*(?:SLOW|TIMEOUT|MS)\w*\s*=\s*(?:1\d|2\d|3\d|6\d)_?000/i.test(src);
    const hasInlineTimeout = /, \s*(?:(?:1\d|2\d|3\d|6\d)_?000|\w*(?:SLOW|TIMEOUT|MS)\w*)\s*\)\s*;/.test(src.replace(/,\s+/g, ", "));
    expect(
      hasTimeoutConst || hasInlineTimeout,
      "mcp_debug_access_settings.test.ts must give its heavy tests explicit per-test timeouts (> 5000ms)",
    ).toBe(true);
  });

  test("real security event via POST /api/settings/mcp-debug-access is recorded in GET /api/notifications even while host desktop notifications are off", async () => {
    setDesktopNotifications({ enabled: false, changedBy: "homebase" });
    const tok = await ownerToken();
    const hdrs = ownerHeaders(tok);

    // Trigger a real security event (enabling MCP debug access with owner password)
    // WITHOUT manually calling pushNotification.
    const enableRes = await call(DEBUG_ROUTE, "POST", hdrs, {
      enabled: true,
      ownerPassword: OWNER,
    });
    expect(enableRes.status).toBe(200);

    // In-app notification history returned by GET /api/notifications must record the real event.
    const histRes = await call("/api/notifications?limit=25", "GET", hdrs);
    expect(histRes.status).toBe(200);
    const histBody = (await histRes.json()) as {
      items?: Array<{ id?: string; title?: string; body?: string; category?: string; createdAt?: number; read?: boolean }>;
    };
    const items = histBody.items || [];
    const match = items.find(
      (i) =>
        /debug/i.test(`${i.title || ""} ${i.body || ""}`) &&
        typeof i.createdAt === "number" &&
        i.createdAt > 0,
    );
    expect(
      match,
      `expected real MCP debug-access security event in GET /api/notifications while desktop notifications are off; got titles: ${items.map((i) => i.title).join(", ")}`,
    ).toBeDefined();
    expect(match!.category).toBe("security");
  }, HEAVY_MS);
});
