/**
 * Final proving gate: evidence, screen bar, open bugs, and a human-only Diamond 2.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { applySettingsPatch } from "../../src/factory/settings";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import {
  DEFAULT_SCREEN_PASS_BAR,
  PROVING_ENVIRONMENT,
  _resetPhase5ForTests,
  _setAuditorPortForTests,
  _setDesignLockPortForTests,
  _setVisionJudgeForTests,
  approveDiamond2,
  evaluateProvingGate,
  listProvingRuns,
  startFinalProving,
} from "../../src/factory_proving";

const actor = { type: "human" as const, id: "owner" };
const bot = { type: "bot" as const, id: "bot" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetPhase5ForTests();
  _setFactoryInstanceForTests(false);
});

function floor() {
  const created = createFloor({
    name: "Proving floor",
    idea: "acceptance run",
    createdBy: actor,
    isDevcon1: true,
  });
  return applySettingsPatch(created.id, { finalProvingEnabled: true }, { actor });
}

function passing(over: Record<string, unknown> = {}) {
  return {
    floorDone: true,
    personas: [{ id: "p1", label: "test-buyer" }],
    journeys: [
      { id: "j1", name: "Sign up", criterionIds: ["c1"], screenIds: ["home"] },
      { id: "j2", name: "Pay", criterionIds: ["c2"], screenIds: ["pay"] },
    ],
    criteria: [
      { id: "c1", evidence: [{ kind: "log" as const, ref: "logs/c1.txt" }] },
      { id: "c2", evidence: [{ kind: "run" as const, ref: "run-c2" }] },
    ],
    screens: [
      { screenId: "home", similarity: 1, differences: [] as string[] },
      { screenId: "pay", similarity: 1, differences: [] as string[] },
    ],
    accessibility: { recorded: true, ref: "logs/a11y.txt" },
    speed: [{ name: "home", targetMs: 1000, observedMs: 200 }],
    crashes: { recorded: true, count: 0 },
    flows: {
      signup: { recorded: true, ref: "logs/signup.txt" },
      payment: { mode: "test" as const, recorded: true, ref: "logs/pay.txt" },
      notification: { recorded: true, ref: "logs/note.txt" },
    },
    openBugs: [] as string[],
    passBar: DEFAULT_SCREEN_PASS_BAR,
    ...over,
  };
}

describe("proving gate", () => {
  test("a criterion with no evidence is not proven and only its journey re-runs", () => {
    const gate = evaluateProvingGate({
      ...passing(),
      criteria: [
        { id: "c1", evidence: [] },
        { id: "c2", evidence: [{ kind: "log", ref: "logs/c2.txt" }] },
      ],
    });
    expect(gate.pass).toBe(false);
    expect(gate.coverage).toEqual([
      { criterionId: "c1", proven: false },
      { criterionId: "c2", proven: true },
    ]);
    expect(gate.report).toBeNull();
    expect(gate.journeysToRerun).toEqual(["j1"]);
    expect(gate.gaps.some((gap) => gap.includes("c1") && gap.includes("no evidence"))).toBe(true);

    const created = floor();
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({
        criteria: [
          { id: "c1", evidence: [] },
          { id: "c2", evidence: [{ kind: "screenshot", ref: "shots/c2.png" }] },
        ],
      }),
    });
    expect(run.pass).toBe(false);
    expect(run.criteria[0]?.evidence).toEqual([]);
    expect(run.journeys.find((journey) => journey.id === "j1")?.status).toBe("rerun");
    expect(run.journeys.find((journey) => journey.id === "j2")?.status).toBe("pending");
    expect(run.managerNotice?.to).toBe("floor_manager");
    expect(run.managerNotice?.journeyIds).toEqual(["j1"]);
    const noted = readEntries(created.id).some((entry) =>
      String(entry.evidenceNote || "").includes("floor manager"),
    );
    expect(noted).toBe(true);
  });

  test("screens must meet the bar, and a pass still lists visible differences", () => {
    expect(DEFAULT_SCREEN_PASS_BAR).toBe(1);
    const low = evaluateProvingGate({
      ...passing(),
      screens: [
        { screenId: "home", similarity: 0.4, differences: ["header", "button"] },
        { screenId: "pay", similarity: 1, differences: [] },
      ],
    });
    expect(low.pass).toBe(false);
    expect(low.screenScores[0]?.differences).toEqual(["header", "button"]);
    expect(low.journeysToRerun).toEqual(["j1"]);

    const created = floor();
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({
        passBar: 0.4,
        screens: [
          { screenId: "home", similarity: 0.4, differences: ["header"] },
          { screenId: "pay", similarity: 1, differences: ["none"] },
        ],
      }),
    });
    expect(run.pass).toBe(true);
    expect(run.passBar).toBe(0.4);
    expect(run.screens[0]?.differences).toEqual(["header"]);
    expect(run.report?.screenScores[0]?.differences).toEqual(["header"]);
  });

  test("open bugs, a missing flow, or a crash fail the gate and mark every journey", () => {
    const bugs = evaluateProvingGate({ ...passing(), openBugs: ["B1"] });
    expect(bugs.pass).toBe(false);
    expect(bugs.journeysToRerun).toEqual(["j1", "j2"]);

    const created = floor();
    _setAuditorPortForTests({ openBugIds: () => ["B9"] });
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(run.pass).toBe(false);
    expect(run.gaps.some((gap) => gap.includes("B9"))).toBe(true);
    expect(run.journeys.every((journey) => journey.status === "rerun")).toBe(true);

    const crashed = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({ crashes: { recorded: true, count: 2 }, openBugs: [] }),
    });
    expect(crashed.gaps.some((gap) => gap.includes("crashes"))).toBe(true);

    const slow = evaluateProvingGate({
      ...passing(),
      speed: [{ name: "home", targetMs: 100, observedMs: 250 }],
    });
    expect(slow.gaps.some((gap) => gap.includes("speed"))).toBe(true);
    expect(evaluateProvingGate({ ...passing(), accessibility: { recorded: false } }).pass).toBe(false);
    expect(
      evaluateProvingGate({
        ...passing(),
        flows: {
          signup: { recorded: false },
          payment: { mode: "test", recorded: true },
          notification: { recorded: true },
        },
      }).pass,
    ).toBe(false);
  });

  test("a pass writes the report and does not approve diamond 2", () => {
    const created = floor();
    let judged = 0;
    _setVisionJudgeForTests({
      score() {
        judged += 1;
        return { similarity: 0, differences: ["should not run"] };
      },
    });
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(judged).toBe(0);
    expect(run.visionJudge).toBe(false);
    expect(run.pass).toBe(true);
    expect(run.environment).toEqual(PROVING_ENVIRONMENT);
    expect(run.personas[0]?.label).toBe("test-buyer");
    expect(run.report?.coverage.every((row) => row.proven)).toBe(true);
    expect(run.report?.evidence.map((item) => item.ref)).toEqual(["logs/c1.txt", "run-c2"]);
    expect(run.report?.diamond2).toEqual({ status: "pending", humanOnly: true });
    expect(run.managerNotice).toBeNull();
    expect(getFloor(created.id)?.stage).toBe("feasibility");
    expect(() => approveDiamond2(bot)).toThrow(/human-only/);
    expect(() => approveDiamond2(actor)).toThrow(/outside final proving/);
    expect(listProvingRuns(created.id)).toHaveLength(1);
  });

  test("the vision judge stays off unless asked, and locked screens without a capture fail", () => {
    const created = floor();
    _setDesignLockPortForTests({
      lockedScreens: () => [{ screenId: "home", mockupRef: "mockups/home.png" }],
      specVersion: () => 3,
    });
    const missing = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({
        screens: [{ screenId: "pay", similarity: 1, differences: [] }],
      }),
    });
    expect(missing.pass).toBe(false);
    const home = missing.screens.find((screen) => screen.screenId === "home");
    expect(home?.differences).toEqual(["no capture recorded"]);
    expect(home?.mockupRef).toBe("mockups/home.png");
    expect(missing.visionJudge).toBe(false);

    _setVisionJudgeForTests({
      score: () => ({ similarity: 1, differences: ["crop"] }),
    });
    const judged = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({ useVisionJudge: true }),
    });
    expect(judged.visionJudge).toBe(true);
    expect(judged.screens.every((screen) => screen.similarity === 1)).toBe(true);
    expect(judged.screens[0]?.differences).toEqual(["crop"]);
  });

  test("personas are test-labeled, payments stay in test mode, and the floor must be done", () => {
    const created = floor();
    expect(() =>
      startFinalProving({ floorId: created.id, actor, ...passing({ floorDone: false }) }),
    ).toThrow(/floor is done/);
    expect(() =>
      startFinalProving({
        floorId: created.id,
        actor,
        ...passing({ personas: [{ id: "p1", label: "buyer" }] }),
      }),
    ).toThrow(/test-labeled/);
    expect(() =>
      startFinalProving({
        floorId: created.id,
        actor,
        ...passing({
          flows: {
            signup: { recorded: true },
            payment: { mode: "live", recorded: true },
            notification: { recorded: true },
          },
        }),
      }),
    ).toThrow(/test mode only/);
    expect(() =>
      startFinalProving({
        floorId: created.id,
        actor,
        ...passing({ environment: { build: "debug", backend: "local" } }),
      }),
    ).toThrow(/release build/);
    expect(listProvingRuns(created.id)).toHaveLength(0);
  });
});

describe("proving route", () => {
  test("a write without a session is refused, and an own floor stays off", async () => {
    const open = await app.request(
      new Request("http://127.0.0.1/api/factory/floors/fl_missing/proving", { method: "POST" }),
    );
    expect(open.status).toBe(401);

    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-phase5-route-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const csrf = "csrf-phase5-ok";
    const created = createFloor({
      name: "Route floor",
      idea: "off by default",
      createdBy: actor,
      isDevcon1: true,
    });
    const res = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/proving`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ floorDone: true }),
      }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { detail?: string };
    expect(body.detail).toMatch(/final proving is off/);
  });
});
