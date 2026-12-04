import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  _resetBotRoutinesForTests,
  computeNextRunAt,
  createBotRoutine,
  cronMatches,
  deleteBotRoutine,
  listBotRoutines,
  runBotRoutineNow,
  scheduleMatchesAt,
  shouldWake,
  updateBotRoutine,
} from "../../src/bot_routines";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import { buildHomebaseTools, SEATMATE_DENIED_BOT_TOOLS } from "../../src/homebase_tools";

describe("bot routines", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotRoutinesForTests();
  });

  afterEach(() => {
    _resetBotRoutinesForTests();
  });

  test("cronMatches supports lists ranges and steps", () => {
    const d = new Date(2026, 0, 5, 9, 30, 0); // Mon
    expect(cronMatches("30 9 * * 1", d)).toBe(true);
    expect(cronMatches("0 9 * * 1", d)).toBe(false);
    expect(cronMatches("*/15 9 * * 1", d)).toBe(true);
    expect(cronMatches("0-10 9 * * 1", d)).toBe(false);
  });

  test("daily/hourly/weekly scheduleMatchesAt", () => {
    const d = new Date(2026, 0, 5, 14, 5, 0); // Mon 14:05
    expect(
      scheduleMatchesAt({ kind: "daily", hour: 14, minute: 5 }, d),
    ).toBe(true);
    expect(
      scheduleMatchesAt({ kind: "hourly", minute: 5 }, d),
    ).toBe(true);
    expect(
      scheduleMatchesAt(
        { kind: "weekly", days: [1], hour: 14, minute: 5 },
        d,
      ),
    ).toBe(true);
    expect(
      scheduleMatchesAt(
        { kind: "weekly", days: [2], hour: 14, minute: 5 },
        d,
      ),
    ).toBe(false);
  });

  test("computeNextRunAt for every and at", () => {
    const now = Date.now();
    const every = computeNextRunAt({ kind: "every", everyMs: 60_000 }, now);
    expect(every).toBe(now + 60_000);
    const past = computeNextRunAt(
      { kind: "at", atIso: new Date(now - 60_000).toISOString() },
      now,
    );
    expect(past).toBeNull();
    const futureIso = new Date(now + 120_000).toISOString();
    expect(computeNextRunAt({ kind: "at", atIso: futureIso }, now)).toBe(
      Date.parse(futureIso),
    );
  });

  test("shouldWake modes", () => {
    const ok = {
      ok: true,
      detail: "ok",
      stdout: "READY",
      exitCode: 0,
      status: 200,
    };
    const bad = {
      ok: false,
      detail: "fail",
      stdout: "DOWN",
      exitCode: 1,
      status: 500,
    };
    expect(shouldWake({ mode: "always" }, bad).wake).toBe(true);
    expect(shouldWake({ mode: "preflight_ok" }, ok).wake).toBe(true);
    expect(shouldWake({ mode: "preflight_ok" }, bad).wake).toBe(false);
    expect(shouldWake({ mode: "preflight_fail" }, bad).wake).toBe(true);
    expect(shouldWake({ mode: "preflight_fail" }, ok).wake).toBe(false);
    expect(
      shouldWake({ mode: "stdout_includes", text: "READY" }, ok).wake,
    ).toBe(true);
    expect(
      shouldWake({ mode: "stdout_not_includes", text: "DOWN" }, ok).wake,
    ).toBe(true);
  });

  test("create list update delete + preflight skip does not wake", async () => {
    const bot = await createBot({ name: "RoutineBot" });
    const routine = createBotRoutine({
      botId: bot.id,
      name: "health skip",
      schedule: { kind: "every", everyMs: 60_000 },
      preflight: { type: "shell", command: "true", expectExitCode: 0 },
      wakeWhen: { mode: "preflight_fail" },
      wakePrompt: "Site is down — investigate.",
      createdBy: "system",
    });
    expect(listBotRoutines(bot.id)).toHaveLength(1);
    expect(routine.nextRunAt).toBeGreaterThan(Date.now());

    const ran = await runBotRoutineNow(routine.id);
    expect(ran.woke).toBe(false);
    expect(ran.reason).toContain("skip");
    expect(ran.chat).toBeUndefined();

    const updated = updateBotRoutine(routine.id, {
      enabled: false,
      name: "paused",
    });
    expect(updated.enabled).toBe(false);
    expect(updated.name).toBe("paused");
    expect(deleteBotRoutine(routine.id)).toEqual({ ok: true });
    expect(listBotRoutines(bot.id)).toHaveLength(0);
  });

  test("seatmate Cursor surface keeps routine tools", () => {
    const tools = buildHomebaseTools("hb-bot-atlas", false, {}, "cursor");
    for (const name of SEATMATE_DENIED_BOT_TOOLS) {
      expect(tools[name]).toBeUndefined();
    }
    expect(tools.homebase_bot_routine_list).toBeDefined();
    expect(tools.homebase_bot_routine_create).toBeDefined();
    expect(tools.homebase_bot_routine_update).toBeDefined();
    expect(tools.homebase_bot_routine_delete).toBeDefined();
    expect(tools.homebase_bot_routine_run).toBeDefined();
  });
});
