/**
 * Final proving gate: evidence, screen bar, open bugs, and a human-only Diamond 2.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { auditClaim } from "../../src/factory/auditor";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { proposeDesignPack, saveDesignPack } from "../../src/factory/phase3_design";
import { approveDesignLock } from "../../src/factory/phase3_lock";
import { _resetPhase3ForTests } from "../../src/factory/phase3_log";
import { judgeMatrix } from "../../src/factory/phase3_playground";
import { patchPhase3Settings } from "../../src/factory/phase3_settings";
import { saveSpecPart1, type SpecPart1 } from "../../src/factory/phase3_specs";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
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
  currentDesignSpecVersion,
  evaluateProvingGate,
  listProvingRuns,
  startFinalProving,
} from "../../src/factory_proving";

const actor = { type: "human" as const, id: "owner" };
const bot = { type: "bot" as const, id: "bot" };

const verified = () => verifiedHumanFromSession({ sub: "owner" });

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetPhase3ForTests();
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

function readySpec(): SpecPart1 {
  return {
    requestItems: [{ id: "r1", text: "Export a PDF report" }],
    features: [
      {
        id: "feat1",
        title: "Export the PDF report",
        summary: "Writes a file the operator can download",
        requestIds: ["r1"],
      },
    ],
    architecture: {
      stack: ["typescript"],
      data: ["json file"],
      apis: ["GET /items"],
      services: ["worker"],
    },
    acceptance: [
      {
        id: "ac1",
        statement: "The export screen must reject an empty title",
        requestIds: ["r1"],
      },
    ],
    screens: [{ id: "export", name: "Export", requestIds: ["r1"] }],
  };
}

function referenceShots() {
  return judgeMatrix().map((shot) => ({
    viewport: shot.viewport,
    theme: shot.theme,
    state: shot.state,
    sha256: createHash("sha256").update(`${shot.viewport}.${shot.theme}.${shot.state}`).digest("hex"),
    ref: `shots/${shot.viewport}-${shot.theme}-${shot.state}.png`,
  }));
}

function lockSpecVersion(floorId: string, specVersion: number) {
  const names = readySpec().screens.map((screen) => screen.name);
  const pack = proposeDesignPack(names);
  const design = saveDesignPack(floorId, pack, verified(), names);
  return approveDesignLock(
    floorId,
    {
      specVersion,
      designVersion: design.row.version,
      chosenOptionId: "plain",
      referenceScreenshots: referenceShots(),
    },
    verified(),
  );
}

async function recordGap(floorId: string, itemId: string | undefined, ask: string) {
  return auditClaim({
    floorId,
    step: "dev",
    ask,
    claim: ask,
    ...(itemId ? { itemId } : {}),
    evidence: [{ type: "file", ref: "diff.txt" }],
    dev: {
      diff: "unrelated",
      buildOk: false,
      outOfScope: ["extra.ts"],
      feature: ask,
    },
  });
}

describe("design lock and auditor wiring", () => {
  test("a locked design returns its reference screens and spec version", () => {
    const created = floor();
    patchPhase3Settings(created.id, { specStage: true, designPack: true }, verified());
    saveSpecPart1(created.id, readySpec(), verified());
    saveSpecPart1(created.id, readySpec(), verified());
    lockSpecVersion(created.id, 2);

    expect(currentDesignSpecVersion(created.id)).toBe(2);
    _setDesignLockPortForTests({
      lockedScreens: () => [],
      specVersion: () => 9,
    });
    expect(currentDesignSpecVersion(created.id)).toBe(9);
    _setDesignLockPortForTests(null);
    _resetPhase5ForTests();
    expect(currentDesignSpecVersion(created.id)).toBe(2);

    const expected = judgeMatrix().map((shot) => ({
      screenId: `${shot.viewport}.${shot.theme}.${shot.state}`,
      mockupRef: `shots/${shot.viewport}-${shot.theme}-${shot.state}.png`,
    }));
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({ screens: [] }),
    });
    expect(run.screens.map((screen) => ({ screenId: screen.screenId, mockupRef: screen.mockupRef }))).toEqual(
      expected,
    );
    expect(run.screens.every((screen) => screen.differences.includes("no capture recorded"))).toBe(true);
    expect(run.pass).toBe(false);
  });

  test("open auditor gaps are the unresolved claims, and a later match closes them", async () => {
    const created = floor();
    applySettingsPatch(created.id, { auditorEnabled: true }, { actor });
    const open = await recordGap(created.id, "bug-export", "add the export route");
    expect(open.record?.verdict).toBe("gap");
    const closed = await recordGap(created.id, "bug-health", "add the health route");
    expect(closed.record?.verdict).toBe("gap");
    const matched = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the health route",
      claim: "add the health route",
      itemId: "bug-health",
      evidence: [{ type: "file", ref: "health.txt" }],
      dev: {
        diff: "add the health route",
        buildOk: true,
        outOfScope: [],
        feature: "add the health route",
      },
    });
    expect(matched.record?.verdict).toBe("match");
    const bare = await recordGap(created.id, undefined, "add the ping route");
    const bareId = String(bare.record?.id || "");
    expect(bare.record?.verdict).toBe("gap");
    expect(bareId).toMatch(/^cl_/);

    _setAuditorPortForTests({ openBugIds: () => ["ZZ"] });
    _setAuditorPortForTests(null);

    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(run.openBugs).toEqual(["bug-export", bareId]);
    expect(run.openBugs).not.toContain("bug-health");
    expect(run.pass).toBe(false);
    expect(run.gaps.some((gap) => gap.includes("bug-export"))).toBe(true);
    expect(run.screens.map((screen) => screen.screenId).sort()).toEqual(["home", "pay"]);
  });

  test("a floor with no lock and no claims stays empty, and proving stays off", async () => {
    const created = floor();
    expect(currentDesignSpecVersion(created.id)).toBe(1);
    expect(currentDesignSpecVersion("not-a-floor")).toBe(1);
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(run.pass).toBe(true);
    expect(run.openBugs).toEqual([]);
    expect(run.screens.map((screen) => screen.screenId).sort()).toEqual(["home", "pay"]);

    const off = createFloor({
      name: "Off proving",
      idea: "flag stays off",
      createdBy: actor,
      isDevcon1: true,
    });
    applySettingsPatch(off.id, { auditorEnabled: true }, { actor });
    await recordGap(off.id, "bug-off", "add the export route");
    expect(() => startFinalProving({ floorId: off.id, actor, ...passing() })).toThrow(/final proving is off/);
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
