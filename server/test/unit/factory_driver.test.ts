/**
 * Factory driver: a Floor moves on by itself between human decisions.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { _resetBotsStoreForTests } from "../../src/bots";
import { upsertProjectFromInput } from "../../src/config";
import { createChat, getWorkspace } from "../../src/cursor";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  listCursorJobs,
  recordCursorJobUsage,
} from "../../src/cursor_jobs";
import {
  _resetFactoryDriverForTests,
  driveFloor,
  floorWork,
  setFloorWorkspace,
  startFloorStep,
} from "../../src/factory/driver";
import { advanceFactoryFloor, hasUsageOverride, startFactoryFloor } from "../../src/factory/lifecycle";
import { _replaceFloorRecord, _resetFloorsForTests, getFloor, pauseFloor, resumeFloor } from "../../src/factory/floors";
import { mapCursorSpending } from "../../src/cursor_spending";
import * as usageStats from "../../src/usage_stats";
import * as cursorSpending from "../../src/cursor_spending";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { approveDanGate, createFactoryFloor } from "../../src/factory/lifecycle";
import { applySettingsPatch } from "../../src/factory/settings";
import { _resetProgressForTests } from "../../src/factory/progress";

const dan = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
let prompts: string[] = [];
let runError = "";
let tokensPerJob = 0;
/** What a review job leaves as its report, given the run code from its prompt. null = no report. */
let reviewReport: (run: string) => string | null = (run) => `# Review\n\nVerdict: PASS (run ${run})\n`;
let seq = 0;

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-driver-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
  return dir;
}

function makeProject() {
  const id = `drv-${Date.now()}-${++seq}`;
  const repo = makeRepo();
  upsertProjectFromInput({ path: repo, id, name: id });
  return { id, repo };
}

/** Each run records its prompt and replies, so the job finishes as done. */
function stubRuns(projects: Map<string, string>) {
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (projects.has(id) ? { path: projects.get(id)! } : undefined),
    createChat: createChat as never,
    workspace: getWorkspace as never,
    runner: async (projectId, opts) => {
      prompts.push(opts.prompt);
      const job = listCursorJobs(50).find((j) => j.chatId === opts.chatId);
      if (tokensPerJob && job) {
        recordCursorJobUsage(job.id, {
          inputTokens: tokensPerJob,
          outputTokens: 0,
          totalTokens: tokensPerJob,
          model: null,
          source: "cursor",
        });
      }
      const review = /line of (docs\/factory\/\S+\.md) must be exactly "Verdict: PASS \(run ([0-9a-f]+)\)"/.exec(opts.prompt);
      const report = review ? reviewReport(review[2]!) : null;
      if (review && report !== null) {
        const file = join(projects.get(projectId)!, review[1]!);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, report);
      }
      const tab = getWorkspace(projectId).tabs.find((t) => t.id === opts.chatId);
      tab?.messages.push({ id: `a-${++seq}`, role: "assistant", text: "Did the step.", at: Date.now() });
      opts.onStarted?.();
    },
    validateModel: async () => {},
    lastRunError: () => runError || undefined,
    modelIds: async () => ["composer-2.5"],
  });
}

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for the Floor to move");
}

const spies: Array<{ mockRestore: () => void }> = [];

/** Cursor plan usage as the Floor's pause line sees it. */
function usageAt(percent: number) {
  for (const s of spies.splice(0)) s.mockRestore();
  spies.push(spyOn(cursorSpending, "peekCursorSpendingCache").mockReturnValue(null));
  spies.push(
    spyOn(usageStats, "usageOverview").mockImplementation(async () => ({
      spending: mapCursorSpending({
        period: { planUsage: { autoPercentUsed: percent, apiPercentUsed: 1 } },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    })),
  );
}

function setup() {
  const project = makeProject();
  stubRuns(new Map([[project.id, project.repo]]));
  const floor = createFactoryFloor({
    projectId: project.id,
    title: `Driver ${seq}`,
    brief: "A tiny app",
    actor: dan,
  });
  return { floor, project };
}

const stageOfFloor = (id: string) => getFloor(id)!.stage;
const stateOfFloor = (id: string) => floorWork(getFloor(id)!).state;

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  _resetFactoryDriverForTests();
  _setFactoryInstanceForTests(false);
  prompts = [];
  runError = "";
  tokensPerJob = 0;
  reviewReport = (run) => `# Review\n\nVerdict: PASS (run ${run})\n`;
  usageAt(5);
});

afterEach(() => {
  _setCursorJobDepsForTests(null);
  for (const s of spies.splice(0)) s.mockRestore();
  _setFactoryInstanceForTests(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("factory driver", () => {
  test("approving the brief starts work and runs on until the next approval", async () => {
    const { floor } = setup();
    expect(stateOfFloor(floor.id)).toBe("ready");

    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    await driveFloor(floor.id, "approve", dan);
    await until(() => stageOfFloor(floor.id) === "spec1" && stateOfFloor(floor.id) === "waiting_you");

    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("docs/factory/feasibility.md");
    expect(prompts[1]).toContain("docs/factory/spec.md");

    // Nothing more happens until Dan approves the spec.
    await Bun.sleep(300);
    expect(stageOfFloor(floor.id)).toBe("spec1");
    expect(prompts).toHaveLength(2);

    approveDanGate({ floorId: floor.id, gate: "spec", actor: dan });
    await driveFloor(floor.id, "approve", dan);
    await until(() => stageOfFloor(floor.id) === "diamond1" && stateOfFloor(floor.id) === "waiting_you");
  }, 30_000);

  test("floor work names the step job chat so the Floor page can open it", async () => {
    const { floor, project } = setup();
    expect(floorWork(getFloor(floor.id)!).projectId).toBe(project.id);
    expect(floorWork(getFloor(floor.id)!).chatId).toBeUndefined();

    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    await startFloorStep(floor.id, dan);
    await until(() => Boolean(floorWork(getFloor(floor.id)!).jobId));
    const work = floorWork(getFloor(floor.id)!);
    const job = listCursorJobs(50).find((j) => j.id === work.jobId);
    expect(job).toBeTruthy();
    expect(work.projectId).toBe(project.id);
    expect(work.chatId).toBe(job!.chatId);
    expect(work.jobId).toBe(job!.id);
  }, 30_000);

  test("a failed step stays put until Dan retries", async () => {
    const { floor } = setup();
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    runError = "model exploded";
    await startFloorStep(floor.id, dan);
    await until(() => stateOfFloor(floor.id) === "failed");
    expect(floorWork(getFloor(floor.id)!).error).toContain("model exploded");

    await driveFloor(floor.id, "resume", dan);
    await driveFloor(floor.id, "approve", dan);
    expect(prompts).toHaveLength(1);

    runError = "";
    await startFloorStep(floor.id, dan);
    await until(() => stageOfFloor(floor.id) === "spec1" && stateOfFloor(floor.id) === "waiting_you");
  }, 30_000);

  test("pause stops the chain and resume picks it up", async () => {
    const { floor } = setup();
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    pauseFloor(floor.id, dan);
    await driveFloor(floor.id, "approve", dan);
    expect(prompts).toHaveLength(0);

    resumeFloor(floor.id, dan);
    // Resume never starts a Floor that had not started.
    await driveFloor(floor.id, "resume", dan);
    expect(prompts).toHaveLength(0);
    await startFloorStep(floor.id, dan);
    await until(() => stageOfFloor(floor.id) === "spec1" && stateOfFloor(floor.id) === "waiting_you");
  }, 30_000);

  test("a usage override covers one step only", async () => {
    const { floor } = setup();
    usageAt(99);
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    approveDanGate({ floorId: floor.id, gate: "usage", actor: dan });
    await driveFloor(floor.id, "approve", dan);
    await until(() => stageOfFloor(floor.id) === "spec1");
    await Bun.sleep(300);

    expect(prompts).toHaveLength(1);
    expect(hasUsageOverride(floor.id)).toBe(false);
    expect(stateOfFloor(floor.id)).toBe("ready");
    // Dan can allow the next step, again only that one.
    approveDanGate({ floorId: floor.id, gate: "usage", actor: dan });
    await driveFloor(floor.id, "approve", dan);
    await until(() => prompts.length === 2 && stateOfFloor(floor.id) !== "running");
  }, 30_000);

  test("a step started over MCP does not carry on by itself", async () => {
    const { floor } = setup();
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    await startFactoryFloor({ floorId: floor.id, actor: { type: "system", id: "mcp" } });
    await until(() => stateOfFloor(floor.id) === "ready" && prompts.length === 1);
    await Bun.sleep(500);
    expect(stageOfFloor(floor.id)).toBe("feasibility");
    expect(prompts).toHaveLength(1);

    await startFloorStep(floor.id, dan);
    await until(() => stageOfFloor(floor.id) === "spec1" && stateOfFloor(floor.id) === "waiting_you");
  }, 30_000);

  test("a job over the token cap stops until Dan continues", async () => {
    const { floor } = setup();
    applySettingsPatch(floor.id, { maxTokensPerJob: 1000 }, { actor: dan });
    tokensPerJob = 5000;
    approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
    await driveFloor(floor.id, "approve", dan);
    await until(() => stateOfFloor(floor.id) === "ready" && prompts.length === 1);
    await driveFloor(floor.id, "resume", dan);
    await Bun.sleep(300);
    expect(prompts).toHaveLength(1);
    expect(floorWork(getFloor(floor.id)!).note).toContain("over your cap of 1,000");

    tokensPerJob = 100;
    await startFloorStep(floor.id, dan);
    await until(() => stageOfFloor(floor.id) === "spec1" && stateOfFloor(floor.id) === "waiting_you");
  }, 30_000);

  test("a Floor without a folder says so, and can be given one", async () => {
    stubRuns(new Map());
    const floor = createFactoryFloor({ title: "No folder", brief: "A tiny app", actor: dan });
    expect(stateOfFloor(floor.id)).toBe("no_workspace");
    await driveFloor(floor.id, "approve", dan);
    expect(prompts).toHaveLength(0);

    const project = makeProject();
    setFloorWorkspace(floor.id, project.id, dan);
    expect(stateOfFloor(floor.id)).toBe("ready");
    expect(() => setFloorWorkspace(floor.id, "nope", dan)).toThrow("project not found");

    const botRepo = makeRepo();
    upsertProjectFromInput({ path: botRepo, id: "hb-bot-drvtest", name: "Bot" });
    expect(() => setFloorWorkspace(floor.id, "hb-bot-drvtest", dan)).toThrow("bot's own workspace");
  }, 30_000);
});

describe("factory driver: review verdicts", () => {
  /** A Floor parked at a review stage, as if every earlier step were done. */
  function atStage(stage: "qa" | "ui_judge" | "final_proving") {
    const { floor, project } = setup();
    _replaceFloorRecord({ ...getFloor(floor.id)!, stage });
    return { floor, project };
  }

  async function settle(id: string) {
    await until(() => stateOfFloor(id) !== "running");
    await Bun.sleep(300);
  }

  const cases: Array<[string, (run: string) => string | null, RegExp]> = [
    ["a failed verdict", (run) => `Verdict: FAIL (run ${run}): login is broken\n`, /failed: login is broken/],
    ["a missing report", () => null, /no readable report/],
    ["a report with no verdict line", () => "All good, I think.\n", /no clear verdict/],
    ["a hedged pass", (run) => `Verdict: PASS (run ${run}): except login\n`, /no clear verdict/],
    ["a pass that is not the last line", (run) => `Verdict: PASS (run ${run})\n\nLogin fails.\n`, /no clear verdict/],
    ["a pass left over from an earlier run", () => "Verdict: PASS (run 00000000)\n", /earlier run/],
  ];

  for (const stage of ["qa", "ui_judge", "final_proving"] as const) {
    for (const [name, report, why] of cases) {
      test(`${stage}: ${name} stops the Floor until Retry passes`, async () => {
        const { floor } = atStage(stage);
        reviewReport = report;
        await startFloorStep(floor.id, dan);
        await settle(floor.id);

        expect(stageOfFloor(floor.id)).toBe(stage);
        expect(stateOfFloor(floor.id)).toBe("failed");
        expect(floorWork(getFloor(floor.id)!).error).toMatch(why);
        // Neither the driver nor a manual advance gets past it.
        await driveFloor(floor.id, "approve", dan);
        await driveFloor(floor.id, "resume", dan);
        expect(advanceFactoryFloor({ floorId: floor.id, actor: dan }).status).toBe("refused");
        expect(stageOfFloor(floor.id)).toBe(stage);
        expect(prompts).toHaveLength(1);

        // Retry reruns the review, and a clear pass moves the Floor on.
        reviewReport = (run) => `Verdict: PASS (run ${run})\n`;
        await startFloorStep(floor.id, dan);
        // The chain then runs to the final sign-off; wait so nothing leaks into the next test.
        await until(() => stageOfFloor(floor.id) === "diamond2" && stateOfFloor(floor.id) === "waiting_you");
        expect(prompts[1]).toContain(`(${stage})`);
      }, 30_000);
    }

    test(`${stage}: cannot be left before the review has run`, () => {
      const { floor } = atStage(stage);
      const res = advanceFactoryFloor({ floorId: floor.id, actor: dan });
      expect(res.status).toBe("refused");
      expect(stageOfFloor(floor.id)).toBe(stage);
    });
  }
});
