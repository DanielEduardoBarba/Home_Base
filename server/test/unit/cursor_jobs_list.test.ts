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
import {
  _holdActiveCursorJobForTests,
  _resetCursorJobsForTests,
  _setCursorJobListFlagCtxForTests,
  _upsertCursorJobForTests,
  cursorJobListFlags,
  cursorJobOpenItemCount,
  dismissCursorJob,
  formatCursorJobListLabel,
  getCursorJob,
  gitCommitIsAncestor,
  listCursorJobs,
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
    expect(cursorJobOpenItemCount(job({ id: "x", status: "needs_you" }))).toBe(0);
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
