import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-group-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-group-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

import { afterAll, beforeEach, describe as bunDescribe, expect, test } from "bun:test";
import type { BotGroup, BotProfile } from "../../src/bots";
import type { TurnContext, TurnResult } from "../../src/bot_team";
import type { ChatMsg } from "../../src/cursor";

const { CONFIG_DIR, PROJECTS_PATH, ROOT, RUNTIME_DIR } = await import("../../src/config");
const {
  _resetBotsStoreForTests,
  createBot,
  createBotGroup,
  deleteBot,
  ensureGroupSeat,
  getBotGroup,
  listBotRoster,
  setBotsSettings,
} = await import("../../src/bots");
const team = await import("../../src/bot_team");
const {
  _resetBotTeamForTests,
  _roomHumanMessageForTests,
  _setBotTurnRunnerForTests,
  _waitRoomIdleForTests,
  buildRoomTurnPrompt,
  parseMentions,
  sendTeamMessage,
} = team;
const { collabPolicy } = await import("../../src/bot_levels");
const { getWorkspace, purgeProjectWorkspace } = await import("../../src/cursor");
const { wrapPrompt } = await import("../../src/homebase_tools");

/** Never write test bots into the real checkout's config or runtime. */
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

beforeEach(() => {
  dropTestBots();
});

type Reply = Partial<TurnResult> & { text?: string };
type Script = (ctx: TurnContext, turnNo: number) => Reply | Promise<Reply>;

function useScript(script: Script, delayMs = 2): { calls: Array<{ bot: string; prompt: string }> } {
  const calls: Array<{ bot: string; prompt: string }> = [];
  _setBotTurnRunnerForTests(async (ctx) => {
    calls.push({ bot: ctx.bot.name, prompt: ctx.prompt });
    const out = await script(ctx, calls.length);
    const text = out.text ?? "";
    if (text) ctx.onText(text);
    await new Promise((r) => setTimeout(r, delayMs));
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

function primaryMessages(bot: BotProfile): ChatMsg[] {
  return getWorkspace(bot.projectId).tabs.find((t) => t.id === bot.primaryChatId)?.messages || [];
}

async function makeTeam(names: Array<[string, string?]>): Promise<{ bots: BotProfile[]; group: BotGroup }> {
  const bots: BotProfile[] = [];
  for (const [name, label] of names) bots.push(await createBot({ name, label }));
  const group = await createBotGroup({ name: "Squad", botIds: bots.map((b) => b.id) });
  return { bots, group };
}

const isDiscuss = (prompt: string) => prompt.includes("posted in the room while you were writing your last reply");

describe("group-first: a room conversation stays in the room", () => {
  test("a teammate message to a member of the same room is posted in the room, not sent as a DM", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"]]);
    const nova = bots[1]!;
    let dm: Record<string, unknown> = {};
    const { calls } = useScript(async (ctx) => {
      if (ctx.bot.name === "Atlas" && ctx.prompt.includes("you are the lead")) {
        dm = await sendTeamMessage({
          projectId: ctx.projectId,
          chatId: ctx.chatId,
          to: "Nova",
          text: "please check the upload logs",
          wait: true,
        });
        return { text: "Asked Nova to check the logs." };
      }
      if (ctx.bot.name === "Nova") return { text: "Logs are clean." };
      return { text: "[[pass]]" };
    });
    await _roomHumanMessageForTests(group.id, "why do uploads fail?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);

    expect(dm).toMatchObject({ ok: true, sent: true, to: "Nova", room: "Squad", postedInRoom: true });
    // Nothing landed in Nova's one-to-one chat.
    expect(primaryMessages(nova).filter((m) => m.fromBot)).toHaveLength(0);
    // The ask is visible in the room, and Nova answered there.
    const said = spoken(group);
    expect(said).toContain("Atlas: @Nova please check the upload logs");
    expect(said).toContain("Nova: Logs are clean.");
    const ask = roomMessages(group).find((m) => m.text === "@Nova please check the upload logs")!;
    expect(ask.turn?.reason).toBe("ask");
    expect(calls.find((c) => c.bot === "Nova")!.prompt).toContain("Atlas mentioned you");
    // Team level: the asker follows up on the answer in the room.
    expect(calls.some((c) => c.bot === "Atlas" && c.prompt.includes("Nova responded to something you asked for"))).toBe(
      true,
    );
  });

  test("a message that already @mentions the teammate is posted as written", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas"], ["Nova"]]);
    const { calls } = useScript(() => ({ text: "On it." }));
    const seat = await ensureGroupSeat(group.id, bots[0]!.id);
    const out = await sendTeamMessage({
      projectId: bots[0]!.projectId,
      chatId: seat,
      to: "nova",
      text: "@Nova can you take the retry?",
    });
    expect(out).toMatchObject({ ok: true, postedInRoom: true });
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.map((c) => c.bot)).toEqual(["Nova"]);
    expect(spoken(group)).toEqual(["Atlas: @Nova can you take the retry?", "Nova: On it."]);
  });

  test("private:true, a bot outside the room, and one-to-one chats still send a real DM", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    useScript(() => ({ text: "[[pass]]" }));
    const { group, bots } = await makeTeam([["Atlas"], ["Nova"]]);
    await createBot({ name: "Orion" });
    const seat = await ensureGroupSeat(group.id, bots[0]!.id);
    const priv = await sendTeamMessage({
      projectId: bots[0]!.projectId,
      chatId: seat,
      to: "Nova",
      text: "just between us",
      private: true,
    });
    expect(priv.ok).toBe(true);
    expect(priv.postedInRoom).toBeUndefined();
    const outside = await sendTeamMessage({
      projectId: bots[0]!.projectId,
      chatId: seat,
      to: "Orion",
      text: "can you look at billing?",
    });
    expect(outside.ok).toBe(true);
    expect(outside.postedInRoom).toBeUndefined();
    const solo = await sendTeamMessage({
      projectId: bots[0]!.projectId,
      chatId: bots[0]!.primaryChatId,
      to: "Nova",
      text: "from my own chat",
    });
    expect(solo.ok).toBe(true);
    expect(solo.postedInRoom).toBeUndefined();
    // None of those were posted into the room.
    expect(spoken(group)).toEqual([]);
  });

  test("a room turn gets room-first teamwork rules instead of the one-to-one DM rules", async () => {
    setBotsSettings({ collabLevel: 4, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"]]);
    const nova = bots[1]!;
    const seat = await ensureGroupSeat(group.id, nova.id);

    const inRoom = wrapPrompt("go", nova.projectId, { chatId: seat });
    expect(inRoom).toContain('Right now you are taking a turn in the team room "Squad" (with Atlas)');
    expect(inRoom).toContain("Do not message them privately with homebase_team_message");
    expect(inRoom).not.toContain("hand it off with homebase_team_message");
    expect(inRoom).not.toContain("homebase_team_message with wait:true");
    // Persona and memory still ride along.
    expect(inRoom).toContain('You are "Nova" (Developer)');
    expect(inRoom).toContain("=== MEMORY ===");

    const own = wrapPrompt("go", nova.projectId, { chatId: nova.primaryChatId });
    expect(own).toContain("hand it off with homebase_team_message");
    expect(own).not.toContain("Right now you are taking a turn in the team room");

    const turn = buildRoomTurnPrompt({
      group,
      bot: nova,
      isLead: false,
      wakes: [{ reason: "operator", addressed: "direct" }],
      transcript: "▸ Operator: @Nova go\n▸ Atlas: on it",
      collabLevel: 3,
      depthLevel: 1,
    });
    for (const l of team.ROOM_STAY_LINES) expect(turn).toContain(l);
    expect(turn).toContain(team.ROOM_NEXT_WAKES_LINE);
    expect(turn).toContain("(2 new messages for you above, marked ▸.)");
    // Solo: nobody wakes anybody, so no handoff wording.
    const solo = buildRoomTurnPrompt({
      group,
      bot: nova,
      isLead: false,
      wakes: [{ reason: "operator", addressed: "direct" }],
      transcript: "",
      collabLevel: 1,
      depthLevel: 1,
    });
    expect(solo).not.toContain(team.ROOM_NEXT_WAKES_LINE);
  });
});

describe("multi-bot back-and-forth in the room", () => {
  test("bots that answered side by side see each other's replies and get one round to respond", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"], ["Vera", "QA"]]);
    const { calls } = useScript((ctx) => {
      if (isDiscuss(ctx.prompt)) {
        return ctx.bot.name === "Vera"
          ? { text: "@Nova retries alone will hide the timeout; we need a test for it." }
          : { text: "[[pass]]" };
      }
      if (ctx.bot.name === "Nova" && ctx.prompt.includes("Vera mentioned you")) {
        return { text: "Fair — I will add a timeout test." };
      }
      if (ctx.prompt.includes("responded to something you asked for")) return { text: "[[pass]]" };
      return { text: `${ctx.bot.name}: my take on retries.` };
    });
    await _roomHumanMessageForTests(group.id, "@everyone should we add upload retries?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);

    const first = calls.slice(0, 3).map((c) => c.bot).sort();
    expect(first).toEqual(["Atlas", "Nova", "Vera"]);
    const discuss = calls.filter((c) => isDiscuss(c.prompt));
    // Everyone answered without seeing the others, so everyone gets one look.
    expect(discuss.map((c) => c.bot).sort()).toEqual(["Atlas", "Nova", "Vera"]);
    // …and sees the teammates' replies as new.
    const vera = discuss.find((c) => c.bot === "Vera")!;
    expect(vera.prompt).toContain("▸ Atlas: Atlas: my take on retries.");
    expect(vera.prompt).toContain("▸ Nova: Nova: my take on retries.");
    // A teammate addressed in that round answers back, in the room.
    const said = spoken(group);
    expect(said).toContain("Vera: @Nova retries alone will hide the timeout; we need a test for it.");
    expect(said[said.length - 1]).toBe("Nova: Fair — I will add a timeout test.");
    // Passes post nothing and nothing is left working.
    expect(said).toHaveLength(5);
    expect(roomMessages(group).some((m) => m.turn?.status === "working")).toBe(false);
  });

  test("silence ends the discussion: when everyone passes there is no further round", async () => {
    setBotsSettings({ collabLevel: 5, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova"]]);
    const { calls } = useScript((ctx) =>
      isDiscuss(ctx.prompt) || ctx.prompt.includes("Close the loop") ? { text: "[[pass]]" } : { text: `${ctx.bot.name} agrees.` },
    );
    await _roomHumanMessageForTests(group.id, "@everyone ship on Friday?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    // Full crew allows three discussion rounds; one silent round is the end of it.
    expect(calls.filter((c) => isDiscuss(c.prompt))).toHaveLength(2);
    expect(spoken(group).sort()).toEqual(["Atlas: Atlas agrees.", "Nova: Nova agrees."]);
  });

  test("the discussion round cap stops bots that keep answering each other", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova"], ["Vera"]]);
    const { calls } = useScript((ctx, n) => ({ text: `${ctx.bot.name} point ${n}` }));
    await _roomHumanMessageForTests(group.id, "@everyone thoughts?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    // Team level: one discussion round, then the room settles.
    expect(calls.filter((c) => isDiscuss(c.prompt))).toHaveLength(3);
    expect(calls).toHaveLength(6);
    expect(collabPolicy(3).maxDiscussRounds).toBe(1);
  });

  test("turns taken one after another never trigger a discussion round", async () => {
    setBotsSettings({ collabLevel: 5, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"]]);
    const { calls } = useScript((ctx) => {
      if (ctx.bot.name === "Atlas" && ctx.prompt.includes("you are the lead")) return { text: "@Nova check the logs." };
      if (ctx.bot.name === "Nova") return { text: "Logs are clean." };
      if (ctx.prompt.includes("Close the loop")) return { text: "Summary: logs are clean." };
      return { text: "[[pass]]" };
    });
    await _roomHumanMessageForTests(group.id, "is prod healthy?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.some((c) => isDiscuss(c.prompt))).toBe(false);
  });

  test("a `Next: <teammate>` handoff wakes that room member without an @", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"]]);
    const { calls } = useScript((ctx) =>
      ctx.bot.name === "Atlas"
        ? { text: "This needs a code change.\nNext: Nova — implement the upload retry" }
        : { text: "Retry added.\nNext: operator — try an upload" },
    );
    await _roomHumanMessageForTests(group.id, "uploads fail on flaky wifi");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.map((c) => c.bot)).toEqual(["Atlas", "Nova"]);
    expect(calls[1]!.prompt).toContain("Atlas mentioned you");
    // The operator as owner wakes nobody.
    expect(spoken(group)).toHaveLength(2);
  });

  test("two bots handing the next step back and forth stop at the per-pair hop cap", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova"]]);
    const { calls } = useScript((ctx) => ({
      text: ctx.bot.name === "Atlas" ? "Your turn.\nNext: Nova — continue" : "Back to you.\nNext: Atlas — continue",
    }));
    await _roomHumanMessageForTests(group.id, "kick it off");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    // Atlas → Nova (handoff) → Atlas (follow-up on the answer), then the pair's two hops are spent.
    expect(calls.map((c) => c.bot)).toEqual(["Atlas", "Nova", "Atlas"]);
    expect(roomMessages(group).some((m) => m.role === "system" && /used its/.test(m.text))).toBe(false);
  });

  test("parseNextOwners reads the closing Next line", () => {
    const members = [
      { id: "1", name: "Nova" },
      { id: "2", name: "Vera" },
      { id: "3", name: "QA Manager", slug: "qa-manager" },
    ];
    expect(team.parseNextOwners("Done.\nNext: @Vera — review it", members)).toEqual(["2"]);
    expect(team.parseNextOwners("Done.\n**Next:** Nova and Vera – pair on it", members)).toEqual(["1", "2"]);
    expect(team.parseNextOwners("Next: QA Manager - sign off", members)).toEqual(["3"]);
    expect(team.parseNextOwners("Next: operator — decide on the price", members)).toEqual([]);
    expect(team.parseNextOwners("Next: none — done", members)).toEqual([]);
    expect(team.parseNextOwners("Nova did the next step already.", members)).toEqual([]);
  });

  test("the operator greeting the whole room addresses everyone", async () => {
    const members = [
      { id: "1", name: "Nova" },
      { id: "2", name: "Vera" },
    ];
    expect(parseMentions("Hey team, what do you think?", members, { bareNames: true }).everyone).toBe(true);
    expect(parseMentions("Everyone: standup in 5", members, { bareNames: true }).everyone).toBe(true);
    expect(parseMentions("Hi all, quick one", members, { bareNames: true }).everyone).toBe(true);
    // Bots must still use @everyone; talking about the team is not addressing it.
    expect(parseMentions("Hey team, what do you think?", members).everyone).toBe(false);
    expect(parseMentions("the team is great", members, { bareNames: true }).everyone).toBe(false);
    expect(parseMentions("All tests pass", members, { bareNames: true }).everyone).toBe(false);

    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova"], ["Vera"]]);
    const { calls } = useScript((ctx) => ({ text: `${ctx.bot.name} here` }));
    await _roomHumanMessageForTests(group.id, "Hey team, quick standup please");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(calls.map((c) => c.bot).sort()).toEqual(["Atlas", "Nova", "Vera"]);
  });
});

describe("unified context across the room and one-to-one chats", () => {
  test("a bot's own chat knows what was just said in its team rooms; its room turn does not repeat it", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"]]);
    const nova = bots[1]!;
    useScript((ctx) => ({ text: ctx.bot.name === "Nova" ? "We agreed to ship the retry on Friday." : "[[pass]]" }));
    await _roomHumanMessageForTests(group.id, "@Nova when do we ship the retry?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);

    const own = wrapPrompt("what did we decide?", nova.projectId, { chatId: nova.primaryChatId });
    expect(own).toContain("=== RECENT IN YOUR TEAM ROOMS");
    expect(own).toContain('- "Squad":');
    expect(own).toContain("Operator: @Nova when do we ship the retry?");
    expect(own).toContain("Nova (you): We agreed to ship the retry on Friday.");

    const seat = getBotGroup(group.id)!.seats![nova.id]!;
    expect(wrapPrompt("go", nova.projectId, { chatId: seat })).not.toContain("RECENT IN YOUR TEAM ROOMS");
    // Old room activity is not dragged along.
    expect(team.roomRecapForBot(nova.id, Date.now() + 4 * 86_400_000)).toBe("");
  });

  test("discussion rounds grow with the collaboration level and are off below Team", () => {
    expect([1, 2, 3, 4, 5].map((l) => collabPolicy(l).maxDiscussRounds)).toEqual([0, 0, 1, 2, 3]);
  });
});
