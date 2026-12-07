/**
 * Factory phase 1 J1 — Floor store (create/list/archive/restore, module shape, AC30).
 */
import { describe, expect, test, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUNDLE_ROOT, ROOT, RUNTIME_DIR } from "../../src/config";
import { _resetBotsStoreForTests } from "../../src/bots";
import * as floorsMod from "../../src/factory/floors";
import {
  archiveFloor,
  createFloor,
  getFloor,
  isHomeBaseTarget,
  listFloors,
  restoreFloor,
  _resetFloorsForTests,
  _setFloorManagerCreateForTests,
  type SecretRef,
} from "../../src/factory/floors";
import { getFloorManager } from "../../src/factory/bots";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";

const FLOORS_STORE = () => join(RUNTIME_DIR, "factory_floors.json");
const PLANTED_SK = "sk-abcdefghijklmnopqrstuvwxyz012345";
const PLANTED_GHP = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const PLANTED_BEARER = "Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb";

const actor = { type: "human" as const, id: "dan" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
});

describe("factory floors store", () => {
  test("create / list / archive / restore, including repeat", () => {
    const f = createFloor({
      name: "ClockTrakr",
      idea: "Track billable hours for consultants",
      createdBy: actor,
    });
    expect(f.id.startsWith("fl_")).toBe(true);
    expect(f.name).toBe("ClockTrakr");
    expect(f.idea).toContain("billable");
    expect(f.status).toBe("active");
    expect(f.stage).toBe("feasibility");
    expect(f.isDevcon1).toBe(true);
    expect(f.createdBy).toEqual(actor);
    // floor_created + Floor Manager bot_added (F1-AC28)
    expect(f.ledgerHead.seq).toBeGreaterThanOrEqual(2);
    expect(getFloorManager(f.id)?.hidden).toBe(true);

    expect(listFloors().map((x) => x.id)).toContain(f.id);
    expect(getFloor(f.id)?.id).toBe(f.id);

    const archived = archiveFloor(f.id, actor);
    expect(archived.status).toBe("archived");
    expect(listFloors().map((x) => x.id)).not.toContain(f.id);
    expect(listFloors({ includeArchived: true }).map((x) => x.id)).toContain(f.id);
    expect(getFloor(f.id)?.status).toBe("archived");

    const restored = restoreFloor(f.id, actor);
    expect(restored.status).toBe("active");
    expect(listFloors().map((x) => x.id)).toContain(f.id);

    // Repeat archive → restore
    archiveFloor(f.id, actor);
    restoreFloor(f.id, actor);
    archiveFloor(f.id, actor);
    const again = restoreFloor(f.id, actor);
    expect(again.id).toBe(f.id);
    expect(again.status).toBe("active");

    const entries = readEntries(f.id);
    expect(entries.length).toBeGreaterThanOrEqual(5); // create + 2*(archive+restore) + extra archive/restore
    expect(entries[0]!.kind).toBe("floor_created");
    expect(entries.every((e, i) => e.seq === i + 1)).toBe(true);
  });

  test("module-shape: no export named delete, update, or remove", () => {
    const names = Object.keys(floorsMod);
    expect(names).not.toContain("delete");
    expect(names).not.toContain("update");
    expect(names).not.toContain("remove");
    for (const n of names) {
      expect(n.toLowerCase().includes("delete")).toBe(false);
      expect(/^update/i.test(n)).toBe(false);
      expect(/^remove/i.test(n)).toBe(false);
    }
  });

  test("missing name or idea → 400", () => {
    expect(() =>
      createFloor({ name: "", idea: "x", createdBy: actor }),
    ).toThrow();
    expect(() =>
      createFloor({ name: "x", idea: "", createdBy: actor }),
    ).toThrow();
  });

  test("isDevcon1 defaults on; can be set off when given", () => {
    const on = createFloor({
      name: "OnFlag",
      idea: "default flag",
      createdBy: actor,
    });
    expect(on.isDevcon1).toBe(true);
    const off = createFloor({
      name: "OffFlag",
      idea: "explicit off",
      createdBy: actor,
      isDevcon1: false,
    });
    expect(off.isDevcon1).toBe(false);
    expect(getFloor(off.id)?.isDevcon1).toBe(false);
  });

  test("isHomeBaseTarget true for Home Base project/path, false for fixture", () => {
    expect(isHomeBaseTarget({ projectId: "homebase" })).toBe(true);
    expect(isHomeBaseTarget({ projectId: "home_base" })).toBe(true);
    expect(isHomeBaseTarget({ name: "Home Base" })).toBe(true);
    expect(isHomeBaseTarget({ path: ROOT })).toBe(true);
    expect(isHomeBaseTarget({ path: BUNDLE_ROOT })).toBe(true);
    expect(isHomeBaseTarget({ path: "/tmp/checkouts/Home_Base" })).toBe(true);
    expect(
      isHomeBaseTarget({
        remoteUrl: "https://github.com/DanielEduardoBarba/Home_Base.git",
      }),
    ).toBe(true);

    expect(isHomeBaseTarget({ projectId: "fixture_app" })).toBe(false);
    expect(isHomeBaseTarget({ path: "/tmp/fixture-repo-xyz" })).toBe(false);
    expect(isHomeBaseTarget({ name: "Fixture App" })).toBe(false);
    expect(
      isHomeBaseTarget({
        remoteUrl: "https://github.com/example/fixture-app.git",
      }),
    ).toBe(false);
  });

  test("create targeting Home Base is rejected; fixture succeeds", () => {
    expect(() =>
      createFloor({
        name: "BadTarget",
        idea: "should fail",
        createdBy: actor,
        workspaceProjectId: "homebase",
      }),
    ).toThrow();
    expect(listFloors({ includeArchived: true })).toHaveLength(0);

    const ok = createFloor({
      name: "FixtureFloor",
      idea: "builds a fixture app",
      createdBy: actor,
      workspaceProjectId: "fixture_app",
      workspacePath: "/tmp/fixture-repo-xyz",
    });
    expect(ok.workspaceProjectId).toBe("fixture_app");
  });

  test("SecretRef shape has no value-like fields", () => {
    const ref: SecretRef = {
      id: "sr_test",
      floorId: "fl_test",
      name: "CLOCKTRAKR_DB_PASSWORD",
      environment: "test",
      location: { store: "homebase_vault", path: "bots/clock/CLOCKTRAKR_DB_PASSWORD" },
      createdBy: actor,
      createdAt: Date.now(),
    };
    const keys = Object.keys(ref);
    expect(keys).not.toContain("value");
    expect(keys).not.toContain("hint");
    expect(keys).not.toContain("length");
    expect(keys).not.toContain("hash");
    expect(keys).not.toContain("secret");
    expect(JSON.stringify(ref)).not.toMatch(/hunter2|sk-|ghp_|Bearer /i);
  });

  test("F1-AC16: scrub name + nested settings on store and return", () => {
    // name ≤64: plant all three shapes in the Floor name.
    const dirtyName = `A ${PLANTED_SK.slice(0, 18)} ${PLANTED_GHP.slice(0, 24)} Bearer t`;
    expect(dirtyName.length).toBeLessThanOrEqual(64);

    const floor = createFloor({
      name: dirtyName,
      idea: "scrub gap closeout",
      createdBy: actor,
      settings: {
        theme: "dark",
        nested: {
          apiKey: PLANTED_SK,
          deeper: { token: PLANTED_GHP, auth: PLANTED_BEARER },
        },
      },
    });

    expect(floor.name).not.toContain("sk-");
    expect(floor.name).not.toContain("ghp_");
    expect(floor.name).not.toMatch(/Bearer\s+\S/i);
    expect(JSON.stringify(floor.settings)).not.toContain(PLANTED_SK);
    expect(JSON.stringify(floor.settings)).not.toContain(PLANTED_GHP);
    expect(JSON.stringify(floor.settings)).not.toMatch(/Bearer\s+eyJ/);
    expect(JSON.stringify(floor.settings)).toContain("[redacted]");

    const storeRaw = readFileSync(FLOORS_STORE(), "utf8");
    expect(storeRaw).not.toContain(PLANTED_SK);
    expect(storeRaw).not.toContain(PLANTED_GHP);
    expect(storeRaw).not.toMatch(/Bearer\s+eyJ/);
    expect(storeRaw).not.toContain("Bearer t");

    const got = getFloor(floor.id)!;
    expect(got.name).not.toContain("sk-");
    expect(JSON.stringify(got.settings)).not.toContain(PLANTED_SK);

    // archive/restore return paths must not reintroduce unsanitized strings
    const archived = archiveFloor(floor.id, {
      ...actor,
      label: `ops ${PLANTED_SK}`,
    });
    expect(archived.name).not.toContain("sk-");
    expect(JSON.stringify(archived.settings)).not.toContain(PLANTED_GHP);
    expect(archived.archivedBy?.label).not.toContain("sk-");

    const restored = restoreFloor(floor.id, actor);
    expect(restored.name).not.toContain("ghp_");
    expect(JSON.stringify(restored.settings)).not.toMatch(/Bearer\s+eyJ/);

    const storeAfter = readFileSync(FLOORS_STORE(), "utf8");
    expect(storeAfter).not.toContain(PLANTED_SK);
    expect(storeAfter).not.toContain(PLANTED_GHP);
  });

  test("a secret-shaped spend cap unit is refused and a mixed unit is scrubbed in the saved JSON", () => {
    expect(() =>
      createFloor({
        name: "CapSecret",
        idea: "unit",
        createdBy: actor,
        spendCap: { value: 1, unit: PLANTED_SK },
      }),
    ).toThrow(/secret/);
    expect(listFloors({ includeArchived: true }).some((f) => f.name === "CapSecret")).toBe(false);

    const floor = createFloor({
      name: "CapMixed",
      idea: "unit mixed",
      createdBy: actor,
      spendCap: { value: 2, unit: `usd ${PLANTED_SK}`, period: `month ${PLANTED_GHP}` },
    });
    const raw = readFileSync(join(RUNTIME_DIR, "factory_floors.json"), "utf8");
    expect(raw).not.toContain(PLANTED_SK);
    expect(raw).not.toContain("ghp_");
    expect(JSON.stringify(getFloor(floor.id))).not.toContain("sk-");
    expect(floor.spendCap?.unit).toContain("[redacted]");
  });

  test("a failed Floor Manager create does not leave the Floor saved", () => {
    _setFloorManagerCreateForTests(() => {
      throw new Error("manager down");
    });
    try {
      expect(() =>
        createFloor({
          name: "NoManager",
          idea: "rollback",
          createdBy: actor,
          isDevcon1: false,
        }),
      ).toThrow(/not saved/);
      expect(listFloors({ includeArchived: true })).toHaveLength(0);
    } finally {
      _setFloorManagerCreateForTests(null);
    }
  });
});
