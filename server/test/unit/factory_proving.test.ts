/**
 * Final proving gate: evidence, screen bar, open bugs, and a human-only Diamond 2.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import { HttpError } from "../../src/auth";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { auditClaim, _setAuditorRepoForTests } from "../../src/factory/auditor";
import {
  appendClaim,
  claimsLedgerPath,
  repairClaimsLedger,
  _resetClaimsForTests,
} from "../../src/factory/claims";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { proposeDesignPack, saveDesignPack } from "../../src/factory/phase3_design";
import { approveDesignLock, designLockPath, type FrozenKit } from "../../src/factory/phase3_lock";
import { appendVersion, readVersions, _resetPhase3ForTests } from "../../src/factory/phase3_log";
import { judgeMatrix, shotId } from "../../src/factory/phase3_playground";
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
  repairFloorClaimsLedger,
  startFinalProving,
  type FinalProvingRun,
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

function provingCommit(floorId: string, symbol: string): string {
  const repo = mkdtempSync(join(tmpdir(), "hb-prove-repo-"));
  execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", "init", "-b", "integration"], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "proving",
      GIT_AUTHOR_EMAIL: "proving@example.com",
      GIT_COMMITTER_NAME: "proving",
      GIT_COMMITTER_EMAIL: "proving@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  writeFileSync(join(repo, `${symbol}.ts`), `export function ${symbol}() {\n  return true;\n}\n`);
  const git = (args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "proving",
        GIT_AUTHOR_EMAIL: "proving@example.com",
        GIT_COMMITTER_NAME: "proving",
        GIT_COMMITTER_EMAIL: "proving@example.com",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
  git(["add", `${symbol}.ts`]);
  git(["commit", "-m", symbol]);
  _setAuditorRepoForTests(floorId, repo);
  return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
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
    const healthSha = provingCommit(created.id, "healthRoute");
    const matched = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the health route",
      claim: "add the health route",
      itemId: "bug-health",
      commitSha: healthSha,
      evidence: [{ type: "commit", ref: healthSha }, { type: "file", ref: "health.txt" }],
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

function expectNeedsPerson(run: FinalProvingRun, reason: string) {
  expect(run.pass).toBe(false);
  expect(run.status).toBe("gaps");
  expect(run.report).toBeNull();
  expect(run.managerNotice?.to).toBe("floor_manager");
  expect(run.gaps.some((gap) => gap.includes(reason))).toBe(true);
  expect(run.journeys.every((journey) => journey.status === "rerun")).toBe(true);
}

function expectNeedsYou(run: FinalProvingRun, reason: string) {
  expect(run.pass).toBe(false);
  expect(run.status).toBe("needs_you");
  expect(run.report).toBeNull();
  expect(run.managerNotice?.to).toBe("floor_manager");
  expect(run.gaps.some((gap) => gap.includes(reason))).toBe(true);
  expect(run.journeys.every((journey) => journey.status === "rerun")).toBe(true);
}

function writeTextFile(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function unreadableFile(path: string) {
  writeTextFile(path, "present\n");
  chmodSync(path, 0o000);
}

function storeKit(floorId: string, shots: unknown[], specVersion = 2) {
  appendVersion("design_lock", floorId, {
    lockId: "lk_test",
    specVersion,
    designVersion: 1,
    optionId: "plain",
    referenceScreenshots: shots,
  } as FrozenKit);
}

describe("fail closed reads", () => {
  test("a missing lock file and a missing claims ledger still pass", () => {
    const created = floor();
    expect(currentDesignSpecVersion(created.id)).toBe(1);
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(run.pass).toBe(true);
    expect(run.openBugs).toEqual([]);
    expect(run.gaps.some((gap) => gap.includes("claims ledger could not be read"))).toBe(false);
    expect(run.screens.map((screen) => screen.screenId).sort()).toEqual(["home", "pay"]);
  });

  test("a lock file that exists but is empty or whitespace is not read as no lock", () => {
    for (const body of ["", " ", "\n", "\t\n \n"]) {
      const created = floor();
      writeTextFile(designLockPath(created.id), body);
      expect(() => currentDesignSpecVersion(created.id)).toThrow(/design lock could not be read/);
      const run = startFinalProving({ floorId: created.id, actor, ...passing() });
      expectNeedsPerson(run, "design lock could not be read");
      expect(run.screens.map((screen) => screen.screenId).sort()).toEqual(["home", "pay"]);
    }
  });

  test("a claims file that exists but is blank is not an empty ledger", () => {
    for (const body of ["", "\n", " \n\t\n"]) {
      const created = floor();
      writeTextFile(claimsLedgerPath(created.id), body);
      const run = startFinalProving({ floorId: created.id, actor, ...passing() });
      expectNeedsYou(run, "claims ledger damaged");
      expect(run.openBugs).toEqual([]);
    }
  });

  test("an unreadable, corrupt, or broken design lock does not pass", () => {
    const unreadable = floor();
    unreadableFile(designLockPath(unreadable.id));
    expect(() => currentDesignSpecVersion(unreadable.id)).toThrow(/design lock could not be read/);
    expectNeedsPerson(
      startFinalProving({ floorId: unreadable.id, actor, ...passing() }),
      "design lock could not be read",
    );

    const corrupt = floor();
    writeTextFile(designLockPath(corrupt.id), "{not-a-lock\n");
    expect(() => currentDesignSpecVersion(corrupt.id)).toThrow(/design lock could not be read/);
    expectNeedsPerson(
      startFinalProving({ floorId: corrupt.id, actor, ...passing() }),
      "design lock could not be read",
    );

    const broken = floor();
    writeTextFile(
      designLockPath(broken.id),
      `${JSON.stringify({
        version: 1,
        ts: 1,
        prevHash: "0".repeat(64),
        hash: "ab".repeat(32),
        record: { lockId: "lk_bad", specVersion: 9, referenceScreenshots: [] },
      })}\n`,
    );
    expect(() => currentDesignSpecVersion(broken.id)).toThrow(/design lock could not be read/);
    const run = startFinalProving({ floorId: broken.id, actor, ...passing() });
    expectNeedsPerson(run, "design lock could not be read");
    expect(run.gaps.some((gap) => gap.includes("spec version"))).toBe(false);
  });

  test("an injected design lock port still overrides an unreadable lock", () => {
    const created = floor();
    unreadableFile(designLockPath(created.id));
    _setDesignLockPortForTests({
      lockedScreens: () => [{ screenId: "home", mockupRef: "mockups/home.png" }],
      specVersion: () => 4,
    });
    expect(currentDesignSpecVersion(created.id)).toBe(4);
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({ screens: [{ screenId: "pay", similarity: 1, differences: [] }] }),
    });
    expect(run.gaps.some((gap) => gap.includes("design lock could not be read"))).toBe(false);
    expect(run.screens.some((screen) => screen.screenId === "home")).toBe(true);
    expect(run.pass).toBe(false);
  });

  test("a corrupt, broken, or unreadable claims ledger does not pass", () => {
    const corrupt = floor();
    writeTextFile(claimsLedgerPath(corrupt.id), "not-json\n");
    const corruptRun = startFinalProving({ floorId: corrupt.id, actor, ...passing() });
    expectNeedsYou(corruptRun, "claims ledger damaged");
    expect(corruptRun.openBugs).toEqual([]);

    const broken = floor();
    writeTextFile(
      claimsLedgerPath(broken.id),
      `${JSON.stringify({
        id: "cl_bad",
        seq: 1,
        floorId: broken.id,
        ts: 1,
        step: "dev",
        ask: "add a route",
        claim: "done",
        evidenceRef: "diff.txt",
        evidenceShows: "missing",
        verdict: "gap",
        itemId: "bug-chain",
        prevHash: "0".repeat(64),
        hash: "cd".repeat(32),
      })}\n`,
    );
    const brokenRun = startFinalProving({ floorId: broken.id, actor, ...passing() });
    expectNeedsYou(brokenRun, "claims ledger damaged");
    expect(brokenRun.openBugs).not.toContain("bug-chain");

    const unreadable = floor();
    unreadableFile(claimsLedgerPath(unreadable.id));
    expectNeedsPerson(
      startFinalProving({ floorId: unreadable.id, actor, ...passing() }),
      "claims ledger could not be read",
    );
  });

  test("corrupt design-lock history is a 409 and proving does not pass", () => {
    const created = floor();
    writeTextFile(
      designLockPath(created.id),
      `${JSON.stringify({
        version: 1,
        ts: 1,
        prevHash: "0".repeat(64),
        hash: "ff".repeat(32),
        record: {
          lockId: "lk_hist",
          specVersion: 4,
          referenceScreenshots: [
            {
              viewport: "small",
              theme: "light",
              state: "empty",
              sha256: "a".repeat(64),
              ref: "shots/locked.png",
            },
          ],
        },
      })}\n`,
    );
    let thrown: unknown;
    try {
      readVersions("design_lock", created.id);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(HttpError);
    expect((thrown as HttpError).status).toBe(409);
    expect(() => currentDesignSpecVersion(created.id)).toThrow(/design lock could not be read/);
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsPerson(run, "design lock could not be read");
    expect(run.pass).toBe(false);
    expect(run.report).toBeNull();
  });

  test("an injected auditor port still overrides an unreadable claims ledger", () => {
    const created = floor();
    unreadableFile(claimsLedgerPath(created.id));
    _setAuditorPortForTests({ openBugIds: () => ["B9"] });
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(run.pass).toBe(false);
    expect(run.openBugs).toEqual(["B9"]);
    expect(run.gaps.some((gap) => gap.includes("claims ledger could not be read"))).toBe(false);
  });
});

describe("locked screen ids", () => {
  test("phase 3 shot ids and dotted proving ids score the same locked shot", () => {
    const created = floor();
    patchPhase3Settings(created.id, { specStage: true, designPack: true }, verified());
    saveSpecPart1(created.id, readySpec(), verified());
    lockSpecVersion(created.id, 1);
    const shots = referenceShots();
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({
        screens: [
          ...shots.map((shot, index) => ({
            screenId: index % 2 === 0 ? shotId(shot) : `${shot.viewport}.${shot.theme}.${shot.state}`,
            similarity: 1,
            differences: [] as string[],
          })),
          { screenId: "home", similarity: 1, differences: [] as string[] },
          { screenId: "pay", similarity: 1, differences: [] as string[] },
        ],
      }),
    });
    expect(run.pass).toBe(true);
    for (const shot of shots) {
      const screen = run.screens.find(
        (item) => item.screenId === `${shot.viewport}.${shot.theme}.${shot.state}`,
      );
      expect(screen?.similarity).toBe(1);
      expect(screen?.mockupRef).toBe(shot.ref);
      expect(screen?.differences ?? []).not.toContain("no capture recorded");
    }
  });

  test("a phase 3 shot id on a journey re-runs that journey when the capture is missing", () => {
    const created = floor();
    storeKit(created.id, [
      {
        viewport: "small",
        theme: "light",
        state: "empty",
        sha256: "a".repeat(64),
        ref: "shots/a.png",
      },
    ]);
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({
        journeys: [
          { id: "j1", name: "Sign up", criterionIds: ["c1"], screenIds: ["home", "small/light/empty"] },
          { id: "j2", name: "Pay", criterionIds: ["c2"], screenIds: ["pay"] },
        ],
      }),
    });
    expect(run.pass).toBe(false);
    expect(run.journeys.find((journey) => journey.id === "j1")?.status).toBe("rerun");
    expect(run.journeys.find((journey) => journey.id === "j1")?.screenIds).toContain("small.light.empty");
    expect(run.journeys.find((journey) => journey.id === "j2")?.status).toBe("pending");
    const locked = run.screens.find((screen) => screen.screenId === "small.light.empty");
    expect(locked?.mockupRef).toBe("shots/a.png");
    expect(locked?.differences).toContain("no capture recorded");
  });

  test("two locked shots that share viewport, theme, and state are both kept", () => {
    const created = floor();
    storeKit(created.id, [
      {
        viewport: "small",
        theme: "light",
        state: "empty",
        sha256: "a".repeat(64),
        ref: "shots/a.png",
      },
      {
        viewport: "small",
        theme: "light",
        state: "empty",
        sha256: "b".repeat(64),
        ref: "shots/b.png",
      },
    ]);
    const run = startFinalProving({
      floorId: created.id,
      actor,
      ...passing({
        screens: [
          { screenId: "home", similarity: 1, differences: [] },
          { screenId: "pay", similarity: 1, differences: [] },
          { screenId: "small/light/empty", similarity: 1, differences: [] },
          { screenId: "small.light.empty.bbbbbbbb", similarity: 1, differences: [] },
        ],
      }),
    });
    expect(currentDesignSpecVersion(created.id)).toBe(2);
    expectNeedsPerson(run, "two locked screens share an id");
    const ids = run.screens.map((screen) => screen.screenId);
    expect(ids).toContain("small.light.empty");
    expect(ids).toContain("small.light.empty.bbbbbbbb");
    expect(run.screens.map((screen) => screen.mockupRef).filter(Boolean).sort()).toEqual([
      "shots/a.png",
      "shots/b.png",
    ]);
  });

  test("a locked shot that cannot be named is not dropped", () => {
    const created = floor();
    storeKit(created.id, [
      { viewport: "small", theme: "light", sha256: "c".repeat(64), ref: "shots/nameless.png" },
    ]);
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsPerson(run, "design lock has a screen that could not be named");
    const named = run.screens.find((screen) => screen.screenId === "lock-shot-1");
    expect(named?.mockupRef).toBe("shots/nameless.png");
    expect(named?.differences).toContain("no capture recorded");
  });
});

describe("unverified auditor rows", () => {
  test("an unverified claim blocks proving until a later match for that item", async () => {
    const created = floor();
    applySettingsPatch(created.id, { auditorEnabled: true }, { actor });
    const quiet = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the quiet route",
      claim: "added",
      itemId: "bug-quiet",
    });
    expect(quiet.record?.verdict).toBe("unverified");
    const blocked = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(blocked.pass).toBe(false);
    expect(blocked.status).toBe("gaps");
    expect(blocked.report).toBeNull();
    expect(blocked.openBugs).toEqual(["bug-quiet"]);
    expect(blocked.gaps.some((gap) => gap.includes("bug-quiet"))).toBe(true);
    expect(blocked.managerNotice?.to).toBe("floor_manager");

    const quietSha = provingCommit(created.id, "quietRoute");
    const matched = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the quiet route",
      claim: "add the quiet route",
      itemId: "bug-quiet",
      commitSha: quietSha,
      evidence: [{ type: "commit", ref: quietSha }, { type: "file", ref: "quiet.txt" }],
      dev: {
        diff: "add the quiet route",
        buildOk: true,
        outOfScope: [],
        feature: "add the quiet route",
      },
    });
    expect(matched.record?.verdict).toBe("match");
    const closed = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(closed.openBugs).toEqual([]);
    expect(closed.pass).toBe(true);
  });

  test("an unverified row does not close a gap, and a match closes only that item", async () => {
    const created = floor();
    applySettingsPatch(created.id, { auditorEnabled: true }, { actor });
    await recordGap(created.id, "bug-export", "add the export route");
    const later = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the export route",
      claim: "added",
      itemId: "bug-export",
    });
    expect(later.record?.verdict).toBe("unverified");
    const other = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the quiet route",
      claim: "added",
      itemId: "bug-quiet",
    });
    expect(other.record?.verdict).toBe("unverified");
    const open = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(open.pass).toBe(false);
    expect(open.openBugs.sort()).toEqual(["bug-export", "bug-quiet"]);

    const exportSha = provingCommit(created.id, "exportRoute");
    const matched = await auditClaim({
      floorId: created.id,
      step: "dev",
      ask: "add the export route",
      claim: "add the export route",
      itemId: "bug-export",
      commitSha: exportSha,
      evidence: [{ type: "commit", ref: exportSha }, { type: "file", ref: "export.txt" }],
      dev: {
        diff: "add the export route",
        buildOk: true,
        outOfScope: [],
        feature: "add the export route",
      },
    });
    expect(matched.record?.verdict).toBe("match");
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(run.openBugs).toEqual(["bug-quiet"]);
    expect(run.pass).toBe(false);
  });
});

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

function claimRow(floorId: string, n: number) {
  return appendClaim({
    floorId,
    step: "dev",
    ask: `ask ${n}`,
    claim: `claim ${n}`,
    evidenceRef: `evidence/${n}.txt`,
    evidenceShows: `shows ${n}`,
    verdict: "match",
    ts: 1_700_000_000_000 + n,
  });
}

describe("claims ledger recovery", () => {
  test("whitespace-only claims ledger puts the floor in needs_you", async () => {
    const created = floor();
    writeTextFile(claimsLedgerPath(created.id), " \n\t\n");
    const before = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsYou(before, "claims ledger damaged");
    expect(before.pass).toBe(false);

    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-phase5-route-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const view = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}`, {
        headers: { authorization: `Bearer ${session.token}` },
      }),
    );
    expect(view.status).toBe(200);
    const body = (await view.json()) as { needsYou?: boolean; needsYouMessage?: string | null };
    expect(body.needsYou).toBe(true);
    expect(body.needsYouMessage).toBe("claims ledger damaged");

    const path = claimsLedgerPath(created.id);
    const bytes = readFileSync(path);
    const repair = repairClaimsLedger(created.id);
    expect(repair.keptRows).toBe(0);
    expect(repair.sideFile).toBeTruthy();
    expect(readFileSync(repair.sideFile!).equals(bytes)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(modeOf(repair.sideFile!)).toBe(0o600);
    const after = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(after.pass).toBe(true);
    expect(after.gaps.some((gap) => gap.includes("claims ledger damaged"))).toBe(false);
  });

  test("appendClaim writes a leading newline when the ledger does not end with one", () => {
    const created = floor();
    const first = claimRow(created.id, 1);
    const path = claimsLedgerPath(created.id);
    const torn = readFileSync(path).subarray(0, readFileSync(path).length - 1);
    writeFileSync(path, torn);
    expect(torn[torn.length - 1]).not.toBe(0x0a);

    const second = claimRow(created.id, 2);
    const after = readFileSync(path);
    expect(after[torn.length]).toBe(0x0a);
    const lines = after.toString("utf8").split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(torn.toString("utf8"));
    expect(JSON.parse(lines[1]!).id).toBe(second.id);
    expect(lines[1]!.startsWith(lines[0]!)).toBe(false);
    expect(JSON.parse(lines[0]!).id).toBe(first.id);
    expect(JSON.parse(lines[1]!).prevHash).toBe(first.hash);
  });

  test("proving stays fail closed before a damaged claims ledger is repaired", () => {
    const created = floor();
    claimRow(created.id, 1);
    const path = claimsLedgerPath(created.id);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from('{"torn":')]));
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsYou(run, "claims ledger damaged");
    expect(run.pass).toBe(false);
    expect(run.report).toBeNull();
    expect(readFileSync(path).equals(Buffer.concat([original, Buffer.from('{"torn":')]))).toBe(true);
  });

  test("a valid row followed by a torn line fails closed until repair", () => {
    const created = floor();
    const row = claimRow(created.id, 1);
    const path = claimsLedgerPath(created.id);
    const original = readFileSync(path);
    const torn = Buffer.from('{"torn":true');
    const damaged = Buffer.concat([original, torn]);
    writeFileSync(path, damaged);
    const before = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsYou(before, "claims ledger damaged");
    expect(before.pass).toBe(false);

    const repair = repairClaimsLedger(created.id);
    expect(repair.keptRows).toBe(1);
    expect(repair.sideFile).toBeTruthy();
    expect(readFileSync(path).equals(original)).toBe(true);
    expect(readFileSync(repair.sideFile!).equals(torn)).toBe(true);
    expect(Buffer.concat([readFileSync(path), readFileSync(repair.sideFile!)]).equals(damaged)).toBe(true);
    expect(modeOf(path)).toBe(0o600);
    expect(modeOf(repair.sideFile!)).toBe(0o600);
    expect(repair.chain.ok).toBe(true);
    expect(repair.chain.checked).toBe(1);
    const kept = readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0);
    expect(JSON.parse(kept[0]!).id).toBe(row.id);

    const after = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(after.pass).toBe(true);
    expect(after.status).toBe("passed");
    expect(after.gaps.some((gap) => gap.includes("claims ledger damaged"))).toBe(false);
  });

  test("a torn last line is separated on append and repair keeps the valid prefix", () => {
    const created = floor();
    const first = claimRow(created.id, 1);
    claimRow(created.id, 2);
    const path = claimsLedgerPath(created.id);
    const full = readFileSync(path);
    const nl = full.indexOf(0x0a);
    const row1 = full.subarray(0, nl + 1);
    const tornRow2 = full.subarray(nl + 1, full.length - 8);
    writeFileSync(path, Buffer.concat([row1, tornRow2]));
    const partial = readFileSync(path);
    expect(partial[partial.length - 1]).not.toBe(0x0a);

    const third = claimRow(created.id, 3);
    const appended = readFileSync(path);
    expect(appended[partial.length]).toBe(0x0a);
    const lines = appended.toString("utf8").split("\n").filter((line) => line.length > 0);
    expect(JSON.parse(lines[lines.length - 1]!).id).toBe(third.id);
    expect(lines.some((line) => line.includes(tornRow2.toString("utf8")) && line.includes(third.id))).toBe(false);

    const before = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsYou(before, "claims ledger damaged");
    expect(before.pass).toBe(false);

    const repair = repairClaimsLedger(created.id);
    expect(repair.sideFile).toBeTruthy();
    const kept = readFileSync(path);
    const tail = readFileSync(repair.sideFile!);
    expect(kept.equals(row1)).toBe(true);
    expect(Buffer.concat([kept, tail]).equals(appended)).toBe(true);
    expect(modeOf(path)).toBe(0o600);
    expect(modeOf(repair.sideFile!)).toBe(0o600);
    expect(JSON.parse(kept.toString("utf8").trim()).id).toBe(first.id);
    expect(tail.toString("utf8")).toContain(third.id);
    expect(repair.chain.ok).toBe(true);
    expect(repair.keptRows).toBe(1);
  });

  test("repair preserves the bad tail bytes and the valid rows", () => {
    const created = floor();
    const first = claimRow(created.id, 1);
    claimRow(created.id, 2);
    const path = claimsLedgerPath(created.id);
    const original = readFileSync(path);
    const nl = original.indexOf(0x0a);
    const prefix = original.subarray(0, nl + 1);
    const badTail = Buffer.concat([
      Buffer.from(original.subarray(nl + 1, original.length - 4).toString("utf8")),
      Buffer.from("\n"),
    ]);
    const damaged = Buffer.concat([prefix, badTail]);
    writeFileSync(path, damaged);

    const repair = repairClaimsLedger(created.id);
    expect(repair.keptRows).toBe(1);
    expect(repair.sideFile && repair.sideFile.includes(".damaged-")).toBe(true);
    const kept = readFileSync(path);
    const tail = readFileSync(repair.sideFile!);
    expect(kept.equals(prefix)).toBe(true);
    expect(tail.equals(badTail)).toBe(true);
    expect(Buffer.concat([kept, tail]).equals(damaged)).toBe(true);
    expect(modeOf(repair.sideFile!)).toBe(0o600);
    expect(modeOf(path)).toBe(0o600);
    expect(JSON.parse(kept.toString("utf8").trim()).id).toBe(first.id);
    expect(repair.chain.ok).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(existsSync(repair.sideFile!)).toBe(true);
  });

  test("a broken hash chain puts the floor in needs_you until repair", () => {
    const created = floor();
    claimRow(created.id, 1);
    const path = claimsLedgerPath(created.id);
    const original = readFileSync(path);
    const text = original.toString("utf8");
    const flipped = text.replace(/"hash":"([0-9a-f])/, (_match, digit: string) =>
      `"hash":"${digit === "0" ? "1" : "0"}`,
    );
    expect(flipped).not.toBe(text);
    writeFileSync(path, flipped);
    const run = startFinalProving({ floorId: created.id, actor, ...passing() });
    expectNeedsYou(run, "claims ledger damaged");
    const repair = repairClaimsLedger(created.id);
    expect(repair.keptRows).toBe(0);
    expect(repair.sideFile).toBeTruthy();
    expect(readFileSync(repair.sideFile!).toString("utf8")).toBe(flipped);
    expect(existsSync(path)).toBe(false);
    expect(modeOf(repair.sideFile!)).toBe(0o600);
    const after = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(after.pass).toBe(true);
  });

  test("claims repair route is a floor-owner write and re-runs proving", async () => {
    const created = floor();
    claimRow(created.id, 1);
    const path = claimsLedgerPath(created.id);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("garbage\n")]));
    const failed = startFinalProving({ floorId: created.id, actor, ...passing() });
    expect(failed.status).toBe("needs_you");
    expect(failed.pass).toBe(false);

    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-phase5-route-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "owner" });
    const csrf = "csrf-claims-repair";
    const bearer = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/claims/repair`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${session.token}`,
          "content-type": "application/json",
          origin: "http://127.0.0.1",
        },
        body: "{}",
      }),
    );
    expect(bearer.status).toBe(403);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path).equals(Buffer.concat([original, Buffer.from("garbage\n")]))).toBe(true);

    let botErr: unknown;
    try {
      repairFloorClaimsLedger({
        floorId: created.id,
        actor: { type: "bot", id: "bot" },
      });
    } catch (err) {
      botErr = err;
    }
    expect((botErr as { status?: number }).status).toBe(403);
    expect(readFileSync(path).equals(Buffer.concat([original, Buffer.from("garbage\n")]))).toBe(true);

    const res = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${created.id}/claims/repair`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: "{}",
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      repair: { keptRows: number; sideFile: string | null; chain: { ok: boolean } };
      proving: { pass: boolean; status: string; gaps: string[] } | null;
    };
    expect(body.repair.keptRows).toBe(1);
    expect(body.repair.chain.ok).toBe(true);
    expect(body.repair.sideFile).toBeTruthy();
    expect(readFileSync(body.repair.sideFile!).equals(Buffer.from("garbage\n"))).toBe(true);
    expect(readFileSync(path).equals(original)).toBe(true);
    expect(modeOf(body.repair.sideFile!)).toBe(0o600);
    expect(body.proving?.pass).toBe(true);
    expect(body.proving?.status).toBe("passed");
    expect(body.proving?.gaps.some((gap) => gap.includes("claims ledger damaged"))).toBe(false);
    expect(listProvingRuns(created.id).length).toBe(2);
  });
});
