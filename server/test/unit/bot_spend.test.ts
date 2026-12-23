/**
 * 1.26 — per-bot spending cap: tokens (turn-ended usage) when the SDK reports
 * them, turns as a proxy; at the cap a run is not started and the chat gets a
 * visible notice once per window. Pure tests run in the full suite; the
 * run-path test fakes only the Cursor SDK and runs when this file owns its runtime.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

const runtime = mkdtempSync(join(tmpdir(), "hb-spend-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-spend-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
// 1.26 semantics in this file: no "less than one model call" refusal (1.27 tests cover that).
process.env.HOMEBASE_BOT_MIN_PASS_TOKENS = "1";
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

let sends = 0;
const { RUNTIME_DIR } = await import("../../src/config");
const OWNS_RUNTIME = RUNTIME_DIR === runtime;

const fakeAgent = () => ({
  agentId: "agent-spend-1",
  send: async (_m: unknown, o: { onDelta?: (a: { update: Record<string, unknown> }) => Promise<void> | void }) => {
    sends += 1;
    await o.onDelta?.({ update: { type: "text-delta", text: "ok" } });
    await o.onDelta?.({
      update: {
        type: "turn-ended",
        usage: { inputTokens: 22_000, outputTokens: 3_000, cacheReadTokens: 500, cacheWriteTokens: 0 },
      },
    });
    return {
      id: `run-${sends}`,
      wait: async () => ({ status: "finished", result: "done" }),
      cancel: async () => undefined,
      stream: async function* () {},
    };
  },
});

if (OWNS_RUNTIME)
  mock.module("@cursor/sdk", () => ({
    Agent: {
      create: async () => fakeAgent(),
      resume: async () => fakeAgent(),
      listRuns: async () => ({ items: [] }),
      cancelRun: async () => undefined,
    },
    Cursor: { models: { list: async () => [] } },
  }));

const spend = await import("../../src/bot_spend");

afterAll(() => {
  rmSync(runtime, { recursive: true, force: true });
  rmSync(botRoot, { recursive: true, force: true });
});

describe("bot spending cap (pure)", () => {
  beforeEach(() => spend._resetBotSpendForTests());

  test("only turn-ended usage counts, input+output (input already includes cache)", () => {
    expect(spend.tokensFromUpdate({ type: "token-delta", tokens: 50 })).toBe(0);
    expect(spend.tokensFromUpdate({ type: "model-call-completed", usage: { inputTokens: 9, outputTokens: 9 } })).toBe(0);
    expect(spend.tokensFromUpdate({ type: "turn-ended" })).toBe(0);
    expect(
      spend.tokensFromUpdate({
        type: "turn-ended",
        usage: { inputTokens: 1200, outputTokens: 34, cacheReadTokens: 1000, cacheWriteTokens: 5 },
      }),
    ).toBe(1234);
  });

  test("turn cap: counts turns, blocks at the cap, notice once per chat per window, resume clears", () => {
    spend.setBotSpendCap("b1", { period: "day", maxTurns: 2 });
    const now = Date.UTC(2026, 11, 4, 15);
    expect(spend.beginBotTurn("b1", "c1", now).allowed).toBe(true);
    expect(spend.beginBotTurn("b1", "c1", now).allowed).toBe(true);
    const blocked = spend.beginBotTurn("b1", "c1", now);
    expect(blocked).toEqual({ allowed: false, reason: "2 of 2 turns this day", notify: true });
    expect(spend.beginBotTurn("b1", "c1", now)).toMatchObject({ allowed: false, notify: false });
    expect(spend.beginBotTurn("b1", "c2", now)).toMatchObject({ allowed: false, notify: true });
    expect(spend.getBotSpend("b1", now).over).toBe(true);
    // Next day (America/New_York) = new window.
    expect(spend.beginBotTurn("b1", "c1", now + 86_400_000).allowed).toBe(true);
    // Operator resume clears the current window.
    spend.beginBotTurn("b1", "c1", now + 86_400_000);
    expect(spend.getBotSpend("b1", now + 86_400_000).over).toBe(true);
    spend.resetBotSpendWindow("b1", now + 86_400_000);
    expect(spend.getBotSpend("b1", now + 86_400_000).over).toBe(false);
  });

  test("token cap blocks once less than one call is left, and at the cap; other bots are unaffected", () => {
    spend._resetBotSpendEstimatesForTests();
    delete process.env.HOMEBASE_BOT_MIN_PASS_TOKENS; // the real cold default (20,000 per call)
    spend.setBotSpendCap("b1", { period: "month", maxTokens: 100_000 });
    spend.recordBotTokens("b1", 70_000);
    expect(spend.beginBotTurn("b1", "c").allowed).toBe(true); // 30,000 left covers one ~20,000 call
    spend.recordBotTokens("b1", 20_000);
    const low = spend.beginBotTurn("b1", "c");
    expect(low.allowed).toBe(false); // 10,000 left: not enough for a call
    expect((low as { reason: string }).reason).toContain("less than one model call");
    spend.recordBotTokens("b1", 10_000);
    const r = spend.beginBotTurn("b1", "c");
    expect(r.allowed).toBe(false);
    expect(spend.spendNoticeText((r as { reason: string }).reason)).toContain("100,000 of 100,000 tokens this month");
    expect(spend.beginBotTurn("b2", "c").allowed).toBe(true);
    process.env.HOMEBASE_BOT_MIN_PASS_TOKENS = "1";
  });

  test("validation, removal, windows, delete", () => {
    expect(() => spend.setBotSpendCap("b1", { period: "year", maxTurns: 1 })).toThrow(/period/);
    expect(() => spend.setBotSpendCap("b1", { maxTurns: -1 })).toThrow(/positive/);
    spend.setBotSpendCap("b1", { maxTurns: 1 });
    expect(spend.getBotSpendCap("b1")?.maxTurns).toBe(1);
    spend.setBotSpendCap("b1", {});
    expect(spend.getBotSpendCap("b1")).toBeNull();
    expect(spend.spendWindow("week", Date.UTC(2026, 11, 4))).toBe("2026-W49");
    expect(spend.spendWindow("month", Date.UTC(2026, 11, 4))).toBe("2026-12");
    spend.setBotSpendCap("b1", { maxTurns: 1 });
    spend.deleteBotSpend("b1");
    expect(spend.getBotSpendCap("b1")).toBeNull();
  });

  test("spend tools are operator-only (seatmates denied)", async () => {
    const { SEATMATE_DENIED_BOT_TOOLS } = await import("../../src/homebase_tools");
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_spend_get");
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_spend_set");
  });
});

const describeIso = OWNS_RUNTIME ? describe : describe.skip;

describeIso("spending cap through the real run path", () => {
  test("meters tokens from turn-ended, pauses at the cap with a visible notice, resume lets it run", async () => {
    const saved = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "test-key-never-sent";
    try {
      spend._resetBotSpendForTests();
      const bots = await import("../../src/bots");
      const cursor = await import("../../src/cursor");
      const bot = await bots.createBot({ name: "SpendBot" });
      // The smallest cap that can be set: two 25,000-token runs reach it exactly.
      spend.setBotSpendCap(bot.id, { period: "day", maxTokens: spend.MIN_TOKEN_CAP });
      const run = (prompt: string) =>
        cursor.startCursorRun(bot.projectId, {
          chatId: bot.primaryChatId,
          prompt,
          model: "auto",
          mode: "agent",
          cwd: bot.workspacePath,
        });
      const tab = () =>
        (cursor.clientWorkspace(bot.projectId) as unknown as { tabs: Array<{ id: string; running?: boolean; messages: Array<{ id: string; role: string; text: string; note?: string }> }> }).tabs.find((t) => t.id === bot.primaryChatId)!;

      await run("one");
      await Bun.sleep(20);
      expect(sends).toBe(1);
      expect(spend.getBotSpend(bot.id).usage.tokens).toBe(25_000);
      await run("two");
      await Bun.sleep(20);
      expect(sends).toBe(2);
      expect(spend.getBotSpend(bot.id).usage.tokens).toBe(50_000);

      const events: Array<{ type?: string; error?: string }> = [];
      const stop = cursor.subscribeCursor(bot.projectId, (e) => events.push(e as never));
      await run("three");
      await run("four");
      stop();
      expect(sends).toBe(2); // not started
      const notices = tab().messages.filter((m) => m.role === "system" && String(m.id).startsWith("hb-spend-cap-"));
      expect(notices).toHaveLength(1); // once per chat per window
      expect(notices[0]!.note).toBe("error"); // visible in the Bots chat
      expect(notices[0]!.text).toContain("50,000 of 50,000 tokens this day");
      expect(tab().messages.some((m) => m.role === "user" && m.text === "three")).toBe(true);
      expect(events.some((e) => e.type === "error" && String(e.error).includes("spending cap"))).toBe(true);
      expect(tab().running).toBeFalsy();

      spend.resetBotSpendWindow(bot.id);
      await run("five");
      await Bun.sleep(20);
      expect(sends).toBe(3);
    } finally {
      if (saved === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = saved;
    }
  });
});
