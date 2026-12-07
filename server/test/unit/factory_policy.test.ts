/**
 * Factory phase 1 J2 — evaluateFloorAction (F1-AC30 / AC31 / AC15 policy).
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  createFloor,
  getFloor,
  _resetFloorsForTests,
} from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { applySettingsPatch } from "../../src/factory/settings";
import {
  EVALUATE_FLOOR_ACTION_CALL_SITES,
  evaluateFloorAction,
} from "../../src/factory/policy";

const actor = { type: "human" as const, id: "dan" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
});

afterEach(() => {
  _setFactoryInstanceForTests(undefined);
});

describe("factory policy evaluator", () => {
  test("list-of-automation-call-sites is initially empty (later phases register)", () => {
    // Documented registry: every future production caller of evaluateFloorAction
    // must append an id here. Phase 1 runs none of the automations.
    expect(Array.isArray(EVALUATE_FLOOR_ACTION_CALL_SITES)).toBe(true);
    expect(EVALUATE_FLOOR_ACTION_CALL_SITES).toEqual([]);
  });

  test("DevCon1 production deploy/secret/credential-setup refused", () => {
    const f = createFloor({
      name: "PolicyDev1",
      idea: "gates",
      createdBy: actor,
    });
    expect(f.isDevcon1).toBe(true);

    expect(
      evaluateFloorAction(f, { action: "productionDeploy", env: "production" })
        .allowed,
    ).toBe(false);
    expect(
      evaluateFloorAction(f, { action: "deploy", env: "production" }).allowed,
    ).toBe(false);
    expect(
      evaluateFloorAction(f, { action: "createSecrets", env: "production" })
        .allowed,
    ).toBe(false);
    expect(
      evaluateFloorAction(f, { action: "setupCredentials", env: "production" })
        .allowed,
    ).toBe(false);

    // test/staging still allowed while toggles are on
    expect(
      evaluateFloorAction(f, { action: "createSecrets", env: "test" }).allowed,
    ).toBe(true);
    expect(
      evaluateFloorAction(f, { action: "setupCredentials", env: "staging" })
        .allowed,
    ).toBe(true);
    expect(
      evaluateFloorAction(f, { action: "autoDeployTest", env: "test" }).allowed,
    ).toBe(true);
  });

  test("spend-without-asking and paid-account actions refused while toggles off", () => {
    const f = createFloor({
      name: "PolicySpend",
      idea: "off toggles",
      createdBy: actor,
    });
    expect(f.settings.spendWithoutAsking).toBe(false);
    expect(f.settings.newPaidAccounts).toBe(false);

    const spend = evaluateFloorAction(f, { action: "spendWithoutAsking" });
    expect(spend.allowed).toBe(false);
    expect(spend.reason).toContain("spendWithoutAsking");

    const paid = evaluateFloorAction(f, { action: "newPaidAccounts" });
    expect(paid.allowed).toBe(false);

    const alias = evaluateFloorAction(f, { action: "createPaidAccount" });
    expect(alias.allowed).toBe(false);

    expect(() =>
      applySettingsPatch(
        f.id,
        { spendWithoutAsking: true, newPaidAccounts: true },
        { actor, confirmRestricted: true },
      ),
    ).toThrow(/phase 1/);
    expect(getFloor(f.id)!.settings.spendWithoutAsking).toBe(false);
    expect(getFloor(f.id)!.settings.newPaidAccounts).toBe(false);
  });

  test("main merge / store submit refused while off on DevCon1", () => {
    const f = createFloor({
      name: "PolicyMerge",
      idea: "merge gates",
      createdBy: actor,
    });
    expect(
      evaluateFloorAction(f, { action: "autoMergeDevelopmentMain" }).allowed,
    ).toBe(false);
    expect(
      evaluateFloorAction(f, { action: "autoStoreSubmit" }).allowed,
    ).toBe(false);
    // DevCon1: autoMergeDevelopmentGrok stays OFF until phase 2 Auditor gate.
    expect(
      evaluateFloorAction(f, { action: "autoMergeDevelopmentGrok" }).allowed,
    ).toBe(false);
  });

  test("Home Base target is refused (F1-AC30)", () => {
    const f = createFloor({
      name: "PolicyHB",
      idea: "no self target",
      createdBy: actor,
    });
    const res = evaluateFloorAction(f, {
      action: "autoDeployTest",
      env: "test",
      target: { projectId: "home_base" },
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/Home Base/i);

    const ok = evaluateFloorAction(f, {
      action: "autoDeployTest",
      env: "test",
      target: { projectId: "fixture_app", path: "/tmp/fixture-repo-xyz" },
    });
    expect(ok.allowed).toBe(true);
  });

  test("spend-cap figure does not refuse (F1-AC31)", () => {
    const f = createFloor({
      name: "PolicyCap",
      idea: "display only",
      createdBy: actor,
      spendCap: { value: 1 },
      isDevcon1: false,
    });
    // Over the shown cap with an action that stays on. Grok auto-merge is off until confirm.
    const res = evaluateFloorAction(f, {
      action: "autoCreateBots",
      spend: 1_000_000,
    });
    expect(res.allowed).toBe(true);
    expect(f.status).toBe("active");
  });

  test("scope chips present for DevCon1-scoped actions", () => {
    const f = createFloor({
      name: "PolicyScope",
      idea: "chips",
      createdBy: actor,
    });
    const res = evaluateFloorAction(f, {
      action: "createSecrets",
      env: "test",
    });
    expect(res.scope?.environments).toEqual(["test", "staging"]);

    const acct = evaluateFloorAction(f, {
      action: "vaultAccountLookup",
      accountKind: "paid",
    });
    expect(acct.allowed).toBe(false);
    expect(acct.scope?.accountKinds).toEqual(["free", "test"]);
  });

  test("product floor allows spend/paid by default", () => {
    const f = createFloor({
      name: "PolicyProduct",
      idea: "product defaults",
      createdBy: actor,
      isDevcon1: false,
    });
    expect(f.settings.spendWithoutAsking).toBe(false);
    expect(f.settings.diamond2Required).toBe(false);
    expect(
      evaluateFloorAction(f, { action: "spendWithoutAsking" }).allowed,
    ).toBe(false);
    expect(evaluateFloorAction(f, { action: "newPaidAccounts" }).allowed).toBe(
      false,
    );
  });

  test("unknown action names are rejected with 400", () => {
    const f = createFloor({
      name: "PolicyUnknown",
      idea: "unknown action",
      createdBy: actor,
      isDevcon1: false,
    });
    let err: unknown;
    try {
      evaluateFloorAction(f, { action: "notARealAction" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect(evaluateFloorAction(f, { action: "" }).allowed).toBe(false);
  });
});
