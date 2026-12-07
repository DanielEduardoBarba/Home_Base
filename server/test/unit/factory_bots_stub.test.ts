/**
 * Factory phase 1 J4 — Floor Manager (hidden) + HB_BOT_RUNTIME=stub.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { HttpError } from "../../src/auth";
import {
  botChatSend,
  listBotRoster,
  _resetBotsStoreForTests,
} from "../../src/bots";
import {
  isBotRuntimeStubEnabled,
  isProductionBuild,
  stubBotRun,
  _setForceProductionBuildForTests,
} from "../../src/bot_runtime";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import {
  ensureFloorManager,
  getFloorManager,
  listFloorBots,
  runFloorManagerStub,
} from "../../src/factory/bots";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { evaluateStageGate, recordSignoff } from "../../src/factory/signoffs";
import { _replaceFloorRecord, scrubFloor } from "../../src/factory/floors";

const actor = { type: "human" as const, id: "dan" };
const prevRuntime = process.env.HB_BOT_RUNTIME;

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _setForceProductionBuildForTests(null);
  process.env.HB_BOT_RUNTIME = "stub";
});

afterEach(() => {
  _setForceProductionBuildForTests(null);
  if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
  else process.env.HB_BOT_RUNTIME = prevRuntime;
});

describe("factory Floor Manager + stub runtime", () => {
  test("createFloor adds a hidden Floor Manager (F1-AC28)", () => {
    const f = createFloor({
      name: "BotFloor",
      idea: "hidden manager",
      createdBy: actor,
      isDevcon1: false,
    });
    const mgr = getFloorManager(f.id);
    expect(mgr).toBeTruthy();
    expect(mgr!.hidden).toBe(true);
    expect(mgr!.factoryFloorId).toBe(f.id);
    expect(mgr!.factoryRole).toBe("floor_manager");
    expect(mgr!.primaryChatId).toBeTruthy();

    const visible = listBotRoster({ includeHidden: false }).bots;
    expect(visible.some((b) => b.id === mgr!.id)).toBe(false);
    const all = listFloorBots(f.id);
    expect(all.map((b) => b.id)).toContain(mgr!.id);

    // Idempotent
    const again = ensureFloorManager(f);
    expect(again.id).toBe(mgr!.id);
  });

  test("HB_BOT_RUNTIME=stub is off by default and blocked in production", () => {
    delete process.env.HB_BOT_RUNTIME;
    _setForceProductionBuildForTests(false);
    expect(isBotRuntimeStubEnabled()).toBe(false);

    process.env.HB_BOT_RUNTIME = "stub";
    _setForceProductionBuildForTests(false);
    expect(isProductionBuild()).toBe(false);
    expect(isBotRuntimeStubEnabled()).toBe(true);

    _setForceProductionBuildForTests(true);
    expect(isBotRuntimeStubEnabled()).toBe(false);
    expect(() => stubBotRun({ prompt: "hi" })).toThrow();
  });

  test("stub Floor Manager run + diamond gating without Cursor key", async () => {
    process.env.HB_BOT_RUNTIME = "stub";
    _setForceProductionBuildForTests(false);
    expect(isBotRuntimeStubEnabled()).toBe(true);

    const f = createFloor({
      name: "GateBotFloor",
      idea: "stub gating",
      createdBy: actor,
      isDevcon1: true,
    });
    const mgr = getFloorManager(f.id)!;

    const stub = runFloorManagerStub(f.id, "status check");
    expect(stub.ok).toBe(true);
    expect(stub.runtime).toBe("stub");
    expect(stub.reply).toContain("status check");
    expect(stub.tokens.total).toBeGreaterThan(0);
    expect(stub.botId).toBe(mgr.id);

    const send = await botChatSend({
      botId: mgr.id,
      prompt: "ping from test",
      sourceLabel: "factory-test",
    });
    expect(send.ok).toBe(true);
    expect(send.status).toBe("started");
    expect(send.model).toBe("stub-deterministic");

    // Diamond2 required on DevCon1: force stage to diamond2 and require sign-off.
    const flo = scrubFloor({
      ...f,
      stage: "diamond2",
      settings: f.settings,
    });
    _replaceFloorRecord(flo);
    let gate = evaluateStageGate(flo);
    expect(gate.allowed).toBe(false);
    expect(gate.missing).toContain("diamond2");

    recordSignoff({ floorId: f.id, role: "diamond2", actor });
    gate = evaluateStageGate({ ...flo, id: f.id });
    expect(gate.allowed).toBe(true);
  });

  test("stub cannot be forced on when production-guard is active", () => {
    process.env.HB_BOT_RUNTIME = "stub";
    _setForceProductionBuildForTests(true);
    const f = createFloor({
      name: "ProdGuardFloor",
      idea: "no stub in prod",
      createdBy: actor,
    });
    expect(() => runFloorManagerStub(f.id, "nope")).toThrow(HttpError);
  });
});
