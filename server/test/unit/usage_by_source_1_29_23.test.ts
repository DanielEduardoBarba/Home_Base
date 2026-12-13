/**
 * 1.29.23 — AI usage by source (cursor|grok|other|unknown).
 * Each case fails on 274101c and passes after the fix.
 * Real temp repos; no mocks of code under test; no expect(true)/skips.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  _setAgentFactoryForTests,
  createChat,
  getLastCursorRunError,
  getWorkspace,
  purgeProjectWorkspace,
  startCursorRun,
} from "../../src/cursor";
import {
  _forgetInMemoryJobsForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  getCursorJob,
  recordCursorJobUsage,
  startCursorJob,
} from "../../src/cursor_jobs";
import {
  aggregateJobsUsageBySource,
  emptyUsageBySource,
  mapUsageModel,
  normalizeUsageSource,
  parseStoredJobUsage,
  usageDayKey,
  usageFromCliResult,
  type CursorJobUsage,
  type UsageBySource,
} from "../../src/cursor_job_usage";

const NO_DATA_SOURCE_YET = "no data source yet";

function bagSum(bag: UsageBySource): number {
  return bag.cursor + bag.grok + bag.other + bag.unknown;
}
import { addFactoryBot } from "../../src/factory/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import * as usageStats from "../../src/usage_stats";
import { cursorUsageGet } from "../../src/usage_stats";
import type { UsageOverviewFn } from "../../src/usage_stats";
import * as cursorSpending from "../../src/cursor_spending";
import { mapCursorSpending } from "../../src/cursor_spending";
import {
  DEFAULT_USAGE_PAUSE_PERCENT,
  saveUsagePausePercent,
  usagePauseSettingsPath,
} from "../../src/factory/usage_pause";

const PASSWORD = "Usage-by-source-ok-1!";
const actor = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const overviewSpies: Array<ReturnType<typeof spyOn>> = [];
const peekSpies: Array<ReturnType<typeof spyOn>> = [];

beforeEach(() => {
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  _resetCursorJobsForTests();
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
  for (const s of overviewSpies.splice(0)) s.mockRestore();
  for (const s of peekSpies.splice(0)) s.mockRestore();
  peekSpies.push(
    spyOn(cursorSpending, "peekCursorSpendingCache").mockReturnValue(null),
  );
  process.env.CURSOR_API_KEY = "test-key-not-sent";
});

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  _setFactoryInstanceForTests(null);
  for (const s of overviewSpies.splice(0)) s.mockRestore();
  for (const s of peekSpies.splice(0)) s.mockRestore();
  setSystemTime();
  delete process.env.CURSOR_API_KEY;
  for (const dir of dirs.splice(0)) {
    try {
      purgeProjectWorkspace(dir);
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-ubs-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "usage by source\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
}

function armRunner(repo: string, projectId: string, waitResult: Record<string, unknown>): void {
  _setAgentFactoryForTests(async () => ({
    agent: {
      agentId: "agent-ubs",
      send: async () => ({
        id: "run-ubs",
        stream: async function* () {},
        wait: async () => waitResult,
        cancel: async () => undefined,
      }),
    },
  }));
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === projectId ? { path: repo } : undefined),
    createChat: createChat as never,
    workspace: getWorkspace as never,
    runner: startCursorRun,
    validateModel: async () => {},
    lastRunError: getLastCursorRunError,
    modelIds: async () => ["composer-2.5"],
  });
}

describe("1. job records source + model; unknown never dropped or defaulted to cursor", () => {
  test("normalizeUsageSource maps only cursor|grok|other; else unknown", () => {
    expect(normalizeUsageSource("cursor")).toBe("cursor");
    expect(normalizeUsageSource("GROK")).toBe("grok");
    expect(normalizeUsageSource("other")).toBe("other");
    expect(normalizeUsageSource("unknown")).toBe("unknown");
    expect(normalizeUsageSource(undefined)).toBe("unknown");
    expect(normalizeUsageSource(null)).toBe("unknown");
    expect(normalizeUsageSource("")).toBe("unknown");
    expect(normalizeUsageSource("web")).toBe("unknown");
    expect(normalizeUsageSource("mcp")).toBe("unknown");
  });

  test("CLI usage without source stays unknown (never invents cursor)", () => {
    const u = usageFromCliResult({
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      model: { id: "composer-2.5" },
    });
    expect(u.source).toBe("unknown");
    expect(u.model).toBe("composer-2.5");
    expect(u.totalTokens).toBe(3);
  });

  test("explicit garbage source stores unknown; cursor opt applies when usage omits source", () => {
    expect(
      usageFromCliResult(
        { usage: { inputTokens: 1, totalTokens: 1, source: "nope" }, model: "m" },
        "m",
        { source: "cursor" },
      ).source,
    ).toBe("unknown");
    expect(
      usageFromCliResult(
        { usage: { inputTokens: 1, totalTokens: 1 }, model: "m" },
        "m",
        { source: "cursor" },
      ).source,
    ).toBe("cursor");
    expect(
      usageFromCliResult(
        { usage: { inputTokens: 1, totalTokens: 1, source: "grok" }, model: "m" },
        "m",
        { source: "cursor" },
      ).source,
    ).toBe("grok");
  });

  test("a real Cursor job run stores source cursor + model", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Src", idea: "record source", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    armRunner(repo, bot.projectId, {
      status: "finished",
      result: "done",
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      model: { id: "composer-2.5" },
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "done",
      model: "composer-2.5",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(job.usage).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      totalTokens: 7,
      model: "composer-2.5",
      source: "cursor",
    });
  });
});

describe("2. Floor totals by source per job / run / day; parts sum to total", () => {
  test("aggregateJobsUsageBySource rolls up bySource, byRun, byDay", () => {
    setSystemTime(new Date("2026-06-01T12:00:00.000Z"));
    const t0 = Date.now();
    setSystemTime(new Date("2026-06-02T12:00:00.000Z"));
    const t1 = Date.now();
    setSystemTime();

    const agg = aggregateJobsUsageBySource([
      {
        id: "j1",
        startedAt: t0,
        finishedAt: t0,
        usage: {
          inputTokens: 10,
          outputTokens: 0,
          totalTokens: 40,
          model: "composer-2.5",
          source: "cursor",
        },
      },
      {
        id: "j2",
        startedAt: t0,
        finishedAt: t0,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 25,
          model: "grok-4",
          source: "grok",
        },
      },
      {
        id: "j3",
        startedAt: t1,
        finishedAt: t1,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 15,
          model: "claude",
          source: "other",
        },
      },
      {
        id: "j4",
        startedAt: t1,
        finishedAt: t1,
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 20,
          model: null,
          source: "unknown",
        },
      },
      {
        id: "j5",
        startedAt: t1,
        usage: {
          inputTokens: 1,
          outputTokens: null,
          totalTokens: null,
          model: "x",
          source: "cursor",
        },
      },
    ]);

    expect(agg.complete).toBe(false);
    expect(agg.totalTokens).toBe(100);
    expect(agg.bySource).toEqual({ cursor: 40, grok: 25, other: 15, unknown: 20 });
    expect(bagSum(agg.bySource)).toBe(agg.totalTokens);
    expect(agg.bySourceDisplay).toEqual({
      cursor: 40,
      grok: 25,
      other: 15,
      unknown: 20,
    });
    expect(agg.byRun).toHaveLength(4);
    expect(agg.jobs).toHaveLength(4);
    expect(agg.byRun.every((r) => bagSum(r.bySource) === r.totalTokens)).toBe(true);
    // byRun is derived from jobs (same ids / totals / days).
    expect(agg.byRun.map((r) => r.id)).toEqual(agg.jobs.map((j) => j.id));
    expect(agg.byRun.map((r) => r.totalTokens)).toEqual(agg.jobs.map((j) => j.totalTokens));
    expect(agg.byDay).toHaveLength(2);
    expect(agg.byDay.every((d) => bagSum(d.bySource) === d.totalTokens)).toBe(true);
    const daySums = agg.byDay.reduce((n, d) => n + d.totalTokens, 0);
    expect(daySums).toBe(100);
    expect(agg.jobs.every((j) => typeof j.source === "string")).toBe(true);
  });

  test("usageDayKey uses local midnight; 19:30 ET stays on the local day", () => {
    // bun test defaults to UTC; pin the server's seat TZ for this case.
    const prevTz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      // Build wall times before setSystemTime (fake clock zeroes the offset).
      const lateLocal = new Date(2026, 0, 15, 23, 59, 0, 0).getTime();
      const earlyLocal = new Date(2026, 0, 16, 0, 1, 0, 0).getTime();
      // 19:30 ET on 2026-01-15 (EST, UTC-5) == 00:30 UTC on the 16th.
      const eveningEt = Date.UTC(2026, 0, 16, 0, 30, 0);

      setSystemTime(lateLocal);
      const late = Date.now();
      setSystemTime(earlyLocal);
      const early = Date.now();
      setSystemTime(eveningEt);
      const evening = Date.now();
      setSystemTime();

      expect(late).toBe(lateLocal);
      expect(early).toBe(earlyLocal);
      expect(evening).toBe(eveningEt);
      expect(usageDayKey(late)).toBe("2026-01-15");
      expect(usageDayKey(early)).toBe("2026-01-16");
      expect(usageDayKey(late)).not.toBe(usageDayKey(early));
      // 19:30 ET stays on the 15th; UTC ISO day has already flipped.
      expect(usageDayKey(evening)).toBe("2026-01-15");
      expect(new Date(evening).toISOString().slice(0, 10)).toBe("2026-01-16");

      const agg = aggregateJobsUsageBySource([
        {
          id: "late",
          startedAt: late,
          finishedAt: late,
          usage: {
            inputTokens: 1,
            outputTokens: 0,
            totalTokens: 1,
            model: "m",
            source: "cursor",
          },
        },
        {
          id: "early",
          startedAt: early,
          finishedAt: early,
          usage: {
            inputTokens: 1,
            outputTokens: 0,
            totalTokens: 1,
            model: "m",
            source: "cursor",
          },
        },
      ]);
      expect(agg.byDay).toHaveLength(2);
      expect(agg.byDay.map((d) => d.day)).toEqual(["2026-01-15", "2026-01-16"]);
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
      setSystemTime();
    }
  });

  test("Floor GET returns bySource that sums to totalTokens", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Totals", idea: "by source", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    armRunner(repo, bot.projectId, {
      status: "finished",
      result: "done",
      usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
      model: { id: "composer-2.5" },
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "done",
      model: "composer-2.5",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    // Inject a second usage row from another source onto a sibling job via record path.
    const grokUsage: CursorJobUsage = {
      inputTokens: 3,
      outputTokens: 1,
      totalTokens: 4,
      model: "grok-4",
      source: "grok",
    };
    armRunner(repo, bot.projectId, {
      status: "finished",
      result: "done",
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4, source: "grok" },
      model: { id: "grok-4" },
    });
    const job2 = await startCursorJob({
      projectId: bot.projectId,
      prompt: "grok lane",
      model: "grok-4",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    // usage.source on CLI wins over runner default → grok
    expect(job2.usage?.source).toBe("grok");
    expect(job.usage?.source).toBe("cursor");
    void grokUsage;

    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const res = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jobUsage: {
        totalTokens: number;
        bySource: Record<string, number>;
        bySourceDisplay: Record<string, number | string>;
        byRun: unknown[];
        byDay: unknown[];
      };
    };
    expect(body.jobUsage.totalTokens).toBe(14);
    expect(body.jobUsage.bySource).toEqual({
      cursor: 10,
      grok: 4,
      other: 0,
      unknown: 0,
    });
    expect(bagSum(body.jobUsage.bySource as UsageBySource)).toBe(14);
    // grok has data → number; other still has no producer and 0 → label.
    expect(body.jobUsage.bySourceDisplay).toEqual({
      cursor: 10,
      grok: 4,
      other: NO_DATA_SOURCE_YET,
      unknown: 0,
    });
    expect(body.jobUsage.byRun).toHaveLength(2);
    expect(body.jobUsage.byDay.length).toBeGreaterThanOrEqual(1);
  });
});

describe("3. Failed/missing usage fetch => UNKNOWN; usage survives restart", () => {
  test("cursorUsageGet failure is UNKNOWN not 0", async () => {
    overviewSpies.push(
      spyOn(usageStats, "usageOverview").mockImplementation(async () => {
        throw new Error("upstream down");
      }),
    );
    for (const s of peekSpies.splice(0)) s.mockRestore();
    peekSpies.push(
      spyOn(cursorSpending, "peekCursorSpendingCache").mockReturnValue(null),
    );
    const got = await cursorUsageGet({ refresh: true });
    expect(got).toEqual({ status: "UNKNOWN", reason: "upstream down" });
    expect(JSON.stringify(got)).not.toMatch(/"percent"\s*:\s*0/);
  });

  test("job usage with source survives in-memory forget (disk reload)", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Persist", idea: "survive", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    armRunner(repo, bot.projectId, {
      status: "finished",
      result: "done",
      usage: { inputTokens: 9, outputTokens: 1, totalTokens: 10 },
      model: { id: "composer-2.5" },
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "persist me",
      model: "composer-2.5",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(job.usage?.source).toBe("cursor");
    _forgetInMemoryJobsForTests();
    const reloaded = getCursorJob(job.id);
    expect(reloaded?.usage).toEqual({
      inputTokens: 9,
      outputTokens: 1,
      totalTokens: 10,
      model: "composer-2.5",
      source: "cursor",
    });
    expect(parseStoredJobUsage({ totalTokens: 3, model: "m" })?.source).toBe("unknown");
  });
});

describe("4. empty bySource helper + pending producer display", () => {
  test("emptyUsageBySource starts at zeros; pending lanes show no data source yet", () => {
    expect(emptyUsageBySource()).toEqual({ cursor: 0, grok: 0, other: 0, unknown: 0 });
    const emptyAgg = aggregateJobsUsageBySource([]);
    expect(emptyAgg.bySourceDisplay).toEqual({
      cursor: 0,
      grok: NO_DATA_SOURCE_YET,
      other: NO_DATA_SOURCE_YET,
      unknown: 0,
    });
    const cursorOnly = aggregateJobsUsageBySource([
      {
        id: "c",
        startedAt: 1,
        finishedAt: 1,
        usage: {
          inputTokens: 1,
          outputTokens: 0,
          totalTokens: 5,
          model: "m",
          source: "cursor",
        },
      },
    ]);
    expect(cursorOnly.bySourceDisplay).toEqual({
      cursor: 5,
      grok: NO_DATA_SOURCE_YET,
      other: NO_DATA_SOURCE_YET,
      unknown: 0,
    });
  });

  test("overTokenCap rows and modelId object/string edge paths", () => {
    const withCap = aggregateJobsUsageBySource([
      {
        id: "cap",
        startedAt: 1,
        finishedAt: 1,
        overTokenCap: true,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          model: "m",
          source: "other",
        },
      },
    ]);
    expect(withCap.overCap).toEqual([{ id: "cap", totalTokens: 2 }]);
    expect(withCap.jobs[0]?.overTokenCap).toBe(true);
    expect(withCap.bySourceDisplay.other).toBe(2);
    expect(withCap.bySourceDisplay.grok).toBe(NO_DATA_SOURCE_YET);
    expect(usageFromCliResult({ model: "  " }).model).toBeNull();
    expect(usageFromCliResult({ model: { id: "  " } }).model).toBeNull();
    expect(usageFromCliResult({ model: { id: "x" } }, "y").model).toBe("x");
    expect(usageFromCliResult(null).source).toBe("unknown");
    expect(finiteTokenViaParse(-1)).toBeNull();
    expect(mapUsageModel("default", null)).toBe("auto");
    expect(mapUsageModel("default", "auto")).toBe("auto");
    expect(mapUsageModel("default", "composer-2.5")).toBe("composer-2.5");
    expect(mapUsageModel(null, "")).toBeNull();
  });
});

function finiteTokenViaParse(n: number): number | null {
  return parseStoredJobUsage({ inputTokens: n, source: "cursor" })?.inputTokens ?? null;
}

describe("5. throwaway mock Factory pipeline in a temp dir", () => {
  test("tiny app + one Floor job reports tokens by source", async () => {
    const started = Date.now();
    const root = mkdtempSync(join(tmpdir(), "hb-ubs-mock-"));
    dirs.push(root);
    const appDir = join(root, "app");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "add.ts"),
      "export function add(a: number, b: number): number { return a + b; }\n",
    );
    writeFileSync(
      join(appDir, "add.test.ts"),
      `import { expect, test } from "bun:test";\nimport { add } from "./add";\ntest("add", () => expect(add(2, 3)).toBe(5));\n`,
    );
    // Prove the tiny app (not Home Base) — real bun test in the throwaway dir.
    // bun prints the summary on stderr; exit 0 is the pass contract.
    execFileSync("bun", ["test", "add.test.ts"], { cwd: appDir, stdio: "pipe" });

    const repo = initRepo();
    const brief = "throwaway usage-by-source mock";
    const floor = createFloor({ name: "MockFloor", idea: brief, createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "MockDev" });
    armRunner(repo, bot.projectId, {
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
      model: { id: "composer-2.5" },
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: brief,
      model: "composer-2.5",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    const elapsedMs = Date.now() - started;
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const res = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    const body = (await res.json()) as {
      jobUsage: {
        totalTokens: number;
        bySource: Record<string, number>;
        bySourceDisplay: Record<string, number | string>;
      };
      floor: { idea: string };
    };
    const report = {
      jobId: job.id,
      brief: body.floor.idea,
      tokensBySource: body.jobUsage.bySource,
      totalTokens: body.jobUsage.totalTokens,
      elapsedMs,
      tinyApp: readFileSync(join(appDir, "add.ts"), "utf8").includes("add"),
    };
    // Surface for the job summary (stdout).
    console.log("USAGE_BY_SOURCE_MOCK", JSON.stringify(report));
    expect(report.jobId).toBeTruthy();
    expect(report.brief).toBe(brief);
    expect(report.tokensBySource).toEqual({
      cursor: 20,
      grok: 0,
      other: 0,
      unknown: 0,
    });
    expect(body.jobUsage.bySourceDisplay).toEqual({
      cursor: 20,
      grok: NO_DATA_SOURCE_YET,
      other: NO_DATA_SOURCE_YET,
      unknown: 0,
    });
    expect(report.totalTokens).toBe(20);
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(report.tinyApp).toBe(true);
    // Nothing kept under the Home Base repo — only temp dirs.
    expect(root.startsWith(tmpdir())).toBe(true);
  });
});

describe("recordCursorJobUsage preserves source on merge", () => {
  test("recording grok then unknown keeps grok", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Merge", idea: "merge source", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    armRunner(repo, bot.projectId, {
      status: "finished",
      result: "done",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, source: "grok" },
      model: { id: "grok-4" },
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "merge",
      model: "grok-4",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(job.usage?.source).toBe("grok");
    const merged = recordCursorJobUsage(job.id, {
      inputTokens: 1,
      outputTokens: 0,
      totalTokens: 1,
      model: "grok-4",
      source: "unknown",
    });
    expect(merged?.source).toBe("grok");
    expect(merged?.totalTokens).toBe(3);
  });
});

describe("GET floor view usageStartGated", () => {
  function setUsageOverview(fn: UsageOverviewFn | null) {
    for (const s of overviewSpies.splice(0)) s.mockRestore();
    if (!fn) return;
    overviewSpies.push(spyOn(usageStats, "usageOverview").mockImplementation(fn));
  }

  function stubUsagePercent(autoPercentUsed: number) {
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: { planUsage: { autoPercentUsed, apiPercentUsed: 1 } },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
  }

  function resetUsagePauseFile() {
    const path = usagePauseSettingsPath();
    try {
      rmSync(path, { recursive: true, force: true });
    } catch {
      /* missing ok */
    }
  }

  afterEach(() => {
    resetUsagePauseFile();
  });

  test("usageStartGated true when usage at/over pause line", async () => {
    resetUsagePauseFile();
    saveUsagePausePercent(DEFAULT_USAGE_PAUSE_PERCENT);
    stubUsagePercent(DEFAULT_USAGE_PAUSE_PERCENT);
    const floor = createFloor({
      name: "Gated",
      idea: "show override when gated",
      createdBy: actor,
    });
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const res = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { usageStartGated?: boolean; usageOverride?: boolean };
    expect(body.usageStartGated).toBe(true);
    expect(body.usageOverride).toBe(false);
  });

  test("usageStartGated false when usage under pause line", async () => {
    resetUsagePauseFile();
    saveUsagePausePercent(DEFAULT_USAGE_PAUSE_PERCENT);
    stubUsagePercent(5);
    const floor = createFloor({
      name: "Open",
      idea: "hide override when not gated",
      createdBy: actor,
    });
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const res = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { usageStartGated?: boolean; usageOverride?: boolean };
    expect(body.usageStartGated).toBe(false);
    expect(body.usageOverride).toBe(false);
  });
});
