import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-team-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-team-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

import { afterAll, beforeEach, describe as bunDescribe, expect, test, setDefaultTimeout } from "bun:test";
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

// A full room budget is 30+ bot turns, more than the 5s default on a busy laptop.
setDefaultTimeout(30_000);

beforeEach(() => {
  dropTestBots();
});

describe("mentions", () => {
  const members = [
    { id: "1", name: "Dev" },
    { id: "2", name: "QA Manager", slug: "qa-manager" },
    { id: "3", name: "QA" },
  ];

  test("@name, multi-word names, slugs and @everyone", () => {
    expect(parseMentions("@Dev please run the tests", members).ids).toEqual(["1"]);
    expect(parseMentions("over to @qa-manager", members).ids).toEqual(["2"]);
    expect(parseMentions("@QAManager and @dev", members).ids).toEqual(["1", "2"]);
    expect(parseMentions("@everyone standup", members).everyone).toBe(true);
    expect(parseMentions("no one here", members)).toEqual({ ids: [], everyone: false });
    // An email address is not a mention.
    expect(parseMentions("mail me at ops@dev.example", members).ids).toEqual([]);
  });

  test("the longest name wins, so @QA Manager does not also wake QA", () => {
    expect(parseMentions("@QA Manager can you sign off", members).ids).toEqual(["2"]);
    expect(parseMentions("@QA can you sign off", members).ids).toEqual(["3"]);
  });

  test("bots must use @; the operator may address by name at the start of a sentence", () => {
    expect(parseMentions("Thanks Dev, that helped", members).ids).toEqual([]);
    expect(parseMentions("Dev, run the tests", members, { bareNames: true }).ids).toEqual(["1"]);
    expect(parseMentions("Hey Dev can you check this", members, { bareNames: true }).ids).toEqual(["1"]);
    // Talking about the dev server is not addressing Dev.
    expect(parseMentions("the dev server is down", members, { bareNames: true }).ids).toEqual([]);
    expect(parseMentions("Dev server is down", members, { bareNames: true }).ids).toEqual([]);
  });

  test("pass replies", () => {
    expect(isPassReply("[[pass]]")).toBe(true);
    expect(isPassReply("  [[PASS]]. ")).toBe(true);
    expect(isPassReply("[pass]")).toBe(true);
    expect(isPassReply("I will pass this to QA")).toBe(false);
    expect(isPassReply("")).toBe(false);
  });

  test("substantive work = commands, edits, or driving the browser", () => {
    expect(isSubstantiveWork([SHELL_STEP])).toBe(true);
    expect(isSubstantiveWork([{ id: "e", kind: "edit", label: "Edit a.ts", status: "done" }])).toBe(true);
    expect(isSubstantiveWork([{ id: "b", kind: "browser", label: "Click", status: "done" }])).toBe(true);
    expect(isSubstantiveWork([{ id: "b", kind: "browser", label: "Read the page", status: "done" }])).toBe(false);
    expect(isSubstantiveWork([{ id: "r", kind: "read", label: "Read a.ts", status: "done" }])).toBe(false);
    expect(isSubstantiveWork([])).toBe(false);
  });
});

describe("team rooms: each bot is its own agent", () => {
  test("unaddressed message goes to the lead only at Solo collaboration", async () => {
    setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"], ["Vera", "QA"]]);
    const { calls } = useScript((ctx) => ({ text: `${ctx.bot.name} here. @Nova take it.` }));
    await _roomHumanMessageForTests(group.id, "what is the status?");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    // Solo: the lead's @mention wakes nobody, and there is no review or wrap-up.
    expect(calls.map((c) => c.bot)).toEqual(["Atlas"]);
    expect(spoken(group)).toEqual(["Atlas: Atlas here. @Nova take it."]);
  });

  test("@mention addresses that bot directly; replies are posted under their own name", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const { calls } = useScript((ctx) => ({ text: `${ctx.bot.name}: on it` }));
    const acks = await _roomHumanMessageForTests(group.id, "@Nova fix the login bug", {
      clientId: "c-1",
    });
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova"]);
    expect(calls[0]!.prompt).toContain("The operator addressed you directly");
    expect(calls[0]!.prompt).toContain("▸ Operator: @Nova fix the login bug");
    const msgs = roomMessages(group);
    const human = msgs.find((m) => m.role === "user")!;
    expect(human.clientId).toBe("c-1");
    expect(human.mentions).toEqual([bots[1]!.id]);
    expect(acks).toEqual([
      { type: "send-ack", chatId: group.chatId, clientId: "c-1", msgId: human.id },
    ]);
    const card = msgs.find((m) => m.role === "assistant")!;
    expect(card.bot).toEqual({ id: bots[1]!.id, name: "Nova" });
    expect(card.turn?.status).toBe("done");
    expect(card.streaming).toBe(false);
  });

  test("@everyone runs every member, in parallel, each in its own seat chat", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas"], ["Nova"], ["Vera"]]);
    const seats = new Set<string>();
    useScript((ctx) => {
      seats.add(`${ctx.projectId}:${ctx.chatId}`);
      return { text: `${ctx.bot.name} reporting` };
    });
    await _roomHumanMessageForTests(group.id, "@everyone quick standup");
    await _waitRoomIdleForTests(group.id);
    expect(spoken(group).sort()).toEqual([
      "Atlas reporting",
      "Nova reporting",
      "Vera reporting",
    ].map((t) => `${t.split(" ")[0]}: ${t}`));
    // One private agent session per member, none of them the shared room chat.
    expect(seats.size).toBe(3);
    const fresh = getBotGroup(group.id)!;
    expect(Object.keys(fresh.seats || {}).sort()).toEqual(bots.map((b) => b.id).sort());
    for (const b of bots) {
      expect(seats.has(`${b.projectId}:${fresh.seats![b.id]}`)).toBe(true);
      expect(fresh.seats![b.id]).not.toBe(fresh.chatId);
    }
  });

  test("handoff: a bot's @mention wakes the teammate, who sees the ask", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const { calls } = useScript((ctx) =>
      ctx.bot.name === "Atlas"
        ? { text: "This is a code change. @Nova please implement the retry and report back." }
        : { text: "Retry added and tested." },
    );
    await _roomHumanMessageForTests(group.id, "uploads fail on flaky wifi");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Atlas", "Nova"]);
    expect(calls[0]!.prompt).toContain("you are the lead");
    expect(calls[1]!.prompt).toContain("Atlas mentioned you");
    expect(calls[1]!.prompt).toContain("▸ Atlas: This is a code change.");
    expect(spoken(group)).toEqual([
      "Atlas: This is a code change. @Nova please implement the retry and report back.",
      "Nova: Retry added and tested.",
    ]);
  });

  test("[[pass]] posts nothing", async () => {
    setBotsSettings({ collabLevel: 4, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas"], ["Nova"], ["Vera"]]);
    const { calls } = useScript((ctx) =>
      ctx.bot.name === "Atlas" ? { text: "It is 4pm." } : { text: "[[pass]]" },
    );
    await _roomHumanMessageForTests(group.id, "what time is it?");
    await _waitRoomIdleForTests(group.id);
    // Crew level offers uninvolved teammates a turn; both pass silently.
    expect(calls.map((c) => c.bot).sort()).toEqual(["Atlas", "Nova", "Vera"]);
    expect(calls.find((c) => c.bot === "Nova")!.prompt).toContain("nobody addressed you");
    expect(spoken(group)).toEqual(["Atlas: It is 4pm."]);
    expect(roomMessages(group).some((m) => m.turn?.status === "working")).toBe(false);
  });

  test("Team level: finished work gets an independent review by the QA-role teammate", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"], ["Vera", "QA"]]);
    const { calls } = useScript((ctx) => {
      if (ctx.bot.name === "Nova") return { text: "Fixed the crash.", steps: [SHELL_STEP] };
      if (ctx.bot.name === "Vera") return { text: "Approved: ran the suite, 42 passing." };
      return { text: "unexpected" };
    });
    await _roomHumanMessageForTests(group.id, "@Nova fix the crash on save");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova", "Vera"]);
    expect(calls[1]!.prompt).toContain("Peer review: Nova reported finished work");
    expect(spoken(group)).toEqual([
      "Nova: Fixed the crash.",
      "Vera: Approved: ran the suite, 42 passing.",
    ]);
    // The worker's card keeps its activity trail.
    const card = roomMessages(group).find((m) => m.bot?.name === "Nova")!;
    expect(card.steps).toEqual([SHELL_STEP]);
    // …and the work is logged to the worker's own memory.
    const nova = (await import("../../src/bots")).listBotRoster().bots.find((b) => b.name === "Nova")!;
    const logs = listBotMemory(nova.id).bot.filter((m) => m.kind === "work_log");
    expect(logs).toHaveLength(1);
    expect(logs[0]!.text).toContain("[Squad] Fixed the crash.");
  });

  test("Handoffs level does not add a review", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const { calls } = useScript(() => ({ text: "Fixed.", steps: [SHELL_STEP] }));
    await _roomHumanMessageForTests(group.id, "@Nova fix it");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova"]);
  });

  test("Crew level: the lead wraps up when several bots contributed", async () => {
    setBotsSettings({ collabLevel: 4, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"]]);
    const { calls } = useScript((ctx, n) => {
      if (ctx.bot.name === "Atlas" && n === 1) return { text: "@Nova please check the logs." };
      if (ctx.bot.name === "Nova") return { text: "Logs are clean." };
      if (ctx.prompt.includes("Close the loop for the operator")) {
        return { text: "Summary: logs are clean, nothing to fix." };
      }
      return { text: "[[pass]]" };
    });
    await _roomHumanMessageForTests(group.id, "is prod healthy?");
    await _waitRoomIdleForTests(group.id);
    // Atlas triages → Nova answers → Atlas follows up on the reply → Atlas wraps up.
    expect(calls[0]!.bot).toBe("Atlas");
    expect(calls[1]!.bot).toBe("Nova");
    expect(calls.some((c) => c.bot === "Atlas" && c.prompt.includes("Nova responded to something you asked for"))).toBe(true);
    expect(calls[calls.length - 1]!.prompt).toContain("Close the loop for the operator");
    expect(spoken(group)).toEqual([
      "Atlas: @Nova please check the logs.",
      "Nova: Logs are clean.",
      "Atlas: Summary: logs are clean, nothing to fix.",
    ]);
  });

  test("the primary bot leads a room unless the room names its own lead", async () => {
    setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas"], ["Nova"], ["Vera"]]);
    const { calls } = useScript((ctx) => ({ text: `${ctx.bot.name} answering` }));
    setPrimaryBot(bots[1]!.id);
    await _roomHumanMessageForTests(group.id, "anyone?");
    await _waitRoomIdleForTests(group.id);
    updateBotGroup(group.id, { leadBotId: bots[2]!.id });
    await _roomHumanMessageForTests(group.id, "anyone else?");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova", "Vera"]);
  });

  test("the turn budget stops a ping-pong and says so", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas"], ["Nova"]]);
    const { calls } = useScript((ctx) => ({
      text: ctx.bot.name === "Atlas" ? "@Nova your move" : "@Atlas your move",
    }));
    await _roomHumanMessageForTests(group.id, "@Atlas start");
    await _waitRoomIdleForTests(group.id);
    // Level 2 allows 30 bot turns per operator message — never an endless loop.
    expect(calls.length).toBe(30);
    const note = roomMessages(group).find((m) => m.role === "system");
    expect(note?.text).toContain("used its 30 turns");
    // A new operator message gets a fresh budget.
    await _roomHumanMessageForTests(group.id, "@Atlas again");
    await _waitRoomIdleForTests(group.id);
    expect(calls.length).toBe(60);
  });

  test("a failing turn is reported in the room and never left on 'working'", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas"], ["Nova"]]);
    useScript(() => ({ status: "error", text: "", error: "model exploded" }));
    await _roomHumanMessageForTests(group.id, "@Nova go");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    const card = roomMessages(group).find((m) => m.bot?.name === "Nova")!;
    expect(card.turn?.status).toBe("error");
    expect(card.note).toBe("error");
    expect(card.streaming).toBe(false);
    expect(card.text).toContain("model exploded");
    const tab = getWorkspace(group.projectId).tabs.find((t) => t.id === group.chatId)!;
    expect(tab.running).toBe(false);
  });

  test("a runner that throws is contained too", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas"], ["Nova"]]);
    _setBotTurnRunnerForTests(async () => {
      throw new Error("boom");
    });
    await _roomHumanMessageForTests(group.id, "@Nova go");
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    const card = roomMessages(group).find((m) => m.bot?.name === "Nova")!;
    expect(card.turn?.status).toBe("error");
    expect(card.text).toContain("boom");
  });

  test("Stop halts running members, drops queued turns, and frees the room", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas"], ["Nova"]]);
    let aborted = 0;
    _setBotTurnRunnerForTests(
      (ctx) =>
        new Promise<TurnResult>((resolve) => {
          ctx.onText("working on i");
          ctx.signal.addEventListener("abort", () => {
            aborted += 1;
            resolve({ status: "cancelled", text: "working on i", steps: [] });
          });
        }),
    );
    await _roomHumanMessageForTests(group.id, "@everyone long task");
    await new Promise((r) => setTimeout(r, 20));
    const tab = getWorkspace(group.projectId).tabs.find((t) => t.id === group.chatId)!;
    expect(tab.running).toBe(true);
    expect(getBotsActivity().groups[group.id]!.working.length).toBe(2);

    expect(await stopRoom(group.id)).toBe(true);
    expect(await _waitRoomIdleForTests(group.id)).toBe(true);
    expect(aborted).toBe(2);
    expect(tab.running).toBe(false);
    const cards = roomMessages(group).filter((m) => m.bot);
    expect(cards.map((m) => m.turn?.status)).toEqual(["interrupted", "interrupted"]);
    expect(cards.every((m) => m.streaming === false)).toBe(true);
    expect(getBotsActivity().groups[group.id]!.working).toEqual([]);
  });

  test("a new operator message redirects the bot it addresses mid-turn", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas"], ["Nova"]]);
    const prompts: string[] = [];
    let first = true;
    _setBotTurnRunnerForTests((ctx) => {
      prompts.push(ctx.prompt);
      if (first) {
        first = false;
        return new Promise<TurnResult>((resolve) => {
          ctx.signal.addEventListener("abort", () =>
            resolve({ status: "cancelled", text: "", steps: [] }),
          );
        });
      }
      return Promise.resolve({ status: "done", text: "Doing the new thing.", steps: [] });
    });
    await _roomHumanMessageForTests(group.id, "@Nova do the old thing");
    await new Promise((r) => setTimeout(r, 10));
    await _roomHumanMessageForTests(group.id, "@Nova actually do the new thing");
    await _waitRoomIdleForTests(group.id);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("actually do the new thing");
    // The abandoned turn produced nothing, so it leaves no card behind.
    expect(spoken(group)).toEqual(["Nova: Doing the new thing."]);
  });

  test("reasoning depth max: a double-check that confirms is recorded on the answer, not as noise", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 5 });
    const { group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const check: BotStep = { id: "v1", kind: "shell", label: "bun test --rerun", status: "done" };
    const { calls } = useScript((ctx) =>
      ctx.prompt.startsWith("[Double-check pass")
        ? { text: "Double-checked: reran the suite, still green.", steps: [check] }
        : { text: "Patched the parser.", steps: [SHELL_STEP] },
    );
    await _roomHumanMessageForTests(group.id, "@Nova patch the parser");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova", "Nova"]);
    // One message from Nova: the answer, marked verified, with the check in its trail.
    expect(spoken(group)).toEqual(["Nova: Patched the parser."]);
    const card = roomMessages(group).find((m) => m.bot?.name === "Nova")!;
    expect(card.turn).toMatchObject({ status: "done", reason: "operator", verified: true });
    expect(card.streaming).toBe(false);
    expect(card.steps!.map((s) => `${s.kind}:${s.label}`)).toEqual([
      "shell:bun test",
      "shell:bun test --rerun",
      "note:Double-checked: reran the suite, still green.",
    ]);
  });

  test("spending cap: a turn that reaches the cap is not followed by a double-check pass", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 5 });
    const spend = await import("../../src/bot_spend");
    spend._resetBotSpendForTests();
    const { bots, group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const nova = bots[0]!;
    // One turn left: the main pass uses it (counted as the real run path would).
    spend.setBotSpendCap(nova.id, { period: "day", maxTurns: 1 });
    const { calls } = useScript((ctx) => {
      if (!ctx.prompt.startsWith("[Double-check pass")) spend.beginBotTurn(ctx.bot.id, ctx.chatId);
      return { text: "Patched the parser.", steps: [SHELL_STEP] };
    });
    await _roomHumanMessageForTests(group.id, "@Nova patch the parser");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova"]); // no second pass
    expect(spend.getBotSpend(nova.id).usage.turns).toBe(1); // never past the cap
    const card = roomMessages(group).find((m) => m.bot?.name === "Nova")!;
    expect(card.turn?.verified).toBeUndefined();
    expect(card.steps!.some((s) => s.label.includes("Double-check skipped: spending cap reached"))).toBe(true);
    spend._resetBotSpendForTests();
  });

  test("verify-from-depth-3 setting: off by default (no double-check at depth 3), on adds the pass", async () => {
    const { getBotsSettings, verifyPassOn } = await import("../../src/bots");
    setBotsSettings({ collabLevel: 2, reasoningDepth: 3 });
    expect(getBotsSettings().verifyFromDepth3).toBe(false);
    expect(verifyPassOn({ reasoningDepth: 3, verifyFromDepth3: false })).toBe(false);
    expect(verifyPassOn({ reasoningDepth: 2, verifyFromDepth3: true })).toBe(false);
    expect(verifyPassOn({ reasoningDepth: 3, verifyFromDepth3: true })).toBe(true);
    expect(verifyPassOn({ reasoningDepth: 5, verifyFromDepth3: false })).toBe(true);
    const { group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const script = (ctx: TurnContext) =>
      ctx.prompt.startsWith("[Double-check pass")
        ? { text: "Double-checked: reran the suite.", steps: [SHELL_STEP] }
        : { text: "Patched the parser.", steps: [SHELL_STEP] };
    let run = useScript(script);
    await _roomHumanMessageForTests(group.id, "@Nova patch the parser");
    await _waitRoomIdleForTests(group.id);
    expect(run.calls.map((c) => c.bot)).toEqual(["Nova"]);
    setBotsSettings({ verifyFromDepth3: true });
    expect(getBotsSettings().verifyFromDepth3).toBe(true);
    run = useScript(script);
    await _roomHumanMessageForTests(group.id, "@Nova patch the lexer too");
    await _waitRoomIdleForTests(group.id);
    expect(run.calls.map((c) => c.bot)).toEqual(["Nova", "Nova"]);
    setBotsSettings({ verifyFromDepth3: false });
    expect(getBotsSettings().verifyFromDepth3).toBe(false);
  });

  test("a double-check that had to fix something says so in the room", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 5 });
    const { group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const fix: BotStep = { id: "e1", kind: "edit", label: "Edit src/parser.ts", status: "done" };
    useScript((ctx) =>
      ctx.prompt.startsWith("[Double-check pass")
        ? { text: "The empty-input case was still broken — fixed it and reran the suite.", steps: [fix] }
        : { text: "Patched the parser.", steps: [SHELL_STEP] },
    );
    await _roomHumanMessageForTests(group.id, "@Nova patch the parser");
    await _waitRoomIdleForTests(group.id);
    expect(spoken(group)).toEqual([
      "Nova: Patched the parser.",
      "Nova: The empty-input case was still broken — fixed it and reran the suite.",
    ]);
    const [first, second] = roomMessages(group).filter((m) => m.bot?.name === "Nova");
    // The first report did not hold up as written, so it is not marked verified.
    expect(first!.turn?.verified).toBeUndefined();
    expect(second!.turn).toMatchObject({ status: "done", reason: "verify" });
    expect(second!.steps).toEqual([fix]);
  });

  test("a double-check with nothing to verify ([[pass]]) leaves the answer unmarked", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 5 });
    const { group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const lookup: BotStep = { id: "s1", kind: "shell", label: "df -h", status: "done" };
    const { calls } = useScript((ctx) =>
      ctx.prompt.startsWith("[Double-check pass")
        ? { text: "[[pass]]" }
        : { text: "Disk is at 41%.", steps: [lookup] },
    );
    await _roomHumanMessageForTests(group.id, "@Nova how full is the disk?");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova", "Nova"]);
    expect(calls[1]!.prompt).toContain("a quick lookup that changed nothing");
    expect(spoken(group)).toEqual(["Nova: Disk is at 41%."]);
    const card = roomMessages(group).find((m) => m.bot?.name === "Nova")!;
    // Nothing was checked, so nothing is claimed.
    expect(card.turn).toMatchObject({ status: "done", reason: "operator" });
    expect(card.turn!.verified).toBeUndefined();
    expect(card.streaming).toBe(false);
    expect(card.steps!.map((s) => s.label)).toEqual(["df -h"]);
  });

  test("a double-check that hands off is posted, and the handoff happens after it", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 5 });
    const { group } = await makeTeam([["Nova", "Developer"], ["Vera", "QA"]]);
    const { calls } = useScript((ctx) => {
      if (ctx.prompt.startsWith("[Double-check pass")) {
        return { text: "Double-checked: reran the suite, still green. @Vera ready for you." };
      }
      if (ctx.bot.name === "Nova") return { text: "Patched the parser.", steps: [SHELL_STEP] };
      return { text: "Looks right." };
    });
    await _roomHumanMessageForTests(group.id, "@Nova patch the parser");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot)).toEqual(["Nova", "Nova", "Vera"]);
    expect(spoken(group)).toEqual([
      "Nova: Patched the parser.",
      "Nova: Double-checked: reran the suite, still green. @Vera ready for you.",
      "Vera: Looks right.",
    ]);
    expect(roomMessages(group).find((m) => m.bot?.name === "Nova")!.turn?.verified).toBe(true);
  });

  test("a review that only checks does not itself get reviewed (no review-of-review loop)", async () => {
    setBotsSettings({ collabLevel: 5, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"], ["Vera", "QA"]]);
    const edit: BotStep = { id: "e1", kind: "edit", label: "Edit src/upload.ts", status: "done" };
    const { calls } = useScript((ctx) => {
      if (ctx.prompt.includes("Peer review:")) return { text: "Approved: ran the suite.", steps: [SHELL_STEP] };
      if (ctx.prompt.includes("Close the loop")) return { text: "Done: retry added and verified." };
      if (ctx.bot.name === "Nova" && ctx.prompt.includes("addressed you directly")) {
        return { text: "Added retry.", steps: [edit, SHELL_STEP] };
      }
      return { text: "[[pass]]" };
    });
    await _roomHumanMessageForTests(group.id, "@Nova add retry to uploads");
    await _waitRoomIdleForTests(group.id);
    // Exactly one review (by QA), then the lead wraps up. Running tests during a
    // review is checking, not new work that needs its own review.
    expect(calls.filter((c) => c.prompt.includes("Peer review:")).map((c) => c.bot)).toEqual(["Vera"]);
    expect(spoken(group)).toEqual([
      "Nova: Added retry.",
      "Vera: Approved: ran the suite.",
      "Atlas: Done: retry added and verified.",
    ]);
  });

  test("a reviewer who changes something does get a second look", async () => {
    // Crew level allows two review rounds; Team level stops after one.
    setBotsSettings({ collabLevel: 4, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"], ["Vera", "QA"]]);
    const edit: BotStep = { id: "e1", kind: "edit", label: "Edit src/upload.ts", status: "done" };
    let reviews = 0;
    const { calls } = useScript((ctx) => {
      if (ctx.prompt.includes("Peer review:")) {
        reviews += 1;
        return reviews === 1
          ? { text: "Found an off-by-one and fixed it.", steps: [{ ...edit, id: "e2" }] }
          : { text: "Approved." };
      }
      if (ctx.prompt.includes("Close the loop")) return { text: "Wrapped up." };
      if (ctx.prompt.includes("addressed you directly")) return { text: "Added retry.", steps: [edit] };
      return { text: "[[pass]]" };
    });
    await _roomHumanMessageForTests(group.id, "@Nova add retry to uploads");
    await _waitRoomIdleForTests(group.id);
    const reviews2 = calls.filter((c) => c.prompt.includes("Peer review:"));
    // Vera reviews Nova and edits; someone other than Vera then reviews Vera's change.
    expect(reviews2.map((c) => c.bot)[0]).toBe("Vera");
    expect(reviews2).toHaveLength(2);
    expect(reviews2[1]!.bot).not.toBe("Vera");
    expect(reviews2[1]!.prompt).toContain("Peer review: Vera reported finished work");

    // At Team level the same script stops after the first review.
    setBotsSettings({ collabLevel: 3 });
    reviews = 0;
    const before = calls.length;
    await _roomHumanMessageForTests(group.id, "@Nova add retry to downloads too");
    await _waitRoomIdleForTests(group.id);
    expect(calls.slice(before).filter((c) => c.prompt.includes("Peer review:"))).toHaveLength(1);
  });

  test("asked together, one waits on the other: the waiter is woken when the work lands", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"], ["Vera", "QA"]]);
    const edit: BotStep = { id: "e1", kind: "edit", label: "Edit src/upload.ts", status: "done" };
    const { calls } = useScript((ctx) => {
      if (ctx.bot.name === "Nova") return { text: "Retry is in.", steps: [edit] };
      if (ctx.prompt.includes("has now reported on their part")) {
        return { text: "Verified: 14 tests pass with the retry.", steps: [SHELL_STEP] };
      }
      return { text: "Waiting on Nova's fix before I verify." };
    });
    await _roomHumanMessageForTests(group.id, "@Nova add retry, @Vera verify it afterwards");
    await _waitRoomIdleForTests(group.id);
    expect(calls.map((c) => c.bot).sort()).toEqual(["Nova", "Vera", "Vera"]);
    const again = calls.filter((c) => c.bot === "Vera")[1]!;
    expect(again.prompt).toContain("Nova has now reported on their part of the same request");
    expect(again.prompt).toContain("▸ Nova: Retry is in.");
    const said = spoken(group);
    expect(said).toContain("Vera: Waiting on Nova's fix before I verify.");
    expect(said[said.length - 1]).toBe("Vera: Verified: 14 tests pass with the retry.");
    // Vera's verification after the change counts as its review — none is called on top.
    expect(calls.some((c) => c.prompt.includes("Peer review:"))).toBe(false);
  });

  test("a check that ran before the change landed is redone; the one who made the change is left alone", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group } = await makeTeam([["Atlas", "Lead"], ["Nova", "Developer"], ["Vera", "QA"]]);
    const edit: BotStep = { id: "e1", kind: "edit", label: "Edit src/upload.ts", status: "done" };
    const { calls } = useScript(async (ctx) => {
      if (ctx.bot.name === "Nova") {
        // Nova is still working when Vera's early check comes in.
        await new Promise((r) => setTimeout(r, 25));
        return { text: "Retry is in.", steps: [edit] };
      }
      return ctx.prompt.includes("has now reported on their part")
        ? { text: "Re-ran against the fix: 14 tests pass.", steps: [SHELL_STEP] }
        : { text: "Suite passes.", steps: [SHELL_STEP] };
    });
    await _roomHumanMessageForTests(group.id, "@Nova add retry, @Vera run the suite");
    await _waitRoomIdleForTests(group.id);
    // Vera checked too early (before the edit), so she is picked up again once it
    // lands. Nova, who made the change, is not sent back just because Vera reported.
    expect(calls.filter((c) => c.bot === "Nova")).toHaveLength(1);
    const vera = calls.filter((c) => c.bot === "Vera");
    expect(vera).toHaveLength(2);
    expect(vera[1]!.prompt).toContain("Nova has now reported on their part of the same request");
    expect(calls.some((c) => c.prompt.includes("Vera has now reported on their part"))).toBe(false);
    expect(spoken(group)).toContain("Vera: Re-ran against the fix: 14 tests pass.");
    // Vera's second run exercised the change, so nobody is asked to review it again.
    expect(calls.some((c) => c.prompt.includes("Peer review: Nova"))).toBe(false);
  });

  test("no double-check below max depth, or for plain conversation", async () => {
    setBotsSettings({ collabLevel: 1, reasoningDepth: 4 });
    const a = await makeTeam([["Nova"], ["Vera"]]);
    const first = useScript(() => ({ text: "Patched.", steps: [SHELL_STEP] }));
    await _roomHumanMessageForTests(a.group.id, "@Nova patch it");
    await _waitRoomIdleForTests(a.group.id);
    expect(first.calls).toHaveLength(1);

    setBotsSettings({ reasoningDepth: 5 });
    const second = useScript(() => ({ text: "Hello!" }));
    await _roomHumanMessageForTests(a.group.id, "@Nova hi");
    await _waitRoomIdleForTests(a.group.id);
    expect(second.calls).toHaveLength(1);
  });

  test("progress updates post into the room and can wake a teammate", async () => {
    setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Nova"], ["Vera"]]);
    let update: Record<string, unknown> = {};
    const { calls } = useScript((ctx) => {
      if (ctx.bot.name === "Nova") {
        update = postTeamUpdate({
          projectId: ctx.projectId,
          chatId: ctx.chatId,
          text: "Halfway: build is green. @Vera start smoke tests.",
        });
        return { text: "All done." };
      }
      return { text: "Smoke tests pass." };
    });
    await _roomHumanMessageForTests(group.id, "@Nova ship it");
    await _waitRoomIdleForTests(group.id);
    expect(update).toEqual({ ok: true, posted: true, woke: ["Vera"] });
    expect(calls.map((c) => c.bot)).toEqual(["Nova", "Vera"]);
    expect(spoken(group)).toEqual([
      "Nova: Halfway: build is green. @Vera start smoke tests.",
      "Nova: All done.",
      "Vera: Smoke tests pass.",
    ]);
    // Outside a room turn there is nowhere to post.
    const solo = postTeamUpdate({
      projectId: bots[0]!.projectId,
      chatId: bots[0]!.primaryChatId,
      text: "hello?",
    });
    expect(solo.ok).toBe(false);
  });

  test("turn prompt carries the room roster, the reason, and both dials", async () => {
    const { group, bots } = await makeTeam([["Atlas", "Lead"], ["Nova", "Dev"]]);
    const prompt = buildRoomTurnPrompt({
      group,
      bot: bots[1]!,
      isLead: false,
      wakes: [{ reason: "mention", fromBot: { id: bots[0]!.id, name: "Atlas" } }],
      transcript: "▸ Atlas: @Nova go",
      collabLevel: 5,
      depthLevel: 5,
    });
    expect(prompt).toContain('[Team room: "Squad"]');
    expect(prompt).toContain("- Nova [you] — Dev");
    expect(prompt).toContain("- Atlas [lead] — Lead");
    expect(prompt).toContain("Atlas mentioned you");
    expect(prompt).toContain("reply with exactly [[pass]]");
    expect(prompt).toContain("Do not prefix your name and do not speak for teammates");
    expect(prompt).toContain("reasoning depth 5/5: Exhaustive");
    expect(prompt).toContain("independent review");
    expect(prompt).toContain("Match your effort to the ask");

    // An unaddressed simple question is the lead's to answer, not a team project.
    const triage = buildRoomTurnPrompt({
      group,
      bot: bots[0]!,
      isLead: true,
      wakes: [{ reason: "operator", addressed: "lead" }],
      transcript: "  Operator: what port does the API use?",
      collabLevel: 5,
      depthLevel: 5,
    });
    expect(triage).toContain("you are the lead");
    expect(triage).toContain("just answer it");

    const lean = buildRoomTurnPrompt({
      group,
      bot: bots[1]!,
      isLead: false,
      wakes: [{ reason: "operator", addressed: "direct" }],
      transcript: "",
      collabLevel: 1,
      depthLevel: 1,
    });
    expect(lean).toContain("reasoning depth 1/5: Quick");
    expect(lean).toContain("does not wake them");
    expect(lean).not.toContain("independent review");
  });
});

describe("teammate messages and follow-ups", () => {
  test("Solo collaboration refuses bot-to-bot messages and follow-ups", async () => {
    setBotsSettings({ collabLevel: 1 });
    const a = await createBot({ name: "Atlas" });
    await createBot({ name: "Nova" });
    const dm = await sendTeamMessage({
      projectId: a.projectId,
      chatId: a.primaryChatId,
      to: "Nova",
      text: "help",
    });
    expect(dm.ok).toBe(false);
    expect(String(dm.error)).toContain("turned off");
    const fu = scheduleFollowUp({
      projectId: a.projectId,
      chatId: a.primaryChatId,
      inMinutes: 5,
      note: "check",
    });
    expect(fu.ok).toBe(false);
  });

  test("unknown teammate lists who is on the team", async () => {
    setBotsSettings({ collabLevel: 5 });
    const a = await createBot({ name: "Atlas" });
    await createBot({ name: "Nova" });
    const dm = await sendTeamMessage({
      projectId: a.projectId,
      chatId: a.primaryChatId,
      to: "Zed",
      text: "help",
    });
    expect(dm.ok).toBe(false);
    expect(dm.teammates).toEqual(["Nova"]);
  });

  test("follow-ups persist, are capped per bot, and fire into the room they were set in", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas"], ["Nova"]]);
    const nova = bots[1]!;
    let seatChat = "";
    const { calls } = useScript((ctx) => {
      seatChat = ctx.chatId;
      return { text: ctx.prompt.includes("follow-up you scheduled") ? "Deploy is healthy." : "Deploying." };
    });
    await _roomHumanMessageForTests(group.id, "@Nova deploy");
    await _waitRoomIdleForTests(group.id);

    const made = scheduleFollowUp({
      projectId: nova.projectId,
      chatId: seatChat,
      inMinutes: 20,
      note: "confirm the deploy is healthy",
    });
    expect(made.ok).toBe(true);
    expect(String(made.where)).toContain('team room "Squad"');
    expect(listFollowUps(nova.id)).toHaveLength(1);
    // Level 3 allows four pending per bot.
    for (let i = 0; i < 3; i++) {
      expect(
        scheduleFollowUp({ projectId: nova.projectId, chatId: seatChat, inMinutes: 30, note: `n${i}` }).ok,
      ).toBe(true);
    }
    const over = scheduleFollowUp({ projectId: nova.projectId, chatId: seatChat, inMinutes: 30, note: "x" });
    expect(over.ok).toBe(false);
    for (const f of listFollowUps(nova.id).slice(1)) cancelFollowUp(f.id, nova.id);

    expect(await tickFollowUps(Date.now())).toBe(0);
    expect(await tickFollowUps(Date.now() + 21 * 60_000)).toBe(1);
    await _waitRoomIdleForTests(group.id);
    expect(listFollowUps(nova.id)).toHaveLength(0);
    expect(calls[calls.length - 1]!.prompt).toContain(
      "A follow-up you scheduled is due: confirm the deploy is healthy",
    );
    expect(spoken(group)).toEqual(["Nova: Deploying.", "Nova: Deploy is healthy."]);
  });

  test("a follow-up into a room that spent its budget gets only a small slice", async () => {
    setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const { group, bots } = await makeTeam([["Atlas"], ["Nova"]]);
    const nova = bots[1]!;
    let seatChat = "";
    const { calls } = useScript((ctx) => {
      if (ctx.bot.name === "Nova") seatChat = ctx.chatId;
      return { text: ctx.bot.name === "Atlas" ? "@Nova your move" : "@Atlas your move" };
    });
    await _roomHumanMessageForTests(group.id, "@Atlas start");
    await _waitRoomIdleForTests(group.id);
    const spent = calls.length;
    expect(spent).toBeGreaterThan(18);

    scheduleFollowUp({ projectId: nova.projectId, chatId: seatChat, inMinutes: 5, note: "check" });
    expect(await tickFollowUps(Date.now() + 6 * 60_000)).toBe(1);
    await _waitRoomIdleForTests(group.id);
    // Level 3: a twelfth of 54.
    expect(calls.length - spent).toBe(4);
  });
});
