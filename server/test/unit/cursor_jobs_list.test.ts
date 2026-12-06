/**
 * Work > Apps cursor-job list: resolved labels (deployed-build ancestor,
 * superseded open items, abandoned) and the soft dismiss route (auth + CSRF;
 * a running job is never dismissed or silently marked done).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import * as auth from "../../src/auth";
import { app } from "../../src/app";
import { upsertProject } from "../../src/config";
import { createBot, _resetBotsStoreForTests } from "../../src/bots";
import {
  _holdActiveCursorJobForTests,
  _resetCursorJobsForTests,
  _setCursorJobListFlagCtxForTests,
  _upsertCursorJobForTests,
  cursorJobListFlags,
  CURSOR_JOB_MAX_ITEM_VERIFICATIONS,
  cursorJobOpenItemCount,
  dismissCursorJob,
  formatCursorJobListLabel,
  getCursorJob,
  gitCommitIsAncestor,
  listCursorJobs,
  undismissCursorJob,
  verifyChecklistItem,
  type CursorJob,
} from "../../src/cursor_jobs";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const PASSWORD = "Jobs-list-dismiss-auth-ok-1!";
const DEPLOYED = "51973c9203e0efe7864513ff31363a0dc3ff1bbf";
const LANDED = "2547006abcdef0123456789abcdef0123456789"; // 7+ hex; stub ancestor
const NOT_LANDED = "deadbeef0123456789abcdef0123456789abcd";

function rec(
  items: Array<{ id: string; verdict: string; text?: string }>,
  extra: { reason?: string; openItems?: string[] } = {},
): NonNullable<CursorJob["recursive"]> {
  const openItems =
    extra.openItems ??
    items.filter((it) => it.verdict !== "pass").map((it) => `${it.text || it.id} [${it.verdict}]`);
  return {
    status: "needs_you",
    reason: extra.reason || "guard_blocked_needed_write",
    roundsUsed: 1,
    maxRounds: 3,
    budget: { percent: 10, roundsUsed: 1, roundsAllowed: 3, msUsed: 1, msAllowed: null },
    workerModel: "auto",
    reviewerModel: "auto",
    checklistModel: "auto",
    items: items.map((it) => ({
      id: it.id,
      text: it.text || it.id,
      kind: "RUNNABLE",
      verdict: it.verdict,
      evidence: "",
    })),
    locked: false,
    allowedPaths: [],
    openItems,
    notes: [],
    blockedAttempts: 0,
    reviewerCommandLog: [],
  };
}

function job(partial: Partial<CursorJob> & Pick<CursorJob, "id" | "status">): CursorJob {
  return {
    projectId: "demo",
    chatId: "chat-a",
    prompt: "do the work",
    model: "auto",
    mode: "recursive",
    cwd: "/tmp",
    branch: "development_grok",
    startedAt: 1_000,
    finishedAt: 2_000,
    ...partial,
  };
}

const ancestorCtx = {
  deployedCommit: DEPLOYED,
  isAncestor: (jobCommit: string, deployed: string) =>
    deployed === DEPLOYED && jobCommit.startsWith("2547006"),
};

afterEach(() => {
  _resetCursorJobsForTests();
});

describe("cursorJobListFlags labels", () => {
  test("a running or queued job is never resolved, even when its commit landed", () => {
    const running = job({
      id: "run-1",
      status: "running",
      finishedAt: undefined,
      commit: { hash: LANDED, short: "2547006", subject: "landed", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "unverifiable", text: "tests pass" },
        { id: "c2", verdict: "pass", text: "matches prompt" },
      ]),
    });
    const flags = cursorJobListFlags(running, [running], ancestorCtx);
    expect(flags.resolved).toBe(false);
    expect(flags.superseded).toBe(false);
    expect(flags.listLabel).toBe("running");
  });

  test("terminal job whose commit is an ancestor, with unverifiable items, is superseded — status stays needs_you", () => {
    // Live 1886d14 shape: 2 unverifiable build/test items, rest pass.
    const landed = job({
      id: "1886d14753e5",
      status: "needs_you",
      commit: { hash: "2547006", short: "2547006", subject: "1.26.5 connector UX", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "unverifiable", text: "The project's build and tests still pass after the change" },
        { id: "c2", verdict: "pass", text: "The change matches what the prompt asked for" },
        { id: "c3", verdict: "unverifiable", text: "The project's tests (if any) still pass" },
        { id: "scope-guard", verdict: "pass", text: "No files changed outside what was asked" },
      ]),
    });
    const flags = cursorJobListFlags(landed, [landed], ancestorCtx);
    expect(flags.resolved).toBe(true);
    expect(flags.openItemCount).toBe(2);
    expect(flags.superseded).toBe(true);
    expect(flags.listLabel).toBe("superseded (2 open items)");
    expect(landed.status).toBe("needs_you");
  });

  test("resolved is labeled done only when every checklist item is checked; never rewrites status", () => {
    const allPass = job({
      id: "all-pass",
      status: "needs_you",
      commit: { hash: "2547006", short: "2547006", subject: "ok", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "pass", text: "build" },
        { id: "c2", verdict: "pass", text: "prompt" },
      ]),
    });
    const flags = cursorJobListFlags(allPass, [allPass], ancestorCtx);
    expect(flags.resolved).toBe(true);
    expect(flags.openItemCount).toBe(0);
    expect(flags.superseded).toBe(false);
    expect(flags.listLabel).toBe("done");
    expect(allPass.status).toBe("needs_you");
  });

  test("cancelled jobs are labeled abandoned, even with open items", () => {
    const cancelled = job({
      id: "9a5f3ff52d9a",
      status: "cancelled",
      commit: { hash: "2547006", short: "2547006", subject: "bots", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "unverifiable", text: "bots section" },
        { id: "c2", verdict: "unverified", text: "branding" },
      ], { reason: "cancelled" }),
    });
    const flags = cursorJobListFlags(cancelled, [cancelled], ancestorCtx);
    expect(flags.resolved).toBe(true);
    expect(flags.listLabel).toBe("abandoned");
    expect(flags.superseded).toBe(false);
    expect(cancelled.status).toBe("cancelled");
  });

  test("a commit that is not an ancestor of the deployed build stays needs you", () => {
    const open = job({
      id: "still-open",
      status: "needs_you",
      commit: { hash: NOT_LANDED, short: "deadbee", subject: "other line", dirty: false },
      recursive: rec([{ id: "c1", verdict: "fail", text: "tests" }]),
    });
    const flags = cursorJobListFlags(open, [open], ancestorCtx);
    expect(flags.resolved).toBe(false);
    expect(flags.listLabel).toBe("needs you");
    expect(flags.superseded).toBe(false);
  });

  test("a later job in the same project and chat also resolves the earlier one", () => {
    const first = job({
      id: "first",
      status: "needs_you",
      startedAt: 1_000,
      finishedAt: 1_500,
      commit: { hash: NOT_LANDED, short: "deadbee", subject: "early", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "fail", text: "a" },
        { id: "c2", verdict: "pass", text: "b" },
      ]),
    });
    const second = job({
      id: "second",
      status: "needs_you",
      startedAt: 2_000,
      finishedAt: 2_500,
      commit: { hash: NOT_LANDED, short: "deadbee", subject: "later", dirty: false },
      recursive: rec([{ id: "c1", verdict: "pass", text: "a" }]),
    });
    const flags = cursorJobListFlags(first, [first, second], ancestorCtx);
    expect(flags.resolved).toBe(true);
    expect(flags.supersededBy).toBe("second");
    expect(flags.openItemCount).toBe(1);
    expect(flags.listLabel).toBe("superseded (1 open item)");
  });

  test("listCursorJobs attaches labels and does not change stored status", () => {
    _setCursorJobListFlagCtxForTests(ancestorCtx);
    _upsertCursorJobForTests(
      job({
        id: "1886d14753e5",
        status: "needs_you",
        commit: { hash: "2547006", short: "2547006", subject: "1.26.5", dirty: false },
        recursive: rec([
          { id: "c1", verdict: "unverifiable", text: "build" },
          { id: "c2", verdict: "pass", text: "prompt" },
          { id: "c3", verdict: "unverifiable", text: "tests" },
        ]),
      }),
    );
    const listed = listCursorJobs(10).find((j) => j.id === "1886d14753e5");
    expect(listed?.status).toBe("needs_you");
    expect(listed?.resolved).toBe(true);
    expect(listed?.listLabel).toBe("superseded (2 open items)");
    expect(listed?.openItemCount).toBe(2);
    expect(getCursorJob("1886d14753e5")?.status).toBe("needs_you");
    expect(getCursorJob("1886d14753e5")?.listLabel).toBe("superseded (2 open items)");
  });

  test("formatCursorJobListLabel wording", () => {
    expect(formatCursorJobListLabel({ status: "cancelled", resolved: true, openItemCount: 8 })).toBe(
      "abandoned",
    );
    expect(formatCursorJobListLabel({ status: "needs_you", resolved: true, openItemCount: 0 })).toBe("done");
    expect(formatCursorJobListLabel({ status: "needs_you", resolved: true, openItemCount: 2 })).toBe(
      "superseded (2 open items)",
    );
    expect(formatCursorJobListLabel({ status: "done", resolved: true, openItemCount: 0 })).toBe("done");
    expect(cursorJobOpenItemCount(job({ id: "x", status: "needs_you" }))).toBe(0);
  });

  test("an error job whose commit has landed is never labeled done", () => {
    _setCursorJobListFlagCtxForTests(ancestorCtx);
    const failed = job({
      id: "err-landed",
      status: "error",
      commit: { hash: "2547006", short: "2547006", subject: "landed", dirty: false },
    });
    const flags = cursorJobListFlags(failed, [failed], ancestorCtx);
    expect(flags.resolved).toBe(true);
    expect(flags.listLabel).toBe("error (commit landed)");
    expect(flags.listLabel).not.toBe("done");
    expect(failed.status).toBe("error");

    expect(formatCursorJobListLabel({ status: "error", resolved: true, openItemCount: 0 })).toBe(
      "error (commit landed)",
    );
    expect(formatCursorJobListLabel({ status: "timeout", resolved: true, openItemCount: 0 })).toBe(
      "timeout (commit landed)",
    );
    expect(formatCursorJobListLabel({ status: "interrupted", resolved: true, openItemCount: 0 })).toBe(
      "interrupted (commit landed)",
    );

    _upsertCursorJobForTests(failed);
    const listed = listCursorJobs(10).find((j) => j.id === "err-landed");
    expect(listed?.status).toBe("error");
    expect(listed?.listLabel).toBe("error (commit landed)");
    expect(getCursorJob("err-landed")?.listLabel).toBe("error (commit landed)");
  });

  test("recursive labels are unchanged: verified needs_you is done, open items stay superseded", () => {
    _setCursorJobListFlagCtxForTests(ancestorCtx);
    const verified = job({
      id: "rec-done",
      status: "needs_you",
      commit: { hash: "2547006", short: "2547006", subject: "1.26.5", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "pass", text: "build" },
        { id: "c2", verdict: "pass", text: "prompt" },
      ]),
    });
    expect(cursorJobListFlags(verified, [verified], ancestorCtx).listLabel).toBe("done");

    const open = job({
      id: "rec-open",
      status: "needs_you",
      commit: { hash: "2547006", short: "2547006", subject: "1.26.5", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "unverifiable", text: "build" },
        { id: "c2", verdict: "pass", text: "prompt" },
      ]),
    });
    const flags = cursorJobListFlags(open, [open], ancestorCtx);
    expect(flags.listLabel).toBe("superseded (1 open item)");
    expect(flags.openItemCount).toBe(1);
    expect(open.status).toBe("needs_you");
  });
});

describe("gitCommitIsAncestor", () => {
  test("a parent commit is an ancestor of HEAD; a sibling is not", () => {
    const root = mkdtempSync(join(tmpdir(), "hb-anc-"));
    const git = (args: string[]) => {
      const r = spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.stdout}`);
      return String(r.stdout || "").trim();
    };
    git(["init", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    writeFileSync(join(root, "a.txt"), "a\n");
    git(["add", "a.txt"]);
    git(["commit", "-m", "a"]);
    const parent = git(["rev-parse", "HEAD"]);
    writeFileSync(join(root, "b.txt"), "b\n");
    git(["add", "b.txt"]);
    git(["commit", "-m", "b"]);
    const head = git(["rev-parse", "HEAD"]);
    expect(gitCommitIsAncestor(parent, head, root)).toBe(true);
    expect(gitCommitIsAncestor(head, head, root)).toBe(true);
    expect(gitCommitIsAncestor(head, parent, root)).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("dismissCursorJob", () => {
  test("sets dismissedAt, does not change status, and is idempotent", () => {
    _upsertCursorJobForTests(job({ id: "need", status: "needs_you" }));
    const first = dismissCursorJob("demo", "need");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.job.status).toBe("needs_you");
    expect(Number(first.job.dismissedAt)).toBeGreaterThan(0);
    expect(first.job.dismissedBy).toBe("admin");
    expect(first.job.dismissHistory).toEqual([
      expect.objectContaining({ action: "dismiss", by: "admin" }),
    ]);
    expect(first.job.listLabel).toBe("dismissed");
    const stamp = first.job.dismissedAt;
    const again = dismissCursorJob("demo", "need");
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.job.dismissedAt).toBe(stamp);
    expect(getCursorJob("need")?.status).toBe("needs_you");
  });

  test("refuses a running or queued job and leaves it unchanged", () => {
    _upsertCursorJobForTests(job({ id: "run", status: "running", finishedAt: undefined }));
    _holdActiveCursorJobForTests("run");
    _upsertCursorJobForTests(job({ id: "q", status: "queued", finishedAt: undefined }));
    const run = dismissCursorJob("demo", "run");
    expect(run.ok).toBe(false);
    if (run.ok) return;
    expect(run.httpStatus).toBe(409);
    expect(getCursorJob("run")?.status).toBe("running");
    expect(getCursorJob("run")?.dismissedAt).toBeUndefined();
    const queued = dismissCursorJob("demo", "q");
    expect(queued.ok).toBe(false);
    if (queued.ok) return;
    expect(queued.httpStatus).toBe(409);
    expect(getCursorJob("q")?.status).toBe("queued");
    expect(getCursorJob("q")?.dismissedAt).toBeUndefined();
  });

  test("wrong project or unknown id is 404", () => {
    _upsertCursorJobForTests(job({ id: "need", status: "needs_you" }));
    expect(dismissCursorJob("other", "need")).toMatchObject({ ok: false, httpStatus: 404 });
    expect(dismissCursorJob("demo", "missing")).toMatchObject({ ok: false, httpStatus: 404 });
    expect(getCursorJob("need")?.dismissedAt).toBeUndefined();
  });
});

describe("POST /api/projects/:projectId/cursor-jobs/:jobId/dismiss", () => {
  beforeEach(() => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
    upsertProject({ id: "demo", name: "Demo", path: "/tmp/hb-jobs-list-demo", ports: [], actions: [] });
  });

  test("rejects unauthenticated and bearer-but-not-session callers", async () => {
    for (const headers of [{}, { authorization: "Bearer not-a-real-token" }] as Record<string, string>[]) {
      const res = await app.request("/api/projects/demo/cursor-jobs/x/dismiss", {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json", ...headers },
      });
      const control = await app.request("/api/recursive/settings", { headers });
      expect(res.status).toBe(control.status);
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });

  test("cookie session requires CSRF; a valid session can dismiss a finished job but not a running one", async () => {
    _upsertCursorJobForTests(job({ id: "need", status: "needs_you" }));
    _upsertCursorJobForTests(job({ id: "run", status: "running", finishedAt: undefined }));
    _holdActiveCursorJobForTests("run");

    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const csrf = "csrf-jobs-list-token-ok";
    const jar = `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`;
    const pathNeed = "/api/projects/demo/cursor-jobs/need/dismiss";
    const pathRun = "/api/projects/demo/cursor-jobs/run/dismiss";

    const noCsrf = await app.request(pathNeed, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: jar },
      body: "{}",
    });
    expect(noCsrf.status).toBe(403);
    expect(getCursorJob("need")?.dismissedAt).toBeUndefined();

    const badCsrf = await app.request(pathNeed, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: jar,
        [CSRF_HEADER]: "definitely-not-the-csrf-token-value-xxxx",
      },
      body: "{}",
    });
    expect(badCsrf.status).toBe(403);
    expect(getCursorJob("need")?.dismissedAt).toBeUndefined();

    const ok = await app.request(pathNeed, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: jar,
        [CSRF_HEADER]: csrf,
      },
      body: "{}",
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { ok?: boolean; job?: { status?: string; dismissedAt?: number; listLabel?: string } };
    expect(body.ok).toBe(true);
    expect(body.job?.status).toBe("needs_you");
    expect(body.job?.listLabel).toBe("dismissed");
    expect(Number(body.job?.dismissedAt)).toBeGreaterThan(0);
    expect(String((body.job as { dismissedBy?: string })?.dismissedBy || "")).not.toBe("");

    const running = await app.request(pathRun, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: jar,
        [CSRF_HEADER]: csrf,
      },
      body: "{}",
    });
    expect(running.status).toBe(409);
    expect(getCursorJob("run")?.status).toBe("running");
    expect(getCursorJob("run")?.dismissedAt).toBeUndefined();
  });
});

async function forbiddenHumanOnlyCreds(): Promise<string[]> {
  const bot = await createBot({ name: "qa-jobs-list-auth", isTest: true });
  const { mintRunHookSecret } = await import("../../src/internal_secrets");
  const { createBotConnector } = await import("../../src/bot_connectors");
  const { gateToken } = await import("../../src/connector_gate");
  const { mintMcpToken } = await import("../../src/mcp_server");
  const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
  createBotConnector(bot.id, { name: "gmail", transport: "http", url: "https://gmail.example/mcp" } as never, "human");
  const gate = gateToken(bot.id, "gmail");
  const botBearer = mintMcpToken("qa-bot-mcp").token;
  const adminMcp = mintMcpToken("qa-admin-mcp").token;
  return [botBearer, run.secret, gate, adminMcp];
}

describe("verifyChecklistItem overlay", () => {
  test("done and n/a resolve open items in the label without changing stored verdicts or status", () => {
    _setCursorJobListFlagCtxForTests(ancestorCtx);
    const landed = job({
      id: "1886d14753e5",
      status: "needs_you",
      commit: { hash: "2547006", short: "2547006", subject: "1.26.5", dirty: false },
      recursive: rec([
        { id: "c1", verdict: "unverifiable", text: "build" },
        { id: "c2", verdict: "pass", text: "prompt" },
        { id: "c3", verdict: "unverifiable", text: "tests" },
        { id: "scope-guard", verdict: "pass", text: "scope" },
      ]),
    });
    _upsertCursorJobForTests(landed);
    expect(cursorJobOpenItemCount(getCursorJob("1886d14753e5")!)).toBe(2);
    expect(getCursorJob("1886d14753e5")?.listLabel).toBe("superseded (2 open items)");

    const missing = verifyChecklistItem("demo", "1886d14753e5", {
      itemId: "c1",
      verdict: "done",
      evidence: "",
      verifiedBy: "admin",
    });
    expect(missing).toMatchObject({ ok: false, httpStatus: 400 });
    expect(getCursorJob("1886d14753e5")?.itemVerifications).toBeUndefined();

    const c1 = verifyChecklistItem("demo", "1886d14753e5", {
      itemId: "c1",
      verdict: "done",
      evidence: "Focused and full unit suites passed at 51973c9.",
      verifiedBy: "admin",
    });
    expect(c1.ok).toBe(true);
    const c3 = verifyChecklistItem("demo", "1886d14753e5", {
      itemId: "c3",
      verdict: "done",
      evidence: "Duplicate of the tests check; same evidence as c1.",
      verifiedBy: "admin",
    });
    expect(c3.ok).toBe(true);
    const after = getCursorJob("1886d14753e5")!;
    expect(after.status).toBe("needs_you");
    expect(after.listLabel).toBe("done");
    expect(after.openItemCount).toBe(0);
    expect(after.recursive?.items.find((i) => i.id === "c1")?.verdict).toBe("unverifiable");
    expect(after.recursive?.items.find((i) => i.id === "c3")?.verdict).toBe("unverifiable");
    expect(after.itemVerifications).toHaveLength(2);
    expect(after.recursive?.items.find((i) => i.id === "c1")?.verification?.verdict).toBe("done");
    expect(after.recursive?.items.find((i) => i.id === "c1")?.verification?.evidence).toContain("51973c9");
  });

  test("n/a counts as resolved; open stays open; append-only; running job is refused", () => {
    _upsertCursorJobForTests(
      job({
        id: "need",
        status: "needs_you",
        recursive: rec([
          { id: "c1", verdict: "fail", text: "pin" },
          { id: "c6", verdict: "unverified", text: "live ui" },
        ]),
      }),
    );
    expect(
      verifyChecklistItem("demo", "need", {
        itemId: "c1",
        verdict: "n/a",
        evidence: "VERSION pin is historical.",
        verifiedBy: "admin",
      }).ok,
    ).toBe(true);
    expect(
      verifyChecklistItem("demo", "need", {
        itemId: "c6",
        verdict: "open",
        evidence: "Live UI was not observed.",
        verifiedBy: "admin",
      }).ok,
    ).toBe(true);
    const mid = getCursorJob("need")!;
    expect(mid.openItemCount).toBe(1);
    expect(cursorJobListFlags(mid, [mid]).listLabel).toBe("needs you"); // not resolved unless ancestor/etc
    // append a second verification for c6; first record stays
    expect(
      verifyChecklistItem("demo", "need", {
        itemId: "c6",
        verdict: "open",
        evidence: "Still no live sighting.",
        verifiedBy: "admin",
      }).ok,
    ).toBe(true);
    expect(getCursorJob("need")?.itemVerifications).toHaveLength(3);
    expect(getCursorJob("need")?.itemVerifications?.[0]?.evidence).toBe("VERSION pin is historical.");

    _upsertCursorJobForTests(job({ id: "run", status: "running", finishedAt: undefined, recursive: rec([{ id: "c1", verdict: "fail", text: "x" }]) }));
    _holdActiveCursorJobForTests("run");
    const running = verifyChecklistItem("demo", "run", {
      itemId: "c1",
      verdict: "done",
      evidence: "should not apply",
      verifiedBy: "admin",
    });
    expect(running).toMatchObject({ ok: false, httpStatus: 409 });
    expect(getCursorJob("run")?.itemVerifications).toBeUndefined();
  });
});

describe("human-only dismiss and verify routes", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
    upsertProject({ id: "demo", name: "Demo", path: "/tmp/hb-jobs-list-demo", ports: [], actions: [] });
  });

  afterEach(() => {
    _resetBotsStoreForTests();
  });

  test("bot bearer, run hook secret, gate token, and MCP admin token get 401/403 on dismiss and verify", async () => {
    _upsertCursorJobForTests(
      job({
        id: "need",
        status: "needs_you",
        recursive: rec([{ id: "c1", verdict: "unverifiable", text: "build" }]),
      }),
    );
    const creds = await forbiddenHumanOnlyCreds();
    expect(creds).toHaveLength(4);
    for (const cred of creds) {
      for (const [path, body] of [
        ["/api/projects/demo/cursor-jobs/need/dismiss", "{}"],
        [
          "/api/projects/demo/cursor-jobs/need/checklist/verify",
          JSON.stringify({ itemId: "c1", verdict: "done", evidence: "should not apply" }),
        ],
      ] as const) {
        const res = await app.request(path, {
          method: "POST",
          body,
          headers: { "content-type": "application/json", authorization: `Bearer ${cred}` },
        });
        expect([401, 403]).toContain(res.status);
        expect(res.status).not.toBe(503);
        expect(res.status).not.toBe(200);
      }
    }
    expect(getCursorJob("need")?.dismissedAt).toBeUndefined();
    expect(getCursorJob("need")?.itemVerifications).toBeUndefined();
    expect(getCursorJob("need")?.recursive?.items[0]?.verdict).toBe("unverifiable");
  });

  test("verify requires evidence; an admin session can set a verdict", async () => {
    _upsertCursorJobForTests(
      job({
        id: "need",
        status: "needs_you",
        recursive: rec([{ id: "c1", verdict: "unverifiable", text: "build" }]),
      }),
    );
    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const csrf = "csrf-jobs-verify-token-ok";
    const jar = `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`;
    const path = "/api/projects/demo/cursor-jobs/need/checklist/verify";

    const noCsrf = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: jar },
      body: JSON.stringify({ itemId: "c1", verdict: "done", evidence: "suite passed" }),
    });
    expect(noCsrf.status).toBe(403);

    const noEvidence = await app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: jar,
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({ itemId: "c1", verdict: "done", evidence: "  " }),
    });
    expect(noEvidence.status).toBe(400);
    expect(getCursorJob("need")?.itemVerifications).toBeUndefined();

    const ok = await app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: jar,
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({
        itemId: "c1",
        verdict: "done",
        evidence: "Full server unit suite passed at this SHA.",
      }),
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      ok?: boolean;
      job?: { status?: string; itemVerifications?: Array<{ verdict: string; verifiedBy: string; evidence: string }> };
    };
    expect(body.ok).toBe(true);
    expect(body.job?.status).toBe("needs_you");
    expect(body.job?.itemVerifications?.[0]?.verdict).toBe("done");
    expect(body.job?.itemVerifications?.[0]?.evidence).toContain("unit suite");
    expect(String(body.job?.itemVerifications?.[0]?.verifiedBy || "")).not.toBe("");
    expect(getCursorJob("need")?.recursive?.items[0]?.verdict).toBe("unverifiable");
  });
});

describe("undismiss and dismiss history", () => {
  test("undismiss clears current dismiss, keeps history, and records who undismissed", () => {
    _upsertCursorJobForTests(job({ id: "need", status: "needs_you" }));
    expect(dismissCursorJob("demo", "need", "dana").ok).toBe(true);
    const mid = getCursorJob("need")!;
    expect(mid.dismissedBy).toBe("dana");
    const undid = undismissCursorJob("demo", "need", "lee");
    expect(undid.ok).toBe(true);
    if (!undid.ok) return;
    expect(undid.job.dismissedAt).toBeUndefined();
    expect(undid.job.dismissedBy).toBeUndefined();
    expect(undid.job.listLabel).not.toBe("dismissed");
    expect(undid.job.status).toBe("needs_you");
    expect(undid.job.dismissHistory).toEqual([
      expect.objectContaining({ action: "dismiss", by: "dana" }),
      expect.objectContaining({ action: "undismiss", by: "lee" }),
    ]);
  });
});

describe("POST /api/projects/:projectId/cursor-jobs/:jobId/undismiss", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
    upsertProject({ id: "demo", name: "Demo", path: "/tmp/hb-jobs-list-demo", ports: [], actions: [] });
  });
  afterEach(() => {
    _resetBotsStoreForTests();
  });

  test("bot bearer, run hook secret, gate token, and MCP admin token get 401/403; admin can undismiss", async () => {
    _upsertCursorJobForTests(job({ id: "need", status: "needs_you" }));
    expect(dismissCursorJob("demo", "need", "admin").ok).toBe(true);
    const creds = await forbiddenHumanOnlyCreds();
    const path = "/api/projects/demo/cursor-jobs/need/undismiss";
    for (const cred of creds) {
      const res = await app.request(path, {
        method: "POST",
        body: "{}",
        headers: { "content-type": "application/json", authorization: `Bearer ${cred}` },
      });
      expect([401, 403]).toContain(res.status);
      expect(res.status).not.toBe(200);
    }
    expect(getCursorJob("need")?.dismissedAt).toBeTruthy();

    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const csrf = "csrf-jobs-undismiss-token-ok";
    const jar = `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`;
    const noCsrf = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: jar },
      body: "{}",
    });
    expect(noCsrf.status).toBe(403);
    expect(getCursorJob("need")?.dismissedAt).toBeTruthy();

    const ok = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: jar, [CSRF_HEADER]: csrf },
      body: "{}",
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { ok?: boolean; job?: { dismissedAt?: number; dismissHistory?: Array<{ action: string }> } };
    expect(body.ok).toBe(true);
    expect(body.job?.dismissedAt).toBeUndefined();
    expect(body.job?.dismissHistory?.map((e) => e.action)).toEqual(["dismiss", "undismiss"]);
    expect(getCursorJob("need")?.dismissedAt).toBeUndefined();
  });
});

describe("verification evidence redaction and cap", () => {
  test("evidence is scrubbed before it is stored and before it is returned", () => {
    // Split so the source file does not contain a secret-shaped literal.
    const token = "sk-" + "abcdefghijklmnopqrstuvwx";
    _upsertCursorJobForTests(
      job({
        id: "need",
        status: "needs_you",
        recursive: rec([{ id: "c1", verdict: "unverifiable", text: "build" }]),
      }),
    );
    const res = verifyChecklistItem("demo", "need", {
      itemId: "c1",
      verdict: "done",
      evidence: "Reviewed with note " + token + " and the tests passed.",
      verifiedBy: "admin",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const stored = res.job.itemVerifications?.[0]?.evidence || "";
    expect(stored).toContain("Reviewed with note");
    expect(stored).toContain("[redacted]");
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("sk-abcdef");
    const again = getCursorJob("need")!;
    expect(again.itemVerifications?.[0]?.evidence).toBe(stored);
    expect(again.recursive?.items[0]?.verification?.evidence).toBe(stored);
  });

  test("a 51st verification entry is refused with 400 and the log is not extended", () => {
    _upsertCursorJobForTests(
      job({
        id: "need",
        status: "needs_you",
        recursive: rec([{ id: "c1", verdict: "unverifiable", text: "build" }]),
      }),
    );
    for (let i = 0; i < CURSOR_JOB_MAX_ITEM_VERIFICATIONS; i++) {
      const r = verifyChecklistItem("demo", "need", {
        itemId: "c1",
        verdict: i % 2 === 0 ? "done" : "open",
        evidence: `note ${i + 1}`,
        verifiedBy: "admin",
      });
      expect(r.ok).toBe(true);
    }
    expect(getCursorJob("need")?.itemVerifications).toHaveLength(50);
    const over = verifyChecklistItem("demo", "need", {
      itemId: "c1",
      verdict: "done",
      evidence: "this should not be stored",
      verifiedBy: "admin",
    });
    expect(over).toMatchObject({ ok: false, httpStatus: 400 });
    if (over.ok) return;
    expect(over.error).toContain("50");
    expect(getCursorJob("need")?.itemVerifications).toHaveLength(50);
    expect(JSON.stringify(getCursorJob("need")?.itemVerifications)).not.toContain("this should not be stored");
  });
});
