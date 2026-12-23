import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-pause-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-pause-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

import { afterAll, beforeEach, describe as bunDescribe, expect, test, setDefaultTimeout } from "bun:test";
import type { BotGroup, BotProfile } from "../../src/bots";
import type { TurnContext, TurnResult } from "../../src/bot_team";
import type { ChatMsg } from "../../src/cursor";

// Imported only after the env above is set: static imports are hoisted, and
// src/config resolves its paths once, on first import.
const { CONFIG_DIR, PROJECTS_PATH, ROOT, RUNTIME_DIR } = await import("../../src/config");
const {
  _resetBotsStoreForTests,
  createBot,
  createBotGroup,
  deleteBot,
  getBotGroup,
  listBotRoster,
  setBotsSettings,
} = await import("../../src/bots");
const {
  _resetBotTeamForTests,
  _roomHumanMessageForTests,
  _setBotTurnRunnerForTests,
  _waitRoomIdleForTests,
  isContinueMessage,
  stopRoom,
  takeQueueLine,
} = await import("../../src/bot_team");
const { getWorkspace, purgeProjectWorkspace } = await import("../../src/cursor");

/** Never write test bots into the real checkout's config or runtime (see bot_team.test.ts). */
const REAL_CHECKOUT =
  RUNTIME_DIR === join(ROOT, ".runtime") || PROJECTS_PATH === join(CONFIG_DIR, "projects.json");
const describe = REAL_CHECKOUT ? bunDescribe.skip : bunDescribe;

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

type Reply = Partial<TurnResult> & { text?: string };
type Call = { bot: string; prompt: string };

/** Records every turn and answers from a script — no model involved. */
function useScript(script: (ctx: TurnContext) => Reply | Promise<Reply>): { calls: Call[] } {
  const calls: Call[] = [];
  _setBotTurnRunnerForTests(async (ctx) => {
    calls.push({ bot: ctx.bot.name, prompt: ctx.prompt });
    const out = await script(ctx);
    const text = out.text ?? "";
    if (text) ctx.onText(text);
    await new Promise((r) => setTimeout(r, 2));
    return { status: out.status || "done", text, steps: [], error: out.error };
  });
  return { calls };
}

function roomMessages(group: BotGroup): ChatMsg[] {
  const fresh = getBotGroup(group.id)!;
  return getWorkspace(fresh.projectId).tabs.find((t) => t.id === fresh.chatId)!.messages;
}

function notes(group: BotGroup): ChatMsg[] {
  return roomMessages(group).filter((m) => m.role === "system");
}

function heldOnNotes(group: BotGroup): number {
  return notes(group).reduce((n, m) => n + (m.roomHeld?.length || 0), 0);
}

const HELD_BLOCK = "held, not lost";

/**
 * Atlas leads; Atlas and Nova hand the work back and forth until `pingPong.on`
 * is turned off. Collaboration 2 allows 30 turns, so the 30th (Nova's) leaves
 * Atlas queued when the budget runs out.
 */
async function pausedRoom(decide: (ctx: TurnContext) => Reply | null = () => null): Promise<{
  bots: BotProfile[];
  group: BotGroup;
  calls: Call[];
  pingPong: { on: boolean };
}> {
  setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
  const bots = [await createBot({ name: "Atlas", label: "Lead" }), await createBot({ name: "Nova" })];
  const group = await createBotGroup({ name: "Squad", botIds: bots.map((b) => b.id) });
  const pingPong = { on: true };
  const { calls } = useScript((ctx) => {
    if (ctx.prompt.includes(HELD_BLOCK)) {
      const reply = decide(ctx);
      if (reply) return reply;
    }
    if (!pingPong.on) return { text: "[[pass]]" };
    return { text: ctx.bot.name === "Atlas" ? "@Nova your move" : "@Atlas your move" };
  });
  await _roomHumanMessageForTests(group.id, "@Atlas start");
  expect(await _waitRoomIdleForTests(group.id)).toBe(true);
  expect(calls.length).toBe(30);
  return { bots, group, calls, pingPong };
}

// A full room budget is 30+ bot turns, more than the 5s default on a busy laptop.
setDefaultTimeout(30_000);

beforeEach(() => {
  dropTestBots();
});

describe("reading the operator and the deciding bot", () => {
  test("a bare continue is recognised, anything more is not", () => {
    for (const t of ["continue", "Continue.", " keep going! ", "go on", "resume", "proceed"]) {
      expect(isContinueMessage(t)).toBe(true);
    }
    for (const t of ["continue but skip the tests", "stop", "", "start over"]) {
      expect(isContinueMessage(t)).toBe(false);
    }
  });

  test("the Queue line is read and taken out of the reply", () => {
    expect(takeQueueLine("New plan.\nNext: Nova — docs\nQueue: drop")).toEqual({
      text: "New plan.\nNext: Nova — docs",
      queue: "drop",
    });
    expect(takeQueueLine("Ok.\n**Queue:** keep\nNext: none — done").queue).toBe("keep");
    expect(takeQueueLine("Ok.\nNext: none — done")).toEqual({
      text: "Ok.\nNext: none — done",
      queue: null,
    });
    // Only the closing lines count, not a mention earlier in the reply.
    expect(takeQueueLine("Queue: drop\na\nb\nc\nd\ne").queue).toBeNull();
  });
});

describe("a pause holds the queue", () => {
  test("the queued turn is held on the pause note, not dropped", async () => {
    const { group } = await pausedRoom();
    const note = notes(group).find((m) => m.text.includes("used its 30 turns"))!;
    expect(note.text).toContain("Waiting: Atlas (mentioned by Nova)");
    expect(note.text).toContain('Send "continue"');
    expect(note.roomHeld?.map((h) => h.reason)).toEqual(["mention"]);
  });

  test('"continue" picks the held turn up without a new lead turn', async () => {
    const { group, calls, pingPong } = await pausedRoom();
    pingPong.on = false;
    await _roomHumanMessageForTests(group.id, "continue");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.length).toBe(31);
    // Atlas answers Nova's hand-off, not a fresh operator message.
    expect(calls[30]!.bot).toBe("Atlas");
    expect(calls[30]!.prompt).toContain("Nova");
    expect(calls[30]!.prompt).not.toContain(HELD_BLOCK);
    expect(heldOnNotes(group)).toBe(0);
    expect(notes(group).some((m) => m.text.startsWith("Picking the turns held"))).toBe(true);
  });

  test("Stop on a paused room drops the held turns", async () => {
    const { group, calls, pingPong } = await pausedRoom();
    pingPong.on = false;
    _resetBotTeamForTests();
    expect(await stopRoom(group.id)).toBe(true);
    expect(heldOnNotes(group)).toBe(0);
    expect(notes(group).some((m) => m.text.startsWith("Stopped. Dropped the turns held"))).toBe(true);
    // Nothing is left to pick up: "continue" is an ordinary message for the lead.
    await _roomHumanMessageForTests(group.id, "continue");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.slice(30).map((c) => c.bot)).toEqual(["Atlas"]);
    expect(calls[30]!.prompt).toContain("The operator wrote to the room");
    // A room with nothing running and nothing held has nothing to stop.
    expect(await stopRoom(group.id)).toBe(false);
  });

  test("clearing the room chat drops the held turns without posting into it", async () => {
    const { group } = await pausedRoom();
    // Chat clear empties the history first, then stops the room.
    roomMessages(group).length = 0;
    expect(await stopRoom(group.id)).toBe(true);
    expect(roomMessages(group)).toEqual([]);
  });

  test("a held queue survives a restart", async () => {
    const { group, calls, pingPong } = await pausedRoom();
    pingPong.on = false;
    // Drops the in-memory room; the held turns come back from the pause note.
    _resetBotTeamForTests();
    await _roomHumanMessageForTests(group.id, "keep going");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.slice(30).map((c) => c.bot)).toEqual(["Atlas"]);
    expect(heldOnNotes(group)).toBe(0);
  });
});

describe("the bot answering after a pause decides", () => {
  test("Queue: drop clears the held turns and is not shown", async () => {
    const { group, calls, pingPong } = await pausedRoom(() => ({
      text: "Switching to the docs.\nNext: none — done\nQueue: drop",
    }));
    pingPong.on = false;
    await _roomHumanMessageForTests(group.id, "@Nova forget that, write the docs instead");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.slice(30).map((c) => c.bot)).toEqual(["Nova"]);
    expect(calls[30]!.prompt).toContain(HELD_BLOCK);
    expect(calls[30]!.prompt).toContain("- Atlas (mentioned by Nova)\n");
    const card = roomMessages(group).filter((m) => m.bot?.name === "Nova").pop()!;
    expect(card.text).toBe("Switching to the docs.\nNext: none — done");
    expect(heldOnNotes(group)).toBe(0);
    expect(notes(group).some((m) => m.text.startsWith("Dropped the turns held"))).toBe(true);
  });

  test("Queue: keep, or no Queue line, lets the held turns go on", async () => {
    for (const reply of ["On it.\nNext: Atlas — go on\nQueue: keep", "On it.\nNext: Atlas — go on"]) {
      dropTestBots();
      const { group, calls, pingPong } = await pausedRoom(() => ({ text: reply }));
      pingPong.on = false;
      await _roomHumanMessageForTests(group.id, "@Nova also add a changelog line");
      expect(await _waitRoomIdleForTests(group.id)).toBe(true);
      expect(calls.slice(30).map((c) => c.bot)).toEqual(["Nova", "Atlas"]);
      expect(heldOnNotes(group)).toBe(0);
    }
  });

  test("an interrupted decision keeps the turns held; Stop clears them", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { group, calls, pingPong } = await pausedRoom(() => null);
    pingPong.on = false;
    _setBotTurnRunnerForTests(async (ctx) => {
      calls.push({ bot: ctx.bot.name, prompt: ctx.prompt });
      await gate;
      return { status: "cancelled", text: "", steps: [] };
    });
    await _roomHumanMessageForTests(group.id, "@Nova what now?");
    await new Promise((r) => setTimeout(r, 20));
    expect(heldOnNotes(group)).toBe(1);
    expect(await stopRoom(group.id)).toBe(true);
    release();
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(heldOnNotes(group)).toBe(0);
    expect(calls.slice(30).map((c) => c.bot)).toEqual(["Nova"]);
  });
});
