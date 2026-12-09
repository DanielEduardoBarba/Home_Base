/**
 * Phase 5 defaults: features off, caps stay 0.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests } from "../../src/bots";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { applySettingsPatch, defaultsFor } from "../../src/factory/settings";
import { PHASE5_DEFAULT_CAPS } from "../../src/factory_phase5";
import { _resetPhase5ForTests, startFinalProving } from "../../src/factory_proving";

const actor = { type: "human" as const, id: "owner" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetPhase5ForTests();
  _setFactoryInstanceForTests(false);
});

describe("phase 5 defaults", () => {
  test("features default off on an own floor and caps stay 0", () => {
    expect(PHASE5_DEFAULT_CAPS.spend).toBe(0);
    expect(PHASE5_DEFAULT_CAPS.runs).toBe(0);
    expect(defaultsFor(true).finalProvingEnabled).toBe(false);
    expect(defaultsFor(true).changeLanesEnabled).toBe(false);
    expect(defaultsFor(true).phase5SpendCap).toBe(0);
    expect(defaultsFor(true).phase5RunCap).toBe(0);
    expect(defaultsFor(false).finalProvingEnabled).toBe(false);
    expect(defaultsFor(false).changeLanesEnabled).toBe(false);

    const floor = createFloor({
      name: "Own floor",
      idea: "phase 5 stays off",
      createdBy: actor,
      isDevcon1: true,
      settings: { finalProvingEnabled: true, phase5SpendCap: 5, phase5RunCap: 9 },
    });
    expect(floor.isDevcon1).toBe(true);
    expect(floor.settings.finalProvingEnabled).toBe(false);
    expect(floor.settings.changeLanesEnabled).toBe(false);
    expect(floor.settings.phase5SpendCap).toBe(0);
    expect(floor.settings.phase5RunCap).toBe(0);
    expect(floor.spendCap).toBeUndefined();

    expect(() =>
      startFinalProving({
        floorId: floor.id,
        actor,
        floorDone: true,
        personas: [{ id: "p1", label: "test-buyer" }],
        journeys: [{ id: "j1", name: "Home", criterionIds: ["c1"], screenIds: ["home"] }],
        criteria: [{ id: "c1", evidence: [{ kind: "log", ref: "logs/c1.txt" }] }],
      }),
    ).toThrow(/final proving is off/);

    expect(() =>
      applySettingsPatch(floor.id, { phase5SpendCap: 1 }, { actor }),
    ).toThrow(/phase 5 caps stay 0/);
    expect(getFloor(floor.id)?.settings.phase5SpendCap).toBe(0);
    expect(getFloor(floor.id)?.spendCap).toBeUndefined();
  });
});
