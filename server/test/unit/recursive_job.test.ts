import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  _setRecursiveReportDirForTests,
  _setRecursiveRolesForTests,
  _setRecursiveSettingsForTests,
  _setRecursiveWorkRootForTests,
  _setRecursiveMinBudgetForTests,
  approveRecursiveChecklist,
  cancelCursorJob,
  getCursorJob,
  getRecursivePendingChecklist,
  recoverInterruptedRecursiveReports,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { createStubRoles, type StubScript } from "../../src/recursive/stub";
import { DEFAULT_SETTINGS } from "../../src/recursive/settings";
import { setTraceMirrorConsole } from "../../src/trace";
import { makeFixture, sh, type Fixture } from "./_recursive_fixture";

setTraceMirrorConsole(false);

let fx: Fixture;
let reportDir: string;
let agentRunnerCalls: CursorJobRunOpts[] = [];
let script: StubScript = {};
let captured: Array<{ headers: Record<string, string>; body: any }> = [];
let server: ReturnType<typeof Bun.serve>;

const CHECK3 = {
  items: [{ text: "tests pass" }, { text: "build ok" }, { text: "matches prompt" }],
  allowedPaths: ["src/a.ts"],
};
const okWorker = { writes: { "src/a.ts": "export const a = 2;\n" } };

beforeEach(() => {
  fx = makeFixture();
  reportDir = mkdtempSync(join(tmpdir(), "hb-rec-reports-"));
  agentRunnerCalls = [];
  captured = [];
  script = { checklist: CHECK3, worker: [okWorker], reviewer: [{}] };
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      captured.push({ headers: Object.fromEntries(req.headers), body: await req.json() });
      return new Response("ok");
    },
  });
  let tabSeq = 0;
  const tabs: Array<{ id: string; running: boolean; messages: unknown[]; title: string; cwd: string }> = [];
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === "demo" ? { path: fx.repo } : undefined),
    createChat: ((_p: string, o: { title?: string; cwd?: string }) => {
      const t = { id: `chat-${++tabSeq}`, running: false, messages: [], title: o.title || "", cwd: o.cwd || "" };
      tabs.push(t);
      return t;
    }) as never,
    workspace: (() => ({ tabs })) as never,
    runner: async (_p, o) => {
      agentRunnerCalls.push(o);
    },
    validateModel: async (m) => {
      if (m && m !== "auto" && m !== "composer-2" && m !== "composer-2.5" && m !== "other-model") throw new Error(`Unknown Cursor model "${m}"`);
    },
    lastRunError: () => undefined,
    modelIds: async () => ["auto", "composer-2", "other-model"],
  });
  _setRecursiveRolesForTests((ctx) => createStubRoles(script, { repoCwd: ctx.cwd }).roles);
  _setRecursiveWorkRootForTests(fx.workRoot);
  _setRecursiveMinBudgetForTests(3_600_000);
  _setRecursiveReportDirForTests(reportDir);
  _setRecursiveSettingsForTests(() => structuredClone(DEFAULT_SETTINGS));
  _resetCursorJobsForTests();
});
afterEach(() => {
  server.stop(true);
  _setCursorJobDepsForTests(null);
  _setRecursiveRolesForTests(null);
  _setRecursiveWorkRootForTests(undefined);
  _setRecursiveMinBudgetForTests(undefined);
  _setRecursiveReportDirForTests(null);
  _setRecursiveSettingsForTests(null);
  _resetCursorJobsForTests();
  fx.cleanup();
});

describe("MCP/job path: mode:recursive", () => {
  test("PASSED: job done, additive recursive object in status and in the callback; worker never ran via the chat runner (stub)", async () => {
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Change src/a.ts to export 2",
      mode: "recursive",
      model: "composer-2",
      waitMs: 20_000,
      callbackUrl: `http://127.0.0.1:${server.port}/cb`,
      recursive: { maxRounds: 3 },
    });
    expect(job.status).toBe("done");
    expect(job.mode).toBe("recursive");
    expect(job.recursive).toMatchObject({ status: "pass", roundsUsed: 1, maxRounds: 3 });
    // 3 writer items + 2 default-profile items + scope guard
    expect(job.recursive!.items.map((i) => i.verdict)).toEqual(Array(6).fill("pass"));
    expect(job.summary).toContain("RECURSIVE PASSED");
    expect(agentRunnerCalls.length).toBe(0);
    await Bun.sleep(100);
    expect(captured.length).toBe(1);
    const cb = captured[0]!.body.job;
    expect(cb.status).toBe("done");
    expect(cb.recursive).toMatchObject({ status: "pass", roundsUsed: 1 });
    expect(cb.recursive.items.length).toBe(6);
    expect(cb.recursive.budget).toBeDefined();
    expect(Array.isArray(cb.recursive.reviewerCommandLog)).toBe(true);
    // existing callback fields are all still present
    for (const k of ["id", "projectId", "chatId", "status", "summary", "commit", "branch", "startedAt", "finishedAt"]) {
      expect(k in cb).toBe(true);
    }
  });

  test("NEEDS_YOU: status needs_you + reason + plain text + open items, in status and callback", async () => {
    script = { checklist: CHECK3, worker: [okWorker], reviewer: [{ verdicts: { "*": "pass", c2: "fail" } }] };
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "p",
      mode: "recursive",
      waitMs: 20_000,
      callbackUrl: `http://127.0.0.1:${server.port}/cb`,
      recursive: { maxRounds: 5 },
    });
    expect(job.status).toBe("needs_you");
    expect(job.recursive).toMatchObject({ status: "needs_you", reason: "stuck" });
    expect(job.recursive!.plainReason).toContain("same check failed twice");
    expect(job.recursive!.openItems.join(" ")).toContain("build ok");
    await Bun.sleep(100);
    expect(captured[0]!.body.job.status).toBe("needs_you");
    expect(captured[0]!.body.job.recursive.reason).toBe("stuck");
  });

  test("status detail:true adds per-round data incl. reviewer prompt and command log; compact view stays small", async () => {
    script = { checklist: CHECK3, worker: [okWorker], reviewer: [{ commands: ["git push origin HEAD", "git status"] }] };
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000 });
    const compact = getCursorJob(j.id)!;
    expect(compact.recursive!.rounds).toBeUndefined();
    expect(compact.recursive!.reviewerCommandLog.map((c) => [c.command, c.allowed])).toEqual([["git push origin HEAD", false], ["git status", true]]);
    expect(compact.recursive!.blockedAttempts).toBe(1);
    const detail = getCursorJob(j.id, { detail: true })!;
    expect(detail.recursive!.rounds![0]!.reviewerPrompt).toContain("LOCKED CHECKLIST");
    expect(detail.recursive!.rounds![0]!.commandLog.length).toBe(2);
  });

  test("invalid params are rejected before any chat/job is created (maxRounds 6 and 0, strictness, evidence, budget)", async () => {
    for (const recursive of [{ maxRounds: 6 }, { maxRounds: 0 }, { strictness: "wild" }, { evidence: ["x-ray"] }, { jobBudget: -3 }, { reviewerModel: "nope-model" }]) {
      await expect(startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", recursive: recursive as never })).rejects.toThrow();
    }
    expect(getCursorJob("anything")).toBeNull();
  });

  test("MCP params override settings (AC13) and unknown/stub-looking fields are ignored", async () => {
    _setRecursiveSettingsForTests(() => ({ ...structuredClone(DEFAULT_SETTINGS), maxRounds: 2, strictness: "strict" }));
    script = { checklist: CHECK3, worker: [okWorker], reviewer: [{ verdicts: { "*": "pass", c1: "fail" } }] };
    const a = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000, recursive: { stuckRule: false, stub: true } as never });
    expect(a.recursive!.maxRounds).toBe(2); // settings applied to the next job
    expect(a.recursive!.reason).toBe("stuck");
    _resetCursorJobsForTests();
    const b = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000, recursive: { maxRounds: 4 } });
    expect(b.recursive!.maxRounds).toBe(4); // MCP overrides settings
  });

  test("one active job per project still holds for recursive jobs; cancel releases it", async () => {
    script = { checklist: CHECK3, worker: [{ ...okWorker, delayMs: 1500 }], reviewer: [{}] };
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 0 });
    expect(j.status).toBe("running");
    await expect(startCursorJob({ projectId: "demo", prompt: "q" })).rejects.toThrow(/already has an active/);
    await Bun.sleep(150);
    const c = await cancelCursorJob({ projectId: "demo", jobId: j.id });
    expect(c.status).toBe("cancelled");
    expect(c.recursive).toMatchObject({ status: "needs_you", reason: "cancelled" });
    expect(c.recursive!.plainReason).toContain("cancelled");
    const after = await startCursorJob({ projectId: "demo", prompt: "next", mode: "recursive", waitMs: 0 });
    expect(after.status).toBe("running");
  });

  test("non-recursive modes still go to the normal runner untouched (agent/plan/ask/debug)", async () => {
    for (const mode of ["agent", "plan", "ask", "debug"]) {
      _resetCursorJobsForTests();
      const j = await startCursorJob({ projectId: "demo", prompt: "p", mode, waitMs: 0 });
      expect(j.mode).toBe(mode);
      expect(j.recursive).toBeUndefined();
      await Bun.sleep(30);
      expect(agentRunnerCalls[agentRunnerCalls.length - 1]!.mode).toBe(mode);
    }
  });

  test("requireChecklistApproval: job waits, approval (with edits) starts the worker", async () => {
    const j = await startCursorJob({
      projectId: "demo",
      prompt: "p",
      mode: "recursive",
      waitMs: 0,
      recursive: { requireChecklistApproval: true },
    });
    await Bun.sleep(150);
    const pending = getRecursivePendingChecklist(j.id);
    expect(pending?.locked).toBe(false);
    expect(getCursorJob(j.id)!.recursive!.status).toBe("running");
    expect(approveRecursiveChecklist(j.id, { items: [{ text: "x1" }, { text: "x2" }, { text: "x3" }], allowedPaths: ["src/a.ts"] }).ok).toBe(true);
    for (let i = 0; i < 100 && getCursorJob(j.id)!.status === "running"; i++) await Bun.sleep(50);
    const done = getCursorJob(j.id)!;
    expect(done.status).toBe("done");
    expect(done.recursive!.items.map((i) => i.text)).toContain("x1");
  });

  test("restart: a persisted 'running' report is marked NEEDS_YOU: interrupted", async () => {
    script = { checklist: CHECK3, worker: [{ ...okWorker, delayMs: 3000 }], reviewer: [{}] };
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 0 });
    await Bun.sleep(300); // report persisted while running
    const file = join(reportDir, `${j.id}.json`);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).public.status).toBe("running");
    expect(recoverInterruptedRecursiveReports()).toBe(1);
    const o = JSON.parse(readFileSync(file, "utf8"));
    expect(o.public).toMatchObject({ status: "needs_you", reason: "interrupted" });
    expect(readdirSync(reportDir).length).toBe(1);
    await cancelCursorJob({ projectId: "demo", jobId: j.id });
  });

  test("a cancelled run writes exactly one recursive report", async () => {
    script = { checklist: CHECK3, worker: [{ ...okWorker, delayMs: 400 }], reviewer: [{}] };
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 0 });
    await Bun.sleep(80);
    const cancelled = await cancelCursorJob({ projectId: "demo", jobId: j.id });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.recursive?.reason).toBe("cancelled");
    let report: { public?: { status?: string; reason?: string; plainReason?: string } } | null = null;
    for (let i = 0; i < 40; i++) {
      const file = join(reportDir, `${j.id}.json`);
      if (existsSync(file)) {
        report = JSON.parse(readFileSync(file, "utf8"));
        if (report?.public?.reason === "cancelled") break;
      }
      await Bun.sleep(50);
    }
    const names = readdirSync(reportDir);
    expect(names.filter((name) => name.endsWith(".json"))).toEqual([`${j.id}.json`]);
    expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
    expect(report?.public?.status).toBe("needs_you");
    expect(report?.public?.reason).toBe("cancelled");
    expect(String(report?.public?.plainReason || "").length).toBeGreaterThan(0);
  });

  test("a needs_you run writes exactly one recursive report", async () => {
    script = { checklist: CHECK3, worker: [okWorker], reviewer: [{ verdicts: { "*": "pass", c2: "fail" } }] };
    const job = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000 });
    expect(job.status).toBe("needs_you");
    expect(job.recursive?.reason).toBe("stuck");
    expect(String(job.recursive?.plainReason || "").length).toBeGreaterThan(0);
    const names = readdirSync(reportDir);
    expect(names.filter((name) => name.endsWith(".json"))).toEqual([`${job.id}.json`]);
    expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
    const report = JSON.parse(readFileSync(join(reportDir, `${job.id}.json`), "utf8")) as {
      public?: { status?: string; reason?: string; plainReason?: string };
    };
    expect(report.public?.status).toBe("needs_you");
    expect(report.public?.reason).toBe("stuck");
    expect(String(report.public?.plainReason || "").length).toBeGreaterThan(0);
  });

  test("AC15: a recursive run triggers no push/deploy: remote refs unchanged", async () => {
    const before = sh(fx.repo, "git", ["ls-remote", fx.remote]);
    await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000 });
    expect(sh(fx.repo, "git", ["ls-remote", fx.remote])).toBe(before);
  });
});
