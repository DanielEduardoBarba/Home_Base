/**
 * Home Base bots can see and run Factory Floors with the same actions as the
 * Floor page. Dan's approvals, sign-offs, usage override, settings and archive
 * stay out of reach, and every action is recorded as the bot.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import { upsertProjectFromInput } from "../../src/config";
import { createChat, getWorkspace } from "../../src/cursor";
import { _resetCursorJobsForTests, _setCursorJobDepsForTests, listCursorJobs } from "../../src/cursor_jobs";
import * as cursorSpending from "../../src/cursor_spending";
import { mapCursorSpending } from "../../src/cursor_spending";
import { _resetFactoryDriverForTests, floorWork } from "../../src/factory/driver";
import { getFloorAuditor, listFloorBots } from "../../src/factory/bots";
import { _resetFloorsForTests, getFloor } from "../../src/factory/floors";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor } from "../../src/factory/lifecycle";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests, readEntries } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { buildHomebaseTools, buildMcpTools } from "../../src/homebase_tools";
import * as usageStats from "../../src/usage_stats";

const dirs: string[] = [];
const spies: Array<{ mockRestore: () => void }> = [];
let prompts: string[] = [];
let runError = "";
let seq = 0;

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), "hb-botfactory-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
  const id = `bf-${Date.now()}-${++seq}`;
  upsertProjectFromInput({ path: dir, id, name: id });
  return { id, dir };
}

function stubRuns(projects: Map<string, string>) {
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (projects.has(id) ? { path: projects.get(id)! } : undefined),
    createChat: createChat as never,
    workspace: getWorkspace as never,
    runner: async (projectId, opts) => {
      prompts.push(opts.prompt);
      const tab = getWorkspace(projectId).tabs.find((t) => t.id === opts.chatId);
      tab?.messages.push({ id: `a-${++seq}`, role: "assistant", text: "Did the step.", at: Date.now() });
      opts.onStarted?.();
    },
    validateModel: async () => {},
    lastRunError: () => runError || undefined,
    modelIds: async () => ["composer-2.5"],
  });
}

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

async function until(check: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error("timed out waiting for the Floor to move");
}

const READS = [
  "homebase_factory_floor_list",
  "homebase_factory_floor_get",
  "homebase_factory_floor_view",
  "homebase_factory_ledger_read",
  "homebase_factory_claims_read",
];
const WRITES = [
  "homebase_factory_floor_create",
  "homebase_factory_floor_start",
  "homebase_factory_floor_advance",
  "homebase_factory_floor_workspace",
  "homebase_factory_floor_pause",
  "homebase_factory_floor_resume",
];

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
  usageAt(5);
});

afterEach(() => {
  _setCursorJobDepsForTests(null);
  for (const s of spies.splice(0)) s.mockRestore();
  _setFactoryInstanceForTests(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Factory tools for Home Base bots", () => {
  test("bots get the Floor page reads and actions; nothing that decides for Dan", () => {
    const tools = buildHomebaseTools("hb-bot-factory-tools", false, {}, "cursor");
    for (const name of [...READS, ...WRITES]) expect(tools[name], name).toBeDefined();
    expect(tools.homebase_factory_claims_repair).toBeUndefined();
    for (const name of Object.keys(tools)) {
      expect(name).not.toMatch(/dan_gate|signoff|usage_override|archive|factory_.*settings/);
    }

    const ask = buildHomebaseTools("hb-bot-factory-tools", true, {}, "cursor");
    for (const name of READS) expect(ask[name], name).toBeDefined();
    for (const name of WRITES) expect(ask[name], name).toBeUndefined();

    const project = buildHomebaseTools("some-project", false, {}, "cursor");
    expect(Object.keys(project).some((n) => n.startsWith("homebase_factory_"))).toBe(false);
  });

  test("a Floor's own bots get no Factory write tools", async () => {
    const project = makeProject();
    const floor = createFactoryFloor({
      projectId: project.id,
      title: `Floor bots ${++seq}`,
      brief: "A tiny app",
      actor: { type: "human", id: "dan" },
    });
    const auditor = getFloorAuditor(floor.id);
    const floorBots = [...listFloorBots(floor.id), ...(auditor ? [auditor] : [])];
    expect(floorBots.some((b) => b.factoryRole === "floor_manager")).toBe(true);
    expect(auditor).toBeTruthy();
    for (const bot of floorBots) {
      const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
      for (const name of WRITES) expect(tools[name], `${bot.factoryRole} ${name}`).toBeUndefined();
    }
  });

  test("MCP keeps its own Factory tools and gains none of the bot ones", () => {
    const mcp = buildMcpTools();
    for (const name of WRITES.slice(3)) expect(mcp[name], name).toBeUndefined();
    expect(mcp.homebase_factory_floor_view).toBeUndefined();
    expect(mcp.homebase_factory_claims_repair).toBeDefined();
  });

  test("a bot creates, runs, pauses and resumes a Floor, and each action is recorded as that bot", async () => {
    const bot = await createBot({ name: "Factory Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Bot floor ${seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    const botEntries = () => readEntries(floorId).filter((e) => e.actor.type === "bot");
    expect(botEntries().length).toBeGreaterThan(0);
    expect(botEntries().every((e) => e.actor.id === bot.id && e.actor.label === bot.name)).toBe(true);

    const listed = await call("homebase_factory_floor_list", {});
    expect(listed.floors.map((f: { id: string }) => f.id)).toContain(floorId);

    // A bot's Start runs one step and stops, like any step a bot starts. It cannot approve the brief.
    const state = () => floorWork(getFloor(floorId)!).state;
    const started = await call("homebase_factory_floor_start", { floorId });
    expect(started.needsYou).toBeDefined();
    await until(() => listCursorJobs(50).length === 1 && state() !== "running");
    const view = await call("homebase_factory_floor_view", { floorId });
    expect(view.work.jobId).toBe(listCursorJobs(50)[0]!.id);
    expect(view.pendingGates).toBeDefined();
    await Bun.sleep(200);
    expect(listCursorJobs(50).length).toBe(1);
    const stageAfter = getFloor(floorId)!.stage;
    // Continue after the finished brief step must not approve the brief or leave feasibility.
    const continued = await call("homebase_factory_floor_start", { floorId });
    expect(continued.status).toBe("continued");
    expect(getFloor(floorId)!.stage).toBe(stageAfter);
    expect(getFloor(floorId)!.stage).toBe("feasibility");
    expect(listCursorJobs(50).length).toBe(1);
    expect(readEntries(floorId).some((e) => e.kind === "signoff")).toBe(false);
    const advanced = await call("homebase_factory_floor_advance", { floorId, toStage: "spec1" });
    expect(advanced.status).toBe("waiting_on_dan");
    expect(getFloor(floorId)!.stage).not.toBe("spec1");
    expect(readEntries(floorId).some((e) => e.kind === "signoff")).toBe(false);
    expect(prompts.length).toBe(1);

    const paused = await call("homebase_factory_floor_pause", { floorId });
    expect(paused.paused).toBe(true);
    expect(getFloor(floorId)!.paused?.by).toMatchObject({ type: "bot", id: bot.id });

    const resumed = await call("homebase_factory_floor_resume", { floorId });
    expect(resumed.paused).toBe(false);
    const actions = readEntries(floorId).filter((e) => ["pause", "resume"].includes(String(e.data?.action)));
    expect(actions.map((e) => [e.data?.action, e.actor.type, e.actor.id])).toEqual([
      ["pause", "bot", bot.id],
      ["resume", "bot", bot.id],
    ]);
  }, 30_000);

  test("after a bot-started step finishes with no gate, a bot Advance carries the Floor on", async () => {
    const bot = await createBot({ name: "Advance Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Advance floor ${++seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    const dan = { type: "human" as const, id: "dan" };
    approveDanGate({ floorId, gate: "brief", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    approveDanGate({ floorId, gate: "spec", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("spec2");

    await call("homebase_factory_floor_start", { floorId });
    await until(() => listCursorJobs(50).length === 1 && floorWork(getFloor(floorId)!).state === "ready");
    expect(getFloor(floorId)!.stage).toBe("spec2");
    const jobsAfterStep = listCursorJobs(50).length;
    expect(jobsAfterStep).toBe(1);

    const advanced = await call("homebase_factory_floor_advance", { floorId });
    expect(advanced.status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("diamond1");
    expect(listCursorJobs(50).length).toBe(jobsAfterStep);
    const note = readEntries(floorId).find((e) => e.data?.action === "advance" && e.data?.to === "diamond1");
    expect(note?.actor).toMatchObject({ type: "bot", id: bot.id });
  }, 30_000);

  test("after a finished successful step with no gate, a bot Continue carries the Floor on", async () => {
    const bot = await createBot({ name: "Continue Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Continue floor ${++seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    const dan = { type: "human" as const, id: "dan" };
    approveDanGate({ floorId, gate: "brief", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    approveDanGate({ floorId, gate: "spec", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("spec2");

    await call("homebase_factory_floor_start", { floorId });
    await until(() => listCursorJobs(50).length === 1 && floorWork(getFloor(floorId)!).state === "ready");
    expect(getFloor(floorId)!.stage).toBe("spec2");

    const continued = await call("homebase_factory_floor_start", { floorId });
    expect(continued.status).toBe("continued");
    await until(() => getFloor(floorId)!.stage === "diamond1" && listCursorJobs(50).length === 2);
    expect(getFloor(floorId)!.stage).toBe("diamond1");
    expect(listCursorJobs(50).length).toBe(2);
  }, 30_000);

  test("human Dan Advance still works after a finished successful step", async () => {
    const bot = await createBot({ name: "Dan Advance Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Dan advance floor ${++seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    const dan = { type: "human" as const, id: "dan" };
    approveDanGate({ floorId, gate: "brief", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    approveDanGate({ floorId, gate: "spec", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("spec2");

    await call("homebase_factory_floor_start", { floorId });
    await until(() => listCursorJobs(50).length === 1 && floorWork(getFloor(floorId)!).state === "ready");
    expect(getFloor(floorId)!.stage).toBe("spec2");

    const human = advanceFactoryFloor({ floorId, actor: dan });
    expect(human.status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("diamond1");
  }, 30_000);

  test("after that same finished step, a bot Pause then Resume is refused", async () => {
    const bot = await createBot({ name: "Resume Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Resume floor ${++seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    const dan = { type: "human" as const, id: "dan" };
    approveDanGate({ floorId, gate: "brief", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    approveDanGate({ floorId, gate: "spec", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("spec2");

    await call("homebase_factory_floor_start", { floorId });
    await until(() => listCursorJobs(50).length === 1 && floorWork(getFloor(floorId)!).state === "ready");
    expect(getFloor(floorId)!.stage).toBe("spec2");
    const jobsAfterStep = listCursorJobs(50).length;
    expect(jobsAfterStep).toBe(1);

    const paused = await call("homebase_factory_floor_pause", { floorId });
    expect(paused.paused).toBe(true);
    await expect(call("homebase_factory_floor_resume", { floorId })).rejects.toThrow(/does not carry the Floor on/);
    expect(getFloor(floorId)!.paused).toBeTruthy();
    expect(getFloor(floorId)!.stage).toBe("spec2");
    expect(listCursorJobs(50).length).toBe(jobsAfterStep);
    await Bun.sleep(200);
    expect(getFloor(floorId)!.stage).toBe("spec2");
    expect(listCursorJobs(50).length).toBe(jobsAfterStep);
  }, 30_000);

  test("on spec2 with no job, a bot Advance stays on spec2", async () => {
    const bot = await createBot({ name: "Skip Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Skip floor ${++seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    const dan = { type: "human" as const, id: "dan" };
    approveDanGate({ floorId, gate: "brief", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    approveDanGate({ floorId, gate: "spec", actor: dan });
    expect(advanceFactoryFloor({ floorId, actor: dan }).status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("spec2");
    expect(listCursorJobs(50).length).toBe(0);

    await expect(call("homebase_factory_floor_advance", { floorId })).rejects.toThrow(/does not skip/);
    expect(getFloor(floorId)!.stage).toBe("spec2");
    expect(listCursorJobs(50).length).toBe(0);

    // A waiting gate still answers waiting_on_dan, and Dan can still Advance spec2.
    const fresh = await call("homebase_factory_floor_create", {
      projectId: makeProject().id,
      title: `Gate floor ${++seq}`,
      brief: "A tiny app",
    });
    const waiting = await call("homebase_factory_floor_advance", { floorId: fresh.floor.id });
    expect(waiting.status).toBe("waiting_on_dan");
    expect(getFloor(fresh.floor.id)!.stage).toBe("feasibility");

    const human = advanceFactoryFloor({ floorId, actor: dan });
    expect(human.status).toBe("advanced");
    expect(getFloor(floorId)!.stage).toBe("diamond1");
  });

  test("a bot can still Retry a failed current step", async () => {
    const bot = await createBot({ name: "Retry Bot" });
    const project = makeProject();
    stubRuns(new Map([[project.id, project.dir]]));
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;

    const created = await call("homebase_factory_floor_create", {
      projectId: project.id,
      title: `Retry floor ${++seq}`,
      brief: "A tiny app",
    });
    const floorId = created.floor.id as string;
    runError = "model exploded";
    await call("homebase_factory_floor_start", { floorId });
    await until(() => floorWork(getFloor(floorId)!).state === "failed");
    expect(getFloor(floorId)!.stage).toBe("feasibility");

    runError = "";
    const retried = await call("homebase_factory_floor_start", { floorId });
    expect(retried.status).toBe("started");
    await until(() => listCursorJobs(50).length === 2 && floorWork(getFloor(floorId)!).state !== "running");
    expect(getFloor(floorId)!.stage).toBe("feasibility");
  }, 30_000);

  test("a bot picks the project folder with the Floor page's checks", async () => {
    const bot = await createBot({ name: "Folder Bot" });
    const project = makeProject();
    const tools = buildHomebaseTools(bot.projectId, false, {}, "cursor");
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools[name]!.execute(args)) as Record<string, any>;
    const created = await call("homebase_factory_floor_create", { title: `Folder floor ${++seq}`, brief: "x" });
    const floorId = created.floor.id as string;
    expect(floorWork(getFloor(floorId)!).state).toBe("no_workspace");

    const chosen = await call("homebase_factory_floor_workspace", { floorId, projectId: project.id });
    expect(chosen.floor.workspaceProjectId).toBe(project.id);
    const note = readEntries(floorId).find((e) => e.data?.action === "workspace");
    expect(note?.actor).toMatchObject({ type: "bot", id: bot.id });

    await expect(
      call("homebase_factory_floor_workspace", { floorId, projectId: bot.projectId }),
    ).rejects.toThrow();
  });
});
