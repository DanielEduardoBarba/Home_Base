/**
 * Phase 1 limit: four spend/release toggles stay off on every path.
 * autoMergeDevelopmentGrok remains the only one of that family that can be enabled, and only with confirm.
 */
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { HttpError } from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { RUNTIME_DIR } from "../../src/config";
import {
  createFloor,
  getFloor,
  listFloors,
  _resetFloorsForTests,
} from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import {
  PHASE1_LOCKED_OFF,
  applySettingsPatch,
  defaultsFor,
} from "../../src/factory/settings";
import { buildMcpTools, MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const PASSWORD = "Factory-phase1-limit-ok-1!";
const actor = { type: "human" as const, id: "dan" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function cookie(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  extra?: Record<string, string>,
) {
  const csrf = "csrf-phase1-limit";
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
        ...(extra || {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

describe("phase 1 locked-off toggles", () => {
  test("defaults are false for every Floor type", () => {
    for (const key of PHASE1_LOCKED_OFF) {
      expect(defaultsFor(true)[key]).toBe(false);
      expect(defaultsFor(false)[key]).toBe(false);
    }
    expect(defaultsFor(true).autoMergeDevelopmentGrok).toBe(false);
    expect(defaultsFor(false).autoMergeDevelopmentGrok).toBe(false);
  });

  for (const key of PHASE1_LOCKED_OFF) {
    test(`${key} is refused on create, PATCH, DevCon1 re-seed, MCP, and load`, async () => {
      expect(() =>
        createFloor({
          name: `Create ${key}`,
          idea: "locked",
          createdBy: actor,
          isDevcon1: false,
          settings: { [key]: true },
        }),
      ).toThrow(/phase 1/);
      expect(listFloors({ includeArchived: true }).some((f) => f.name === `Create ${key}`)).toBe(
        false,
      );

      const session = await auth.issueJwt({ kind: "session", subject: "dan" });
      const httpCreate = await cookie("POST", "/api/factory/floors", session.token, {
        name: `Http ${key}`,
        idea: "locked",
        isDevcon1: false,
        settings: { [key]: true },
      });
      expect([400, 403]).toContain(httpCreate.status);

      const floor = createFloor({
        name: `Patch ${key}`,
        idea: "locked",
        createdBy: actor,
        isDevcon1: true,
      });
      const seeded = createFloor({
        name: `Seed ${key}`,
        idea: "product defaults",
        createdBy: actor,
        isDevcon1: false,
      });
      expect(seeded.settings[key]).toBe(false);
      expect(seeded.settings.autoMergeDevelopmentGrok).toBe(false);

      expect(floor.settings[key]).toBe(false);
      expect(() =>
        applySettingsPatch(
          floor.id,
          { [key]: true },
          {
            actor,
            confirmRestricted: true,
            confirmAutoMergeDevelopmentGrok: true,
          },
        ),
      ).toThrow(/phase 1/);
      const httpPatch = await cookie(
        "PATCH",
        `/api/factory/floors/${floor.id}/settings`,
        session.token,
        {
          settings: { [key]: true },
          confirmRestricted: true,
          confirmAutoMergeDevelopmentGrok: true,
        },
      );
      expect([400, 403]).toContain(httpPatch.status);
      expect(getFloor(floor.id)!.settings[key]).toBe(false);

      expect(() =>
        applySettingsPatch(
          floor.id,
          { isDevcon1: false, [key]: true },
          { actor, confirmAutoMergeDevelopmentGrok: true, confirmRestricted: true },
        ),
      ).toThrow(/phase 1/);
      expect(getFloor(floor.id)!.isDevcon1).toBe(true);
      const reseed = applySettingsPatch(
        floor.id,
        { isDevcon1: false },
        { actor, confirmAutoMergeDevelopmentGrok: true },
      );
      expect(reseed.isDevcon1).toBe(false);
      expect(reseed.settings[key]).toBe(false);

      const { mintMcpToken } = await import("../../src/mcp_server");
      const mcp = mintMcpToken(`phase1-${key}`);
      const mcpPatch = await app.request(
        new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/settings`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${mcp.token}`,
            "content-type": "application/json",
            origin: "http://127.0.0.1",
          },
          body: JSON.stringify({ settings: { [key]: true } }),
        }),
      );
      expect([401, 403]).toContain(mcpPatch.status);
      const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, factory: true });
      expect(tools.homebase_factory_settings_patch).toBeUndefined();
      const mcpCall = await app.request(
        new Request("http://127.0.0.1/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${mcp.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "homebase_factory_settings_patch",
              arguments: { floorId: floor.id, settings: { [key]: true } },
            },
          }),
        }),
      );
      const mcpText = await mcpCall.text();
      expect(mcpText.toLowerCase()).toMatch(/unknown|not found|error|method/);
      expect(getFloor(floor.id)!.settings[key]).toBe(false);

      const path = join(RUNTIME_DIR, "factory_floors.json");
      const stored = JSON.parse(readFileSync(path, "utf8")) as {
        floors: Array<{ id: string; settings: Record<string, boolean> }>;
      };
      const row = stored.floors.find((f) => f.id === floor.id)!;
      row.settings[key] = true;
      writeFileSync(path, JSON.stringify(stored));
      expect(getFloor(floor.id)!.settings[key]).toBe(false);
      const again = JSON.parse(readFileSync(path, "utf8")) as {
        floors: Array<{ id: string; settings: Record<string, boolean> }>;
      };
      expect(again.floors.find((f) => f.id === floor.id)!.settings[key]).toBe(false);
    });
  }

  test("stored factory_floors.json with all four phase-1 locks true is rewritten false on disk", () => {
    const floor = createFloor({
      name: "DiskRewrite",
      idea: "all four true",
      createdBy: actor,
      isDevcon1: false,
    });
    const path = join(RUNTIME_DIR, "factory_floors.json");
    const stored = JSON.parse(readFileSync(path, "utf8")) as {
      floors: Array<{ id: string; settings: Record<string, boolean> }>;
    };
    const row = stored.floors.find((f) => f.id === floor.id)!;
    row.settings.spendWithoutAsking = true;
    row.settings.newPaidAccounts = true;
    row.settings.autoMergeDevelopmentMain = true;
    row.settings.autoStoreSubmit = true;
    writeFileSync(path, JSON.stringify(stored, null, 2) + "\n");

    const planted = readFileSync(path, "utf8");
    expect(planted).toContain('"spendWithoutAsking": true');
    expect(planted).toContain('"newPaidAccounts": true');
    expect(planted).toContain('"autoMergeDevelopmentMain": true');
    expect(planted).toContain('"autoStoreSubmit": true');

    expect(getFloor(floor.id)).not.toBeNull();

    const raw = readFileSync(path, "utf8");
    const disk = JSON.parse(raw) as {
      floors: Array<{ id: string; settings: Record<string, boolean> }>;
    };
    const settings = disk.floors.find((f) => f.id === floor.id)!.settings;
    expect(settings.spendWithoutAsking).toBe(false);
    expect(settings.newPaidAccounts).toBe(false);
    expect(settings.autoMergeDevelopmentMain).toBe(false);
    expect(settings.autoStoreSubmit).toBe(false);
    expect(raw).not.toContain('"spendWithoutAsking": true');
    expect(raw).not.toContain('"newPaidAccounts": true');
    expect(raw).not.toContain('"autoMergeDevelopmentMain": true');
    expect(raw).not.toContain('"autoStoreSubmit": true');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("development_grok auto-merge turns on only with confirm", () => {
    const floor = createFloor({
      name: "GrokMerge",
      idea: "confirm",
      createdBy: actor,
      isDevcon1: true,
    });
    expect(floor.settings.autoMergeDevelopmentGrok).toBe(false);
    let err: unknown;
    try {
      applySettingsPatch(floor.id, { autoMergeDevelopmentGrok: true }, { actor });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
    expect(getFloor(floor.id)!.settings.autoMergeDevelopmentGrok).toBe(false);
    const on = applySettingsPatch(
      floor.id,
      { autoMergeDevelopmentGrok: true },
      { actor, confirmAutoMergeDevelopmentGrok: true },
    );
    expect(on.settings.autoMergeDevelopmentGrok).toBe(true);
    const off = applySettingsPatch(floor.id, { autoMergeDevelopmentGrok: false }, { actor });
    expect(off.settings.autoMergeDevelopmentGrok).toBe(false);
  });
});
