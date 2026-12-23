/**
 * Factory driver: a Floor moves on by itself between human decisions.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetBotsStoreForTests } from "../../src/bots";
import { upsertProjectFromInput } from "../../src/config";
import { createChat, getWorkspace } from "../../src/cursor";
import { _resetCursorJobsForTests, _setCursorJobDepsForTests } from "../../src/cursor_jobs";
import {
  _resetFactoryDriverForTests,
  driveFloor,
  floorWork,
  setFloorWorkspace,
  startFloorStep,
} from "../../src/factory/driver";
import { _resetFloorsForTests, getFloor, pauseFloor, resumeFloor } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { approveDanGate, createFactoryFloor } from "../../src/factory/lifecycle";
import { _resetProgressForTests } from "../../src/factory/progress";

const dan = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
let prompts: string[] = [];
let runError = "";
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

function setup() {
  const project = makeProject();
  stubRuns(new Map([[project.id, project.repo]]));
  const floor = createFactoryFloor({
    projectId: project.id,
    title: `Driver ${seq}`,
    brief: "A tiny app",
    actor: dan,
  });
  // Usage is unknown in tests; this is Dan's own override.
  approveDanGate({ floorId: floor.id, gate: "usage", actor: dan });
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
});

afterEach(() => {
  _setCursorJobDepsForTests(null);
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
    await until(() => stageOfFloor(floor.id) === "spec1");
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
  });
});
