/**
 * Factory phase 1 J2 — Floor settings, DevCon1 defaults, instance lock, scrub.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  createFloor,
  getFloor,
  renameFloor,
  _resetFloorsForTests,
} from "../../src/factory/floors";
import { _resetLedgerForTests, readEntries } from "../../src/factory/ledger";
import {
  _setFactoryInstanceForTests,
} from "../../src/factory/instance";
import {
  applySettingsPatch,
  defaultsFor,
  validateSettings,
} from "../../src/factory/settings";

const FLOORS_STORE = () => join(RUNTIME_DIR, "factory_floors.json");
const PLANTED_SK = "sk-abcdefghijklmnopqrstuvwxyz012345";
const PLANTED_GHP = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const PLANTED_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb";

const actor = { type: "human" as const, id: "dan" };
const botActor = { type: "bot" as const, id: "bot_fm", role: "floor_manager" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
});

afterEach(() => {
  _setFactoryInstanceForTests(undefined);
});

function expectDevcon1Defaults(s: Record<string, unknown>) {
  expect(s.defaultModel).toBe("auto");
  expect(s.auditorRetries).toBe(2);
  expect(s.auditorEnabled).toBe(false);
  expect(s.recursiveMaxRounds).toBe(3);
  expect(s.autoCreateBots).toBe(true);
  expect(s.createSecrets).toBe(true);
  expect(s.vaultAccountLookup).toBe(true);
  expect(s.browserAccountCreation).toBe(true);
  expect(s.setupCredentials).toBe(true);
  expect(s.newPaidAccounts).toBe(false);
  expect(s.autoMergeDevelopmentGrok).toBe(false);
  expect(s.autoDeployTest).toBe(true);
  expect(s.autoMergeDevelopmentMain).toBe(false);
  expect(s.autoStoreSubmit).toBe(false);
  expect(s.autoRollback).toBe(true);
  expect(s.assetsViaChatGpt).toBe(true);
  expect(s.spendWithoutAsking).toBe(false);
  expect(s.mailerEscalations).toBe(true);
  expect(s.diamond1Required).toBe(true);
  expect(s.diamond2Required).toBe(true);
  expect(s.environmentScope).toEqual(["test", "staging"]);
}

function expectProductDefaults(s: Record<string, unknown>) {
  expect(s.defaultModel).toBe("auto");
  expect(s.auditorRetries).toBe(2);
  expect(s.auditorEnabled).toBe(false);
  expect(s.recursiveMaxRounds).toBe(3);
  expect(s.autoCreateBots).toBe(true);
  expect(s.createSecrets).toBe(true);
  expect(s.vaultAccountLookup).toBe(true);
  expect(s.browserAccountCreation).toBe(true);
  expect(s.setupCredentials).toBe(true);
  expect(s.newPaidAccounts).toBe(false);
  expect(s.autoMergeDevelopmentGrok).toBe(false);
  expect(s.autoDeployTest).toBe(true);
  expect(s.autoMergeDevelopmentMain).toBe(false);
  expect(s.autoStoreSubmit).toBe(false);
  expect(s.autoRollback).toBe(true);
  expect(s.assetsViaChatGpt).toBe(true);
  expect(s.spendWithoutAsking).toBe(false);
  expect(s.mailerEscalations).toBe(true);
  expect(s.diamond1Required).toBe(true);
  expect(s.diamond2Required).toBe(false);
}

describe("factory settings defaults + instance lock", () => {
  test("autoMergeDevelopmentGrok is off for both Floor types until confirm", () => {
    expect(defaultsFor(true).autoMergeDevelopmentGrok).toBe(false);
    expect(defaultsFor(false).autoMergeDevelopmentGrok).toBe(false);
  });

  test("both default sets exactly per §4.3 / Manny list", () => {
    expectDevcon1Defaults(defaultsFor(true) as unknown as Record<string, unknown>);
    expectProductDefaults(defaultsFor(false) as unknown as Record<string, unknown>);
    validateSettings(defaultsFor(true));
    validateSettings(defaultsFor(false));
  });

  test("omit flag → on + DevCon1 defaults", () => {
    const f = createFloor({
      name: "OmitFlag",
      idea: "default on",
      createdBy: actor,
    });
    expect(f.isDevcon1).toBe(true);
    expectDevcon1Defaults(f.settings as unknown as Record<string, unknown>);
  });

  test("on a DevCon1 instance, create/PATCH off is refused and flag stays on", () => {
    _setFactoryInstanceForTests(true);
    expect(() =>
      createFloor({
        name: "LockedOff",
        idea: "should fail",
        createdBy: actor,
        isDevcon1: false,
      }),
    ).toThrow();

    const f = createFloor({
      name: "LockedOn",
      idea: "forced on",
      createdBy: actor,
    });
    expect(f.isDevcon1).toBe(true);
    expectDevcon1Defaults(f.settings as unknown as Record<string, unknown>);

    expect(() =>
      applySettingsPatch(f.id, { isDevcon1: false }, { actor }),
    ).toThrow();
    expect(getFloor(f.id)?.isDevcon1).toBe(true);
  });

  test("on a non-DevCon1 instance, explicit off yields product defaults and is editable", () => {
    _setFactoryInstanceForTests(false);
    const off = createFloor({
      name: "ProductFloor",
      idea: "explicit off",
      createdBy: actor,
      isDevcon1: false,
    });
    expect(off.isDevcon1).toBe(false);
    expectProductDefaults(off.settings as unknown as Record<string, unknown>);

    const flipped = applySettingsPatch(
      off.id,
      { isDevcon1: true },
      { actor },
    );
    expect(flipped.isDevcon1).toBe(true);
    expectDevcon1Defaults(flipped.settings as unknown as Record<string, unknown>);

    const back = applySettingsPatch(
      off.id,
      { isDevcon1: false },
      { actor, confirmAutoMergeDevelopmentGrok: true, confirmRestricted: true },
    );
    expect(back.isDevcon1).toBe(false);
    expectProductDefaults(back.settings as unknown as Record<string, unknown>);
  });

  test("Diamond 2 on for DevCon1, off for product", () => {
    expect(defaultsFor(true).diamond2Required).toBe(true);
    expect(defaultsFor(false).diamond2Required).toBe(false);
  });

  test("defaults persist after reload", () => {
    const f = createFloor({
      name: "Persist",
      idea: "reload",
      createdBy: actor,
    });
    const got = getFloor(f.id)!;
    expect(got.isDevcon1).toBe(true);
    expectDevcon1Defaults(got.settings as unknown as Record<string, unknown>);

    const patched = applySettingsPatch(
      f.id,
      { autoRollback: false },
      { actor },
    );
    expect(patched.settings.autoRollback).toBe(false);
    expect(getFloor(f.id)?.settings.autoRollback).toBe(false);
  });

  test("restricted toggle needs confirmRestricted", () => {
    const f = createFloor({
      name: "Restricted",
      idea: "confirm",
      createdBy: actor,
    });
    expect(f.settings.spendWithoutAsking).toBe(false);

    let err: unknown;
    try {
      applySettingsPatch(f.id, { spendWithoutAsking: true }, { actor });
    } catch (e) {
      err = e;
    }
    expect(err).toBeTruthy();
    expect((err as { status: number }).status).toBe(403);
    expect(getFloor(f.id)?.settings.spendWithoutAsking).toBe(false);

    expect(() =>
      applySettingsPatch(
        f.id,
        { spendWithoutAsking: true },
        { actor, confirmRestricted: true },
      ),
    ).toThrow(/phase 1/);
    expect(getFloor(f.id)?.settings.spendWithoutAsking).toBe(false);

    // Turning diamond2 off is restricted on DevCon1
    expect(() =>
      applySettingsPatch(f.id, { diamond2Required: false }, { actor }),
    ).toThrow();
    const d2 = applySettingsPatch(
      f.id,
      { diamond2Required: false },
      { actor, confirmRestricted: true },
    );
    expect(d2.settings.diamond2Required).toBe(false);

    const entries = readEntries(f.id).filter((e) => e.kind === "setting_changed");
    expect(entries.length).toBeGreaterThanOrEqual(1);
    for (const e of entries) {
      expect(e.data?.key).toBeTruthy();
      expect(JSON.stringify(e)).not.toMatch(/sk-|ghp_|Bearer /i);
    }
  });

  test("only a human actor may change settings (F1-AC11 store half)", () => {
    const f = createFloor({
      name: "HumanOnly",
      idea: "bots cannot",
      createdBy: actor,
    });
    expect(() =>
      applySettingsPatch(f.id, { autoRollback: false }, { actor: botActor }),
    ).toThrow();
    expect(getFloor(f.id)?.settings.autoRollback).toBe(true);
  });

  test("spend-cap figure does not refuse a settings write (F1-AC31)", () => {
    const f = createFloor({
      name: "CapDisplay",
      idea: "no enforce",
      createdBy: actor,
      spendCap: { value: 10, period: "month" },
    });
    const patched = applySettingsPatch(
      f.id,
      { autoRollback: false },
      { actor, spend: 999_999 },
    );
    expect(patched.settings.autoRollback).toBe(false);
    expect(patched.status).toBe("active");
  });

  test("stageWeights must sum to 100; ranges validated", () => {
    const f = createFloor({
      name: "Weights",
      idea: "validate",
      createdBy: actor,
    });
    expect(() =>
      applySettingsPatch(
        f.id,
        { stageWeights: { build: 40, qa: 40 } },
        { actor },
      ),
    ).toThrow();
    const ok = applySettingsPatch(
      f.id,
      { stageWeights: { build: 40, qa: 60 } },
      { actor },
    );
    expect(ok.settings.stageWeights).toEqual({ build: 40, qa: 60 });

    expect(() =>
      applySettingsPatch(f.id, { auditorRetries: 99 }, { actor }),
    ).toThrow();
    expect(() =>
      applySettingsPatch(f.id, { recursiveMaxRounds: 0 }, { actor }),
    ).toThrow();
  });

  test("F1-AC16: planted secrets on settings-update and rename never reach store/return", () => {
    const f = createFloor({
      name: "ScrubPaths",
      idea: "scrub writes",
      createdBy: actor,
    });

    const patched = applySettingsPatch(
      f.id,
      {
        autoRollback: true,
        note: `keep ${PLANTED_SK} and ${PLANTED_GHP} and ${PLANTED_BEARER}`,
      } as never,
      { actor },
    );
    expect(JSON.stringify(patched.settings)).not.toContain(PLANTED_SK);
    expect(JSON.stringify(patched.settings)).not.toContain(PLANTED_GHP);
    expect(JSON.stringify(patched.settings)).not.toMatch(/Bearer\s+eyJ/);
    expect(JSON.stringify(patched.settings)).toContain("[redacted]");

    const dirtyName = `N ${PLANTED_SK.slice(0, 18)} ${PLANTED_GHP.slice(0, 24)} Bearer t`;
    expect(dirtyName.length).toBeLessThanOrEqual(64);
    const renamed = renameFloor(f.id, dirtyName, actor);
    expect(renamed.name).not.toContain("sk-");
    expect(renamed.name).not.toContain("ghp_");
    expect(renamed.name).not.toMatch(/Bearer\s+\S/i);

    const storeRaw = readFileSync(FLOORS_STORE(), "utf8");
    expect(storeRaw).not.toContain(PLANTED_SK);
    expect(storeRaw).not.toContain(PLANTED_GHP);
    expect(storeRaw).not.toMatch(/Bearer\s+eyJ/);
    expect(storeRaw).not.toContain("Bearer t");

    const got = getFloor(f.id)!;
    expect(JSON.stringify(got)).not.toContain(PLANTED_SK);
    expect(JSON.stringify(got)).not.toContain(PLANTED_GHP);
  });

  test("enabling auto-merge to development_grok requires confirm; turning it off does not", () => {
    const floor = createFloor({
      name: "MergeConfirm",
      idea: "confirm enable",
      createdBy: actor,
      isDevcon1: true,
    });
    expect(floor.settings.autoMergeDevelopmentGrok).toBe(false);
    expect(() =>
      applySettingsPatch(floor.id, { autoMergeDevelopmentGrok: true }, { actor }),
    ).toThrow(/confirm required/);
    expect(getFloor(floor.id)!.settings.autoMergeDevelopmentGrok).toBe(false);
    const typed = applySettingsPatch(
      floor.id,
      { autoMergeDevelopmentGrok: true },
      { actor, confirmAutoMergeDevelopmentGrok: true },
    );
    expect(typed.settings.autoMergeDevelopmentGrok).toBe(true);
    const off = applySettingsPatch(floor.id, { autoMergeDevelopmentGrok: false }, { actor });
    expect(off.settings.autoMergeDevelopmentGrok).toBe(false);
  });
});
