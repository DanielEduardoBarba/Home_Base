/**
 * Change lanes: human Mini Diamond, file conflicts, and spec versions.
 */
import { execSync } from "node:child_process";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests } from "../../src/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { applySettingsPatch } from "../../src/factory/settings";
import {
  createChangeRequest,
  decideMiniDiamond,
  listChangeLanes,
  readSpecLedger,
  runPartialProving,
} from "../../src/factory_lanes";
import { _resetPhase5ForTests } from "../../src/factory_proving";

const actor = { type: "human" as const, id: "owner" };
const bot = { type: "bot" as const, id: "bot" };
const repo = join(import.meta.dir, "../../..");

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetPhase5ForTests();
  _setFactoryInstanceForTests(false);
});

function floor() {
  const created = createFloor({
    name: "Lane floor",
    idea: "a change after the lock",
    createdBy: actor,
    isDevcon1: true,
  });
  return applySettingsPatch(created.id, { changeLanesEnabled: true }, { actor });
}

function request(floorId: string, over: Record<string, unknown> = {}) {
  return createChangeRequest({
    floorId,
    actor,
    kind: "change",
    title: "Rename home",
    summary: "The home title changes and nothing else.",
    questions: ["Which title?"],
    impact: { criteria: ["c1"], screens: ["home"], data: ["account"], features: ["signup"] },
    files: ["src/home.ts"],
    ...over,
  });
}

const proved = {
  changedJourneys: [
    { id: "j1", name: "Sign up", evidence: [{ kind: "log" as const, ref: "logs/j1.txt" }] },
  ],
  regression: { pass: true, openBugs: [] as string[], gaps: [] as string[] },
};

describe("change lanes", () => {
  test("a request stores the impact, the mini spec, and the questions", () => {
    const created = floor();
    const lane = request(created.id, { kind: "add" });
    expect(lane.kind).toBe("add");
    expect(lane.status).toBe("draft");
    expect(lane.diamond).toBe("pending");
    expect(lane.impact).toEqual({
      criteria: ["c1"],
      screens: ["home"],
      data: ["account"],
      features: ["signup"],
    });
    expect(lane.miniSpec.summary).toContain("home title");
    expect(lane.miniSpec.questions).toEqual(["Which title?"]);
    expect(lane.branchName).toBeUndefined();
  });

  test("mini diamond is human-only, and a rejection drops the lane", () => {
    const created = floor();
    const lane = request(created.id);
    expect(() =>
      decideMiniDiamond({
        floorId: created.id,
        laneId: lane.id,
        actor: bot,
        decision: "approve",
      }),
    ).toThrow(/human-only/);
    expect(listChangeLanes(created.id).lanes[0]?.status).toBe("draft");
    expect(listChangeLanes(created.id).lanes[0]?.diamond).toBe("pending");

    const dropped = decideMiniDiamond({
      floorId: created.id,
      laneId: lane.id,
      actor,
      decision: "reject",
      reason: "Not this release",
    });
    expect(dropped.status).toBe("dropped");
    expect(dropped.diamond).toBe("rejected");
    expect(dropped.dropLog?.reason).toBe("Not this release");
    expect(dropped.branchName).toBeUndefined();
    const noted = readEntries(created.id).some((entry) =>
      String(entry.evidenceNote || "").includes("dropped"),
    );
    expect(noted).toBe(true);
    expect(() =>
      runPartialProving({ floorId: created.id, laneId: lane.id, actor, ...proved }),
    ).toThrow(/not open/);
  });

  test("two open lanes that touch the same file queue the later one", () => {
    const created = floor();
    const first = request(created.id, { title: "First", files: ["src/home.ts"] });
    const second = request(created.id, { title: "Second", files: ["src/home.ts"] });
    const third = request(created.id, { title: "Third", files: ["src/other.ts"] });
    const openFirst = decideMiniDiamond({
      floorId: created.id,
      laneId: first.id,
      actor,
      decision: "approve",
    });
    const queued = decideMiniDiamond({
      floorId: created.id,
      laneId: second.id,
      actor,
      decision: "approve",
    });
    const openThird = decideMiniDiamond({
      floorId: created.id,
      laneId: third.id,
      actor,
      decision: "approve",
    });
    expect(openFirst.status).toBe("open");
    expect(openFirst.branchName).toBe(`lane/${created.id}/${first.id}`);
    expect(queued.status).toBe("queued");
    expect(queued.queuedBehind).toBe(first.id);
    expect(queued.branchName).toBe(`lane/${created.id}/${second.id}`);
    expect(openThird.status).toBe("open");
    expect(() =>
      runPartialProving({ floorId: created.id, laneId: second.id, actor, ...proved }),
    ).toThrow(/queued/);

    const head = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const passed = runPartialProving({ floorId: created.id, laneId: first.id, actor, ...proved });
    expect(passed.status).toBe("passed");
    expect(passed.integration).toMatchObject({
      recorded: true,
      performed: false,
      integrationBranch: "integration",
      laneBranch: openFirst.branchName,
    });
    expect(execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim()).toBe(head);
    const after = listChangeLanes(created.id).lanes.find((lane) => lane.id === second.id);
    expect(after?.status).toBe("open");
    expect(after?.queuedBehind).toBeUndefined();
  });

  test("a pass increments the spec version and a removal keeps older versions", () => {
    const created = floor();
    expect(readSpecLedger(created.id).version).toBe(1);
    const added = request(created.id, { kind: "add", title: "Add pay", files: ["src/pay.ts"] });
    const removed = request(created.id, {
      kind: "remove",
      title: "Remove pay",
      summary: "Pay goes away.",
      files: ["src/other.ts"],
    });
    decideMiniDiamond({ floorId: created.id, laneId: added.id, actor, decision: "approve" });
    decideMiniDiamond({ floorId: created.id, laneId: removed.id, actor, decision: "approve" });

    const missed = runPartialProving({
      floorId: created.id,
      laneId: added.id,
      actor,
      changedJourneys: [{ id: "j1", name: "Sign up", evidence: [] }],
      regression: { pass: true },
    });
    expect(missed.partial?.pass).toBe(false);
    expect(missed.partial?.changedJourneys[0]?.status).toBe("rerun");
    expect(missed.partial?.managerNotice?.to).toBe("floor_manager");
    expect(readSpecLedger(created.id).revisions).toEqual([]);
    expect(readSpecLedger(created.id).version).toBe(1);

    const first = runPartialProving({ floorId: created.id, laneId: added.id, actor, ...proved });
    expect(first.specVersion).toBe(2);
    const second = runPartialProving({ floorId: created.id, laneId: removed.id, actor, ...proved });
    expect(second.specVersion).toBe(3);
    const spec = readSpecLedger(created.id);
    expect(spec.version).toBe(3);
    expect(spec.revisions.map((row) => row.version)).toEqual([1, 2, 3]);
    expect(spec.revisions.map((row) => row.kind)).toEqual(["baseline", "add", "remove"]);
    expect(spec.trace.filter((link) => link.specVersion === 2).map((link) => link.kind).sort()).toEqual([
      "criterion",
      "data",
      "feature",
      "screen",
    ]);
    expect(spec.trace.some((link) => link.specVersion === 2 && link.id === "c1")).toBe(true);
    expect(spec.trace.some((link) => link.specVersion === 3)).toBe(true);
  });

  test("change lanes stay off until a human enables them", () => {
    const created = createFloor({
      name: "Off floor",
      idea: "lanes default off",
      createdBy: actor,
      isDevcon1: true,
    });
    expect(created.settings.changeLanesEnabled).toBe(false);
    expect(() => request(created.id)).toThrow(/change lanes are off/);
  });
});
