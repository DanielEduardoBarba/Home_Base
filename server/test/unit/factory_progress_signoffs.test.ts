/**
 * Factory phase 1 J3 — progress + sign-offs (claims never move progress; ledger gate).
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { isVerifiedHumanActor } from "../../src/factory/actor";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import * as actorMod from "../../src/factory/actor";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import {
  appendEntry,
  readEntries,
  _resetLedgerForTests,
  _ledgerPathForTests,
} from "../../src/factory/ledger";
import {
  registerItems,
  verifyItem,
  failItem,
  reopenItem,
  getProgress,
  computeEta,
  claimDoesNotChangeProgress,
  _resetProgressForTests,
} from "../../src/factory/progress";
import {
  evaluateSignoffGate,
  recordSignoff,
  evaluateStageGate,
} from "../../src/factory/signoffs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFloor } from "../../src/factory/floors";
import { reviewBuildLoop } from "../../src/factory/code_quality";
import { attachFloorRepo } from "../helpers/floor_repo";

const actor = { type: "human" as const, id: "dan" };
const human = verifiedHumanFromSession({ sub: "dan" });
const evidence = [{ type: "file" as const, ref: "evidence/check.txt" }];
const qaReport = [
  { type: "report" as const, kind: "qa_report" as const, ref: "reports/qa.txt" },
];
function seedCleanReview(floorId: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-cq-seed-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "ready.ts"), "export const ready = 1;\n");
  const git = (args: string[]) => {
    const ran = spawnSync(
      "git",
      ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout);
  };
  git(["init", "-q"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "clean"]);
  const sha = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  attachFloorRepo(floorId, dir);
  const floor = getFloor(floorId);
  if (!floor) throw new Error("missing floor");
  reviewBuildLoop(floor, {
    head: sha,
    text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
    diff: "",
  });
  return sha;
}

const opsReport = [
  { type: "report" as const, kind: "ops_report" as const, ref: "reports/ops.txt" },
];

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
});

afterEach(() => {
  _resetProgressForTests();
});

describe("factory progress + sign-offs", () => {
  test("re-registering the same item id is rejected and does not add a row", () => {
    const f = createFloor({
      name: "DupFloor",
      idea: "same id",
      createdBy: actor,
      isDevcon1: false,
    });
    const [first] = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [{ id: "pi_same", label: "API", weight: 2 }],
    });
    expect(first!.id).toBe("pi_same");
    const registeredBefore = readEntries(f.id).filter((e) => e.kind === "items_registered").length;

    let err: unknown;
    try {
      registerItems({
        floorId: f.id,
        stage: "qa",
        actor,
        items: [{ id: "pi_same", label: "API again", weight: 9 }],
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect((err as HttpError).message).toMatch(/already registered/);
    expect(getProgress(f.id).items).toEqual([
      expect.objectContaining({
        id: "pi_same",
        label: "API",
        weight: 2,
        stage: "build",
      }),
    ]);
    expect(readEntries(f.id).filter((e) => e.kind === "items_registered")).toHaveLength(
      registeredBefore,
    );

    err = undefined;
    try {
      registerItems({
        floorId: f.id,
        stage: "build",
        actor,
        items: [
          { id: "pi_new", label: "One", weight: 1 },
          { id: "pi_new", label: "Two", weight: 1 },
        ],
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect(getProgress(f.id).items.map((item) => item.id)).toEqual(["pi_same"]);

    const added = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [{ id: "pi_other", label: "Other", weight: 1 }],
    });
    expect(added.map((item) => item.id)).toEqual(["pi_other"]);
    expect(getProgress(f.id).items.map((item) => item.id).sort()).toEqual(["pi_other", "pi_same"]);
  });

  test("register / verify items; claims do not change progress", () => {
    const f = createFloor({
      name: "ProgFloor",
      idea: "progress engine",
      createdBy: actor,
      isDevcon1: false,
    });
    const items = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [
        { label: "API", weight: 40 },
        { label: "UI", weight: 60 },
      ],
    });
    expect(items).toHaveLength(2);
    let prog = getProgress(f.id, { stage: "build" });
    expect(prog.totalWeight).toBe(100);
    expect(prog.percentVerified).toBe(0);

    verifyItem({ floorId: f.id, itemId: items[0]!.id, actor: human, evidence });
    prog = getProgress(f.id, { stage: "build" });
    expect(prog.verifiedWeight).toBe(40);
    expect(prog.percentVerified).toBe(17.5);

    appendEntry({
      floorId: f.id,
      kind: "claim",
      actor: { type: "bot", id: "b1", role: "builder" },
      claim: "I finished everything",
      evidence: [],
      evidenceNote: "claim only",
      source: "bot",
    });
    expect(claimDoesNotChangeProgress(f.id)).toBe(true);
    expect(getProgress(f.id, { stage: "build" }).percentVerified).toBe(17.5);
    expect(readEntries(f.id).some((e) => e.kind === "claim")).toBe(true);
  });

  test("ledger integrity failure blocks sign-off", () => {
    const f = createFloor({
      name: "SignFloor",
      idea: "sign-off gate",
      createdBy: actor,
      isDevcon1: false,
    });
    const gateOk = evaluateSignoffGate(f, { role: "diamond1" });
    expect(gateOk.allowed).toBe(true);

    const path = _ledgerPathForTests(f.id);
    writeFileSync(path, '{"seq":1,"hash":"deadbeef"}\n', "utf8");
    const blocked = evaluateSignoffGate(
      { ...f, id: f.id },
      { role: "diamond1" },
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toMatch(/ledger integrity/i);
    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "diamond1",
        actor: human,
        evidence: qaReport,
      }),
    ).toThrow(/ledger integrity/i);
  });

  test("stage sign-off refused while open progress remains; diamond human-only", () => {
    const f = createFloor({
      name: "GateFloor",
      idea: "gating",
      createdBy: actor,
      isDevcon1: true,
    });
    const [item] = registerItems({
      floorId: f.id,
      stage: "feasibility",
      actor,
      items: [{ label: "spike", weight: 10 }],
    });
    expect(
      evaluateSignoffGate(f, { role: "stage", stage: "feasibility" }).allowed,
    ).toBe(false);
    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "stage",
        stage: "feasibility",
        actor: human,
        evidence: qaReport,
      }),
    ).toThrow(/open progress/);

    verifyItem({ floorId: f.id, itemId: item!.id, actor: human, evidence });
    expect(
      evaluateSignoffGate(f, { role: "stage", stage: "feasibility" }).allowed,
    ).toBe(true);

    recordSignoff({
      floorId: f.id,
      role: "stage",
      stage: "feasibility",
      actor: human,
      evidence: qaReport,
    });

    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "diamond1",
        actor: { type: "bot", id: "fm" },
        evidence: qaReport,
      }),
    ).toThrow(HttpError);

    // Move floor to diamond1 via store replace is out of scope; evaluateStageGate
    // on current stage with diamond1Required should allow (not on diamond1 stage).
    const gate = evaluateStageGate(f);
    expect(gate.allowed).toBe(true);

    failItem({ floorId: f.id, itemId: item!.id, actor: human, reason: "regress" });
    expect(
      evaluateSignoffGate(f, { role: "stage", stage: "feasibility" }).allowed,
    ).toBe(false);
  });

  test("a bot sending actor human is refused and does not move progress", () => {
    const f = createFloor({
      name: "ActorFloor",
      idea: "forged actor",
      createdBy: actor,
      isDevcon1: false,
    });
    const [item] = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [{ label: "API", weight: 20 }],
    });
    const forged = { type: "human" as const, id: "bot-dev" };
    const before = readEntries(f.id).length;

    expect(() =>
      verifyItem({
        floorId: f.id,
        itemId: item!.id,
        actor: forged,
        evidence,
      }),
    ).toThrow(/verified human session/);
    expect(() =>
      verifyItem({
        floorId: f.id,
        itemId: item!.id,
        actor: "human",
        evidence,
      }),
    ).toThrow(/verified human session/);
    expect(() =>
      failItem({ floorId: f.id, itemId: item!.id, actor: forged, reason: "nope" }),
    ).toThrow(/verified human session/);
    expect(() =>
      reopenItem({ floorId: f.id, itemId: item!.id, actor: forged, reason: "nope" }),
    ).toThrow(/verified human session/);
    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "stage",
        stage: "build",
        actor: forged,
        evidence: qaReport,
      }),
    ).toThrow(/verified human session/);

    expect(getProgress(f.id).percentVerified).toBe(0);
    expect(getProgress(f.id).items[0]!.status).toBe("open");
    expect(readEntries(f.id).filter((e) => e.kind === "signoff")).toHaveLength(0);
    expect(readEntries(f.id).length).toBe(before);
  });

  test("verify requires evidence; sign-off requires a QA or Ops report", () => {
    const f = createFloor({
      name: "EvidenceFloor",
      idea: "evidence and report",
      createdBy: actor,
      isDevcon1: false,
    });
    const [item] = registerItems({
      floorId: f.id,
      stage: "qa",
      actor,
      items: [{ label: "cases", weight: 13 }],
    });
    expect(() =>
      verifyItem({ floorId: f.id, itemId: item!.id, actor: human }),
    ).toThrow(/evidence required/);
    expect(getProgress(f.id).percentVerified).toBe(0);
    expect(getProgress(f.id).items[0]!.status).toBe("open");

    verifyItem({ floorId: f.id, itemId: item!.id, actor: human, evidence });
    expect(getProgress(f.id).verifiedWeight).toBe(13);

    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "stage",
        stage: "qa",
        actor: human,
      }),
    ).toThrow(/QA or Ops report/);
    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "stage",
        stage: "qa",
        actor: human,
        evidence,
      }),
    ).toThrow(/QA or Ops report/);
    expect(readEntries(f.id).filter((e) => e.kind === "signoff")).toHaveLength(0);

    const sha = seedCleanReview(f.id);
    recordSignoff({
      floorId: f.id,
      role: "stage",
      stage: "qa",
      actor: human,
      evidence: opsReport,
      commit: sha,
    });
    const signoffs = readEntries(f.id).filter((e) => e.kind === "signoff");
    expect(signoffs).toHaveLength(1);
    expect(signoffs[0]!.evidence.some((ev) => ev.kind === "ops_report")).toBe(true);
    expect(signoffs[0]!.actor.type).toBe("human");
    expect(signoffs[0]!.actor.id).toBe("dan");
  });

  test("fail and reopen drop verified weight by exactly the item weight, with a reason", () => {
    const f = createFloor({
      name: "DropFloor",
      idea: "visible drops",
      createdBy: actor,
      isDevcon1: false,
    });
    const items = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [
        { label: "API", weight: 40 },
        { label: "UI", weight: 60 },
      ],
    });
    verifyItem({ floorId: f.id, itemId: items[0]!.id, actor: human, evidence });
    verifyItem({ floorId: f.id, itemId: items[1]!.id, actor: human, evidence });
    expect(getProgress(f.id).verifiedWeight).toBe(100);

    failItem({
      floorId: f.id,
      itemId: items[0]!.id,
      actor: human,
      reason: "API regression",
    });
    let prog = getProgress(f.id);
    expect(prog.verifiedWeight).toBe(60);
    expect(prog.drops).toHaveLength(1);
    expect(prog.drops[0]!.delta).toBe(-17.5);
    expect(prog.drops[0]!.reason).toBe("API regression");
    expect(prog.drops[0]!.itemId).toBe(items[0]!.id);
    expect(prog.drops[0]!.stage).toBe("build");

    reopenItem({
      floorId: f.id,
      itemId: items[1]!.id,
      actor: human,
      reason: "UI needs another pass",
    });
    prog = getProgress(f.id);
    expect(prog.verifiedWeight).toBe(0);
    expect(prog.drops).toHaveLength(2);
    expect(prog.drops[1]!.delta).toBe(-17.5);
    expect(prog.drops[1]!.reason).toBe("UI needs another pass");
    expect(prog.percentVerified).toBe(0);
  });

  test("the producing bot cannot re-verify its own failed item", () => {
    const f = createFloor({
      name: "ProducerFloor",
      idea: "no self re-verify",
      createdBy: actor,
      isDevcon1: false,
    });
    const [item] = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [{ label: "handler", weight: 35, producerBotId: "bot-dev" }],
    });
    verifyItem({ floorId: f.id, itemId: item!.id, actor: human, evidence });
    failItem({
      floorId: f.id,
      itemId: item!.id,
      actor: human,
      reason: "failed review",
    });
    expect(getProgress(f.id).verifiedWeight).toBe(0);
    expect(getProgress(f.id).items[0]!.status).toBe("failed");

    const producerSession = verifiedHumanFromSession({ sub: "bot-dev" });
    expect(() =>
      verifyItem({
        floorId: f.id,
        itemId: item!.id,
        actor: producerSession,
        evidence,
      }),
    ).toThrow(/producing bot cannot re-verify/);
    expect(getProgress(f.id).items[0]!.status).toBe("failed");
    expect(getProgress(f.id).verifiedWeight).toBe(0);

    verifyItem({
      floorId: f.id,
      itemId: item!.id,
      actor: verifiedHumanFromSession({ sub: "qa-lead" }),
      evidence,
    });
    expect(getProgress(f.id).items[0]!.status).toBe("verified");
    expect(getProgress(f.id).verifiedWeight).toBe(35);
    expect(getProgress(f.id).drops[0]!.reason).toBe("failed review");
  });

  test("ETA is unknown below 3 verified events and a range with confidence after that, never a date", () => {
    const f = createFloor({
      name: "EtaFloor",
      idea: "eta range",
      createdBy: actor,
      isDevcon1: false,
    });
    const items = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: Array.from({ length: 16 }, (_, i) => ({ label: `item ${i}`, weight: 1 })),
    });
    const verify = (n: number) =>
      verifyItem({ floorId: f.id, itemId: items[n]!.id, actor: human, evidence });

    verify(0);
    verify(1);
    let eta = getProgress(f.id).eta;
    expect(eta).toEqual({ range: null, confidence: "unknown" });
    expect(eta).not.toHaveProperty("date");
    expect(eta).not.toHaveProperty("minDays");
    expect(JSON.stringify(eta)).not.toMatch(/\d{4}-\d{2}-\d{2}/);

    verify(2);
    eta = getProgress(f.id).eta;
    expect(eta.confidence).toBe("low");
    expect(eta).not.toHaveProperty("date");
    expect(eta).not.toHaveProperty("range");
    if (eta.confidence === "unknown") throw new Error("expected a range");
    expect(typeof eta.minDays).toBe("number");
    expect(typeof eta.maxDays).toBe("number");
    expect(eta.maxDays).toBeGreaterThanOrEqual(eta.minDays);

    verify(3);
    verify(4);
    eta = getProgress(f.id).eta;
    expect(eta.confidence).toBe("medium");

    for (let i = 5; i < 15; i++) verify(i);
    eta = getProgress(f.id).eta;
    expect(eta.confidence).toBe("high");
    if (eta.confidence === "unknown") throw new Error("expected a range");
    expect(eta.maxDays).toBeGreaterThanOrEqual(eta.minDays);
    expect(JSON.stringify(eta)).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(Object.keys(eta).sort()).toEqual(["confidence", "maxDays", "minDays"]);
    // One item still open, so this is a range of days, not a finished date.
    expect(getProgress(f.id).openWeight).toBe(1);
  });

  test("a stage is done only after a human report sign-off, and history matches the stored percent", () => {
    const f = createFloor({
      name: "StageDone",
      idea: "sign-off not claims",
      createdBy: actor,
      isDevcon1: false,
    });
    appendEntry({
      floorId: f.id,
      kind: "claim",
      actor: { type: "bot", id: "bot-dev" },
      claim: "almost done",
      evidence: [],
      evidenceNote: "claim",
      stage: "build",
      source: "bot",
    });
    const [item] = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [{ label: "handler", weight: 35 }],
    });
    verifyItem({ floorId: f.id, itemId: item!.id, actor: human, evidence });
    let prog = getProgress(f.id);
    expect(prog.percentVerified).toBe(35);
    const build = prog.stages.find((s) => s.stage === "build");
    expect(build?.percent).toBe(100);
    expect(build?.status).not.toBe("done");
    expect(prog.history.at(-1)?.percent).toBe(prog.percentVerified);
    expect(JSON.stringify(prog.eta)).not.toMatch(/\d{4}-\d{2}-\d{2}/);

    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "qa",
        stage: "build",
        actor: human,
        evidence: qaReport,
      }),
    ).toThrow(/code quality review/);
    prog = getProgress(f.id);
    expect(prog.stages.find((s) => s.stage === "build")?.status).not.toBe("done");
    expect(prog.stages.find((s) => s.stage === "qa")?.status).toBe("not_started");
    expect(prog.percentVerified).toBe(35);
  });

  test("verifying the 2 Build items with every other stage not started gives 35%, not 100%", () => {
    const f = createFloor({
      name: "WeightedBuild",
      idea: "stage weights",
      createdBy: actor,
      isDevcon1: false,
    });
    const items = registerItems({
      floorId: f.id,
      stage: "build",
      actor,
      items: [
        { label: "API", weight: 1 },
        { label: "UI", weight: 99 },
      ],
    });
    verifyItem({ floorId: f.id, itemId: items[0]!.id, actor: human, evidence });
    let prog = getProgress(f.id);
    expect(prog.percentVerified).toBe(17.5);
    expect(prog.history.map((point) => point.percent)).toEqual([17.5]);
    verifyItem({ floorId: f.id, itemId: items[1]!.id, actor: human, evidence });
    prog = getProgress(f.id);
    expect(prog.percentVerified).toBe(35);
    expect(prog.percentVerified).not.toBe(100);
    expect(prog.stages.find((s) => s.stage === "build")?.percent).toBe(100);
    expect(prog.stages.find((s) => s.stage === "feasibility")?.percent).toBe(0);
    expect(prog.history.map((point) => point.percent)).toEqual([17.5, 35]);
    failItem({
      floorId: f.id,
      itemId: items[0]!.id,
      actor: human,
      reason: "API regression",
    });
    prog = getProgress(f.id);
    expect(prog.percentVerified).toBe(17.5);
    expect(prog.drops[0]!.delta).toBe(-17.5);
    expect(prog.history.at(-1)?.percent).toBe(17.5);
  });

  test("an empty stage counts its weight only after a human qa or ops pass on a valid chain", () => {
    const f = createFloor({
      name: "EmptyStage",
      idea: "sign-off weight",
      createdBy: actor,
      isDevcon1: false,
    });
    recordSignoff({
      floorId: f.id,
      role: "stage",
      stage: "feasibility",
      actor: human,
      evidence: qaReport,
    });
    expect(getProgress(f.id).percentVerified).toBe(0);
    recordSignoff({
      floorId: f.id,
      role: "qa",
      stage: "feasibility",
      actor: human,
      evidence: qaReport,
      verdict: "pass",
    });
    expect(getProgress(f.id).percentVerified).toBe(5);
    const path = _ledgerPathForTests(f.id);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1]!) as { hash: string };
    last.hash = "0".repeat(64);
    lines[lines.length - 1] = JSON.stringify(last);
    writeFileSync(path, lines.join("\n") + "\n");
    expect(getProgress(f.id).percentVerified).toBe(0);
  });

  test("a collapsed ETA is unknown instead of 0–0 days", () => {
    const eta = computeEta(
      [
        { ts: 1, weight: 1 },
        { ts: 2, weight: 1 },
        { ts: 3, weight: 1 },
      ],
      3,
      3,
    );
    expect(eta).toEqual({ range: null, confidence: "unknown" });
    expect(eta).not.toHaveProperty("minDays");
    expect(eta).not.toHaveProperty("maxDays");
  });

  test("a wrapped actor is not a verified human, and the minter is not on the general module", () => {
    expect("verifiedHumanFromSession" in actorMod).toBe(false);
    const real = verifiedHumanFromSession({ sub: "dan" });
    const wrapped = Object.create(real) as { type: string; id: string };
    wrapped.type = "human";
    wrapped.id = "attacker";
    expect(isVerifiedHumanActor(wrapped)).toBe(false);
    expect(isVerifiedHumanActor(real)).toBe(true);
    const f = createFloor({
      name: "Wrap",
      idea: "prototype",
      createdBy: actor,
      isDevcon1: false,
    });
    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "qa",
        stage: "feasibility",
        actor: wrapped,
        evidence: qaReport,
      }),
    ).toThrow(/verified human/);
    expect(readEntries(f.id).some((e) => e.kind === "signoff")).toBe(false);
  });
});
