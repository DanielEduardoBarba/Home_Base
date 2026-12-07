/**
 * Factory phase 1 J4 — Floor Manager (hidden) + HB_BOT_RUNTIME=stub.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { HttpError } from "../../src/auth";
import {
  botChatSend,
  deleteBot,
  getBot,
  listBotRoster,
  updateBot,
  _resetBotsStoreForTests,
  _setStartCursorRunForTests,
} from "../../src/bots";
import {
  isBotRuntimeStubEnabled,
  isProductionBuild,
  stubBotRun,
  _setForceProductionBuildForTests,
} from "../../src/bot_runtime";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import {
  addFactoryBot,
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
const human = verifiedHumanFromSession({ sub: "dan" });
const qaReport = [
  { type: "report" as const, kind: "qa_report" as const, ref: "reports/qa.txt" },
];
const prevRuntime = process.env.HB_BOT_RUNTIME;
const prevAllow = process.env.HB_ALLOW_STUB_RUNTIME;

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _setForceProductionBuildForTests(null);
  _setStartCursorRunForTests(null);
  process.env.HB_BOT_RUNTIME = "stub";
  process.env.HB_ALLOW_STUB_RUNTIME = "1";
});

afterEach(() => {
  _setForceProductionBuildForTests(null);
  _setStartCursorRunForTests(null);
  if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
  else process.env.HB_BOT_RUNTIME = prevRuntime;
  if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
  else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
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

  test("stub runtime needs both env vars; either one alone is refused", async () => {
    _setForceProductionBuildForTests(false);
    expect(isProductionBuild()).toBe(false);

    delete process.env.HB_BOT_RUNTIME;
    delete process.env.HB_ALLOW_STUB_RUNTIME;
    expect(isBotRuntimeStubEnabled()).toBe(false);

    process.env.HB_BOT_RUNTIME = "stub";
    delete process.env.HB_ALLOW_STUB_RUNTIME;
    expect(isBotRuntimeStubEnabled()).toBe(false);
    expect(() => stubBotRun({ prompt: "hi" })).toThrow();

    delete process.env.HB_BOT_RUNTIME;
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    expect(isBotRuntimeStubEnabled()).toBe(false);
    expect(() => stubBotRun({ prompt: "hi" })).toThrow();

    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    expect(isBotRuntimeStubEnabled()).toBe(true);
    expect(stubBotRun({ prompt: "hello" }).runtime).toBe("stub");

    // One var must not take the stub path inside botChatSend for any bot.
    delete process.env.HB_ALLOW_STUB_RUNTIME;
    expect(isBotRuntimeStubEnabled()).toBe(false);
    const f = createFloor({
      name: "StubGateFloor",
      idea: "one var is not enough",
      createdBy: actor,
      isDevcon1: false,
    });
    const mgr = getFloorManager(f.id)!;
    let realPath = false;
    _setStartCursorRunForTests(() => {
      realPath = true;
      return Promise.resolve();
    });
    await expect(botChatSend({ botId: mgr.id, prompt: "ping" })).rejects.toThrow(/Floor/);
    const send = await botChatSend({ botId: mgr.id, prompt: "ping", factoryInternal: true });
    expect(realPath).toBe(true);
    expect(send.model).not.toBe("stub-deterministic");

    _setForceProductionBuildForTests(true);
    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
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
      factoryInternal: true,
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

    recordSignoff({ floorId: f.id, role: "diamond2", actor: human, evidence: qaReport });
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

  test("Floor Manager stays hidden unless the caller is a verified human session", () => {
    const f = createFloor({
      name: "HideFloor",
      idea: "roster leak",
      createdBy: actor,
      isDevcon1: false,
    });
    const mgr = getFloorManager(f.id)!;

    expect(listBotRoster({ includeHidden: true }).bots.some((b) => b.id === mgr.id)).toBe(
      false,
    );
    expect(listBotRoster({ includeHidden: false }).bots.some((b) => b.id === mgr.id)).toBe(
      false,
    );
    expect(listBotRoster().hiddenCount).toBe(0);
    expect(getBot(mgr.id)).toBeNull();
    expect(getBot(mgr.slug)).toBeNull();
    expect(getBot(mgr.projectId)).toBeNull();

    const forged = { type: "human" as const, id: "dan" };
    expect(getBot(mgr.id, { actor: forged })).toBeNull();
    expect(getBot(mgr.id, { actor: "human" })).toBeNull();
    expect(
      listBotRoster({ includeHidden: true, actor: forged }).bots.some((b) => b.id === mgr.id),
    ).toBe(false);

    expect(getBot(mgr.id, { actor: human })?.id).toBe(mgr.id);
    expect(
      listBotRoster({ includeHidden: true, actor: human }).bots.some((b) => b.id === mgr.id),
    ).toBe(true);
    // Default sidebar still hides the manager: hidden flag stays on.
    expect(
      listBotRoster({ includeHidden: false, actor: human }).bots.some((b) => b.id === mgr.id),
    ).toBe(false);

    expect(() => updateBot(mgr.id, { hidden: false })).toThrow(HttpError);
    try {
      updateBot(mgr.id, { hidden: false, name: "Renamed Manager" });
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(404);
    }
    expect(getBot(mgr.id, { actor: human })!.hidden).toBe(true);
    expect(getBot(mgr.id, { actor: human })!.name).not.toBe("Renamed Manager");

    expect(() => deleteBot(mgr.id)).toThrow(HttpError);
    try {
      deleteBot(mgr.id);
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(404);
    }
    expect(getBot(mgr.id, { actor: human })?.factoryRole).toBe("floor_manager");
    expect(listFloorBots(f.id).some((b) => b.id === mgr.id)).toBe(true);
  });

  test("13th Factory bot is refused and the cap counts the hidden Floor Manager", async () => {
    const f = createFloor({
      name: "CapFloor",
      idea: "twelve bots",
      createdBy: actor,
      isDevcon1: false,
    });
    for (let i = 0; i < 11; i++) {
      await addFactoryBot(f, "developer", { name: `Dev ${i}` });
    }
    expect(listFloorBots(f.id)).toHaveLength(12);
    expect(listFloorBots(f.id).some((b) => b.factoryRole === "floor_manager")).toBe(true);

    try {
      await addFactoryBot(f, "developer", { name: "Dev overflow" });
      throw new Error("13th add should have been refused");
    } catch (e) {
      expect(e).toBeInstanceOf(HttpError);
      expect((e as HttpError).status).toBe(400);
    }
    expect(listFloorBots(f.id)).toHaveLength(12);

    const other = createFloor({
      name: "CapFloorOther",
      idea: "other floor still accepts a bot",
      createdBy: actor,
      isDevcon1: false,
    });
    await addFactoryBot(other, "developer", { name: "Other dev" });
    expect(listFloorBots(other.id)).toHaveLength(2);
    expect(listFloorBots(f.id)).toHaveLength(12);
  });

  test("parallel Factory bot creates never exceed 12 on one Floor", async () => {
    const f = createFloor({
      name: "CapRace",
      idea: "concurrent cap",
      createdBy: actor,
      isDevcon1: false,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        addFactoryBot(f, "developer", { name: `Race ${i}` }),
      ),
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(11);
    expect(rejected.length).toBeGreaterThan(0);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(HttpError);
      expect((r.reason as HttpError).status).toBe(400);
    }
    const team = listFloorBots(f.id);
    expect(team).toHaveLength(12);
    expect(team.filter((b) => b.hidden).length).toBe(team.length);
    expect(team.filter((b) => b.factoryRole === "floor_manager")).toHaveLength(1);
  });

  test("a secret-shaped role is refused and never reaches bots.json", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { RUNTIME_DIR } = await import("../../src/config");
    const f = createFloor({
      name: "SecretRole",
      idea: "scrub bot fields",
      createdBy: actor,
      isDevcon1: false,
    });
    const planted = "sk-" + "abcdefghijklmnopqrstuvwxyz";
    let refused: unknown;
    try {
      await addFactoryBot(f, planted, { name: `Dev ${planted}` });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).status).toBe(400);
    const named = await addFactoryBot(f, "developer", { name: `Dev ${planted}` });
    expect(named.name).not.toContain("sk-");
    expect(named.slug).not.toContain("sk-");
    expect(named.label || "").not.toContain("sk-");
    expect(named.factoryRole).toBe("developer");
    expect(named.instructions).not.toContain("sk-");
    const raw = readFileSync(join(RUNTIME_DIR, "bots.json"), "utf8");
    expect(raw).not.toContain("sk-");
    expect(raw).not.toContain(planted);
  });
});
