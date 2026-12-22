import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-stall-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-stall-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

import { afterAll, beforeEach, describe as bunDescribe, expect, test } from "bun:test";
import type { BotGroup, BotProfile } from "../../src/bots";
import type { TurnContext, TurnResult } from "../../src/bot_team";
import type { ChatMsg } from "../../src/cursor";
import type { BotStep } from "../../src/bot_chat_wire";

// Imported only after the env above is set: static imports are hoisted, and
// src/config resolves its paths once, on first import.
const { CONFIG_DIR, PROJECTS_PATH, ROOT, RUNTIME_DIR } = await import("../../src/config");
const {
  _resetBotsStoreForTests,
  createBot,
  createBotGroup,
  deleteBot,
  getBotGroup,
  listBotMemory,
  listBotRoster,
  setBotsSettings,
  setPrimaryBot,
  updateBotGroup,
} = await import("../../src/bots");
const {
  _resetBotTeamForTests,
  _roomHumanMessageForTests,
  _setBotTurnRunnerForTests,
  _waitRoomIdleForTests,
  buildRoomTurnPrompt,
  cancelFollowUp,
  getBotsActivity,
  isPassReply,
  isSubstantiveWork,
  listFollowUps,
  parseMentions,
  postTeamUpdate,
  scheduleFollowUp,
  sendTeamMessage,
  stopRoom,
  tickFollowUps,
} = await import("../../src/bot_team");
const { getWorkspace, purgeProjectWorkspace } = await import("../../src/cursor");

/**
 * These suites create bots (which registers projects) and reset the bots store.
 * Another suite in the same process may have resolved config to the real
 * checkout first — in that case do not run at all, rather than write test bots
 * into config/projects.json and .runtime/ (which --deploy merges into production).
 */
const REAL_CHECKOUT =
  RUNTIME_DIR === join(ROOT, ".runtime") || PROJECTS_PATH === join(CONFIG_DIR, "projects.json");
const describe = REAL_CHECKOUT ? bunDescribe.skip : bunDescribe;

/** Remove every bot this file created: registry entry, chats, and store row. */
function dropTestBots(): void {
  if (REAL_CHECKOUT) return;
  _resetBotTeamForTests();
  for (const bot of listBotRoster({ includeHidden: true }).bots) {
    try {
      deleteBot(bot.id);
    } catch {
      /* already gone */
    }
    purgeProjectWorkspace(bot.projectId);
  }
  _resetBotsStoreForTests();
}

afterAll(() => {
  _setBotTurnRunnerForTests(null);
  try {
    dropTestBots();
  } catch {
    /* ignore */
  }
  rmSync(runtime, { recursive: true, force: true });
  rmSync(botRoot, { recursive: true, force: true });
});

const SHELL_STEP: BotStep = { id: "s1", kind: "shell", label: "bun test", status: "done" };

type Reply = Partial<TurnResult> & { text?: string };
type Script = (ctx: TurnContext, turnNo: number) => Reply | Promise<Reply>;

/** Records every turn and answers from a script — no model involved. */
function useScript(script: Script): { calls: Array<{ bot: string; prompt: string }> } {
  const calls: Array<{ bot: string; prompt: string }> = [];
  _setBotTurnRunnerForTests(async (ctx) => {
    calls.push({ bot: ctx.bot.name, prompt: ctx.prompt });
    const out = await script(ctx, calls.length);
    const text = out.text ?? "";
    if (text) ctx.onText(text);
    for (const s of out.steps || []) ctx.onStep(s);
    await new Promise((r) => setTimeout(r, 2));
    return { status: out.status || "done", text, steps: out.steps || [], error: out.error };
  });
  return { calls };
}

function roomMessages(group: BotGroup): ChatMsg[] {
  const fresh = getBotGroup(group.id)!;
  return getWorkspace(fresh.projectId).tabs.find((t) => t.id === fresh.chatId)!.messages;
}

function spoken(group: BotGroup): string[] {
  return roomMessages(group)
    .filter((m) => m.role === "assistant" && m.bot)
    .map((m) => `${m.bot!.name}: ${m.text}`);
}

async function makeTeam(names: Array<[string, string?]>): Promise<{
  bots: BotProfile[];
  group: BotGroup;
}> {
  const bots: BotProfile[] = [];
  for (const [name, label] of names) bots.push(await createBot({ name, label }));
  const group = await createBotGroup({ name: "Squad", botIds: bots.map((b) => b.id) });
  return { bots, group };
}

beforeEach(() => {
  dropTestBots();
});

const { botRunIdleLimitMs, botRunIdleTooLong, noteToolCallUpdate } = await import("../../src/cursor");
const { STALL_RESUME_NOTE, closingNextLine, isStallError } = await import("../../src/bot_team");

const STALL =
  "Timeout (bot inactivity timer, limit 20 min): Stopped after 20 min with no activity so this chat does not hang.";

describe("stall watchdog", () => {
  const base = { now: 0, lastActivityAt: 0, stallMs: 20 * 60_000, toolStallMs: 60 * 60_000 };

  test("a long tool call is not stopped at the normal limit", () => {
    const inFlight = new Set<string>();
    noteToolCallUpdate(inFlight, { type: "tool-call-started", callId: "c1" });
    expect(botRunIdleTooLong({ ...base, now: 30 * 60_000, toolsInFlight: inFlight.size })).toBe(false);
    // A call that never finishes is still stopped at the tool cap.
    expect(botRunIdleTooLong({ ...base, now: 61 * 60_000, toolsInFlight: inFlight.size })).toBe(true);
    noteToolCallUpdate(inFlight, { type: "tool-call-completed", callId: "c1" });
    expect(inFlight.size).toBe(0);
  });

  test("a truly silent run is still stopped", () => {
    expect(botRunIdleTooLong({ ...base, now: 21 * 60_000, toolsInFlight: 0 })).toBe(true);
    expect(botRunIdleTooLong({ ...base, now: 19 * 60_000, toolsInFlight: 0 })).toBe(false);
  });

  test("the limit reported is the one that applied", () => {
    expect(botRunIdleLimitMs({ ...base, toolsInFlight: 0 })).toBe(20 * 60_000);
    expect(botRunIdleLimitMs({ ...base, toolsInFlight: 2 })).toBe(60 * 60_000);
  });

  test("only a closing Next: line marks a finished reply", () => {
    expect(closingNextLine("Done.\nNext: Nova — review")).toBe("Nova — review");
    expect(closingNextLine("**Next:** none — done")).not.toBeNull();
    expect(closingNextLine("I'm checking the build now.")).toBeNull();
    expect(closingNextLine("")).toBeNull();
  });

  test("the stall error is recognised", () => {
    expect(isStallError(STALL)).toBe(true);
    expect(isStallError("This Floor is paused. Resume to continue")).toBe(false);
    expect(isStallError(undefined)).toBe(false);
  });
});

describe("room continuity after a stall", () => {
  test("a full reply written before the stall still routes its @mention", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const reply = "Plan set. @Nova build it.\nNext: Nova — build it";
    const { calls } = useScript((ctx, n) =>
      ctx.bot.name === "Atlas" && n === 1
        ? { status: "error", text: reply, error: STALL }
        : { text: "[[pass]]" },
    );
    await _roomHumanMessageForTests(group.id, "@Atlas what next?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.map((c) => c.bot)).toContain("Nova");
    expect(calls.filter((c) => c.bot === "Atlas").length).toBe(1);
    expect(spoken(group)[0]).toBe(`Atlas: ${reply}`);
  });

  test("a progress line before the stall is posted and the turn is resumed once", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const { calls } = useScript((ctx) =>
      ctx.bot.name === "Atlas"
        ? { status: "error", text: "I'm checking the build now.", error: STALL }
        : { text: "[[pass]]" },
    );
    await _roomHumanMessageForTests(group.id, "@Atlas what next?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    const atlas = calls.filter((c) => c.bot === "Atlas");
    expect(atlas.length).toBe(2);
    expect(atlas[1]!.prompt).toContain(STALL_RESUME_NOTE);
    expect(spoken(group)[0]).toBe("Atlas: I'm checking the build now.");
  });

  test("a stalled turn with nothing posted is resumed exactly once", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const { calls } = useScript((ctx) =>
      ctx.bot.name === "Atlas" ? { status: "error", text: "", error: STALL } : { text: "[[pass]]" },
    );
    await _roomHumanMessageForTests(group.id, "@Atlas what next?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    const atlas = calls.filter((c) => c.bot === "Atlas");
    expect(atlas.length).toBe(2);
    expect(atlas[1]!.prompt).toContain(STALL_RESUME_NOTE);
  });

  test("a non-stall error is not resumed", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const { calls } = useScript((ctx) =>
      ctx.bot.name === "Atlas"
        ? { status: "error", text: "", error: "This Floor is paused. Resume to continue" }
        : { text: "[[pass]]" },
    );
    await _roomHumanMessageForTests(group.id, "@Atlas what next?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.filter((c) => c.bot === "Atlas").length).toBe(1);
  });
});
