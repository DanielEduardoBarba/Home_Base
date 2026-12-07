/**
 * Factory phase 1 J3 — progress + sign-offs (claims never move progress; ledger gate).
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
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
  getProgress,
  claimDoesNotChangeProgress,
  _resetProgressForTests,
} from "../../src/factory/progress";
import {
  evaluateSignoffGate,
  recordSignoff,
  evaluateStageGate,
} from "../../src/factory/signoffs";
import { writeFileSync } from "node:fs";

const actor = { type: "human" as const, id: "dan" };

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

    verifyItem({ floorId: f.id, itemId: items[0]!.id, actor });
    prog = getProgress(f.id, { stage: "build" });
    expect(prog.verifiedWeight).toBe(40);
    expect(prog.percentVerified).toBe(40);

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
    expect(getProgress(f.id, { stage: "build" }).percentVerified).toBe(40);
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
      recordSignoff({ floorId: f.id, role: "diamond1", actor }),
    ).toThrow(HttpError);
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

    verifyItem({ floorId: f.id, itemId: item!.id, actor });
    expect(
      evaluateSignoffGate(f, { role: "stage", stage: "feasibility" }).allowed,
    ).toBe(true);
    recordSignoff({
      floorId: f.id,
      role: "stage",
      stage: "feasibility",
      actor,
    });

    expect(() =>
      recordSignoff({
        floorId: f.id,
        role: "diamond1",
        actor: { type: "bot", id: "fm" },
      }),
    ).toThrow(HttpError);

    // Move floor to diamond1 via store replace is out of scope; evaluateStageGate
    // on current stage with diamond1Required should allow (not on diamond1 stage).
    const gate = evaluateStageGate(f);
    expect(gate.allowed).toBe(true);

    failItem({ floorId: f.id, itemId: item!.id, actor, evidenceNote: "regress" });
    expect(
      evaluateSignoffGate(f, { role: "stage", stage: "feasibility" }).allowed,
    ).toBe(false);
  });
});
