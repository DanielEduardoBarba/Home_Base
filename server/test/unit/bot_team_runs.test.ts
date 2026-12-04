/**
 * Bots end to end, through the real run path: WebSocket message → run engine →
 * stream events → team engine → room transcript / bot wire.
 *
 * Only the Cursor SDK itself is faked (at the module boundary), so everything
 * Home Base does around a model turn is exercised for real: message ids on
 * stream events, the activity trail, delivery acks, the double-check pass,
 * teammate messages with their replies, queueing without cancelling, and the
 * stall watchdog.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";

const runtime = mkdtempSync(join(tmpdir(), "hb-team-runs-rt-"));
const botRoot = mkdtempSync(join(tmpdir(), "hb-team-runs-ws-"));
const projectsPath = join(runtime, "projects.json");
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;
process.env.HOMEBASE_PROJECTS = projectsPath;
writeFileSync(projectsPath, '{"projects":[]}\n');

type Update = Record<string, unknown>;
type FakeTools = Record<string, { execute: (args: Record<string, unknown>) => Promise<string> }>;
type Plan = {
  updates?: Update[];
  result?: string;
  /** Call a Home Base tool mid-turn, like the model would. */
  useTools?: (tools: FakeTools) => Promise<void>;
  /** Never finish on its own (until cancelled or released). */
  hang?: boolean;
  status?: string;
};
type Turn = { prompt: string; cwd: string; model: unknown; agentId: string };

let script: (turn: Turn) => Plan = () => ({ result: "ok" });
const turns: Turn[] = [];
const releases: Array<() => void> = [];
let agentSeq = 0;

const text = (t: string): Update => ({ type: "text-delta", text: t });
const shell = (callId: string, command: string): Update[] => [
  { type: "tool-call-started", callId, toolCall: { type: "shell", args: { command } } },
  { type: "tool-call-completed", callId, toolCall: { type: "shell", args: { command } } },
];

function makeAgent(opts: Record<string, unknown>, id?: string) {
  const agentId = id || `agent-${++agentSeq}`;
  const local = (opts.local || {}) as { cwd?: string; customTools?: FakeTools };
  return {
    agentId,
    send: async (
      message: string | { text: string },
      sendOpts: { onDelta?: (a: { update: Update }) => Promise<void> | void },
    ) => {
      const prompt = typeof message === "string" ? message : message.text;
      const turn: Turn = { prompt, cwd: String(local.cwd || ""), model: opts.model, agentId };
      turns.push(turn);
      const plan = script(turn);
      let cancelled = false;
      let release: (() => void) | null = null;
      const done = (async () => {
        for (const u of plan.updates || []) {
          if (cancelled) break;
          await sendOpts.onDelta?.({ update: u });
          await new Promise((r) => setTimeout(r, 1));
        }
        if (plan.useTools && !cancelled) await plan.useTools(local.customTools || {});
        if (plan.hang && !cancelled) {
          await new Promise<void>((r) => {
            release = r;
            releases.push(r);
          });
        }
        if (cancelled) return { status: "cancelled" };
        return { status: plan.status || "finished", result: plan.result };
      })();
      return {
        id: `run-${turns.length}`,
        wait: () => done,
        cancel: async () => {
          cancelled = true;
          release?.();
        },
        stream: async function* () {},
      };
    },
  };
}

// Other suites share this process and config resolves its paths once. Only when
// this file's runtime is the live one may it fake the SDK, reset stores, or
// create bots — never against the real checkout or another suite's runtime.
const { RUNTIME_DIR } = await import("../../src/config");
const OWNS_RUNTIME = RUNTIME_DIR === runtime;

if (OWNS_RUNTIME) mock.module("@cursor/sdk", () => ({
  Agent: {
    create: async (opts: Record<string, unknown>) => makeAgent(opts),
    resume: async (id: string, opts: Record<string, unknown>) => makeAgent(opts, id),
    listRuns: async () => ({ items: [] }),
    cancelRun: async () => undefined,
  },
  Cursor: {
    models: {
      list: async () => [
        {
          id: "think-model",
          displayName: "Think",
          parameters: [
            { id: "effort", values: [{ value: "low" }, { value: "high" }, { value: "max" }] },
          ],
        },
      ],
    },
  },
}));

const bots = await import("../../src/bots");
const team = await import("../../src/bot_team");
const cursor = await import("../../src/cursor");
type ChatMsg = import("../../src/cursor").ChatMsg;
type BotProfile = import("../../src/bots").BotProfile;

const describeIso = OWNS_RUNTIME ? describe : describe.skip;

/** Remove every bot this file created: registry entry, chats, and store row. */
function dropTestBots(): void {
  if (!OWNS_RUNTIME) return;
  team._resetBotTeamForTests();
  for (const bot of bots.listBotRoster({ includeHidden: true }).bots) {
    try {
      bots.deleteBot(bot.id);
    } catch {
      /* already gone */
    }
    cursor.purgeProjectWorkspace(bot.projectId);
  }
  bots._resetBotsStoreForTests();
}

const savedKey = process.env.CURSOR_API_KEY;
const savedStall = process.env.HOMEBASE_BOT_STALL_MS;

beforeAll(() => {
  if (!OWNS_RUNTIME) return;
  process.env.CURSOR_API_KEY = "test-key-never-sent";
  team.startBotTeam();
});

afterAll(() => {
  if (OWNS_RUNTIME) {
    team.stopBotTeam();
    if (savedKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = savedKey;
    if (savedStall === undefined) delete process.env.HOMEBASE_BOT_STALL_MS;
    else process.env.HOMEBASE_BOT_STALL_MS = savedStall;
    try {
      dropTestBots();
    } catch {
      /* ignore */
    }
  }
  rmSync(runtime, { recursive: true, force: true });
  rmSync(botRoot, { recursive: true, force: true });
});

beforeEach(() => {
  if (!OWNS_RUNTIME) return;
  dropTestBots();
  turns.length = 0;
  releases.length = 0;
  script = () => ({ result: "ok" });
  delete process.env.HOMEBASE_BOT_STALL_MS;
});

function tabOf(projectId: string, chatId: string) {
  return cursor.getWorkspace(projectId).tabs.find((t) => t.id === chatId)!;
}

/** What a Bots client would receive for this chat right now. */
function wire(projectId: string, chatId: string): ChatMsg[] {
  const ws = cursor.clientWorkspace(projectId) as { tabs: Array<{ id: string; messages: ChatMsg[] }> };
  return ws.tabs.find((t) => t.id === chatId)!.messages;
}

function listen(projectId: string): { events: Update[]; stop: () => void } {
  const events: Update[] = [];
  // Serialize on receipt, exactly as the WebSocket does — later mutations of a
  // live message must not rewrite what was already sent.
  const stop = cursor.subscribeCursor(projectId, (e) =>
    events.push(JSON.parse(JSON.stringify(e)) as Update),
  );
  return { events, stop };
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const idle = (bot: BotProfile, chatId = bot.primaryChatId) =>
  until(() => !cursor.isCursorChatRunning(bot.projectId, chatId) && !tabOf(bot.projectId, chatId).running);

/** The turn the model was asked to take, without the standing context around it. */
const ask = (t: Turn) => t.prompt.split("\n---\n").pop() || "";

describeIso("one-to-one bot chat through the real run path", () => {
  test("delivery ack, message ids on every stream event, activity trail, clean wire", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const nova = await bots.createBot({ name: "Nova", label: "Developer" });
    script = () => ({
      updates: [text("Let me look at the logs."), ...shell("c1", "bun test"), text("Fixed: the build is green.")],
      result: "Fixed: the build is green.",
    });
    const { events, stop } = listen(nova.projectId);
    const sent: Update[] = [];
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "fix the build", clientId: "c-1" },
      (d) => sent.push(d as Update),
    );
    await until(() => turns.length === 1);
    await idle(nova);
    stop();

    // The server confirms the send with the id of the message it stored.
    const userMsg = tabOf(nova.projectId, nova.primaryChatId).messages.find((m) => m.role === "user")!;
    expect(userMsg).toMatchObject({ text: "fix the build", clientId: "c-1", source: "web" });
    expect(sent).toContainEqual({
      type: "send-ack",
      chatId: nova.primaryChatId,
      clientId: "c-1",
      msgId: userMsg.id,
    });

    // The bot's standing context reached the model; the operator's bubble stayed clean.
    expect(turns[0]!.prompt).toContain('You are "Nova" (Developer)');
    expect(turns[0]!.prompt).toContain("reasoning depth 1/5: Quick");
    expect(ask(turns[0]!)).toBe("fix the build");
    expect(turns[0]!.cwd).toBe(nova.workspacePath);

    // Every text / tool event names the server message it belongs to.
    const textEvents = events.filter((e) => e.type === "text-delta");
    expect(textEvents.length).toBe(2);
    expect(textEvents.every((e) => typeof e.msgId === "string" && e.msgId)).toBe(true);
    expect(textEvents[0]!.msgId).not.toBe(textEvents[1]!.msgId);
    const toolEvents = events.filter((e) => e.type === "tool-delta");
    expect(toolEvents.length).toBe(2);
    expect(toolEvents[0]!.msgId).toBe(toolEvents[1]!.msgId);
    expect(toolEvents[0]!.step).toMatchObject({ kind: "shell", label: "bun test", status: "running" });
    expect(toolEvents[1]!.step).toMatchObject({ kind: "shell", label: "bun test", status: "done" });

    // The wire a client resyncs from carries the same ids, in order, with no payloads.
    const rows = wire(nova.projectId, nova.primaryChatId);
    expect(rows.map((m) => m.role)).toEqual(["user", "assistant", "step", "assistant"]);
    expect(rows[1]!.id).toBe(String(textEvents[0]!.msgId));
    expect(rows[2]!.id).toBe(String(toolEvents[0]!.msgId));
    expect(rows[3]!.id).toBe(String(textEvents[1]!.msgId));
    expect(rows[3]!.text).toBe("Fixed: the build is green.");
    expect(rows.every((m) => m.tool === undefined)).toBe(true);

    // Quick depth: no double-check pass. Real work lands in the bot's work log.
    expect(turns).toHaveLength(1);
    const logs = bots.listBotMemory(nova.id).bot.filter((m) => m.kind === "work_log");
    expect(logs).toHaveLength(1);
    expect(logs[0]!.text).toContain("Fixed: the build is green.");
  });

  test("reasoning depth max: a double-check pass follows real work, exactly once", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 5 });
    const nova = await bots.createBot({ name: "Nova" });
    script = (t) =>
      ask(t).startsWith("[Double-check pass")
        ? { updates: [...shell("c2", "bun test")], result: "Double-checked: suite is green." }
        : { updates: [...shell("c1", "bun test"), text("Patched.")], result: "Patched." };
    const { events, stop } = listen(nova.projectId);
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "patch the parser", clientId: "c-1" },
      () => undefined,
    );
    await until(() => turns.length === 2);
    await idle(nova);
    await new Promise((r) => setTimeout(r, 30));

    // One check, not a loop: the check's own work does not trigger another.
    expect(turns).toHaveLength(2);
    expect(turns[0]!.prompt).toContain("reasoning depth 5/5: Exhaustive");
    const msgs = tabOf(nova.projectId, nova.primaryChatId).messages;
    const users = msgs.filter((m) => m.role === "user");
    expect(users.map((m) => m.note || "")).toEqual(["", "verify"]);
    expect(users[1]!.source).toBe("system");
    const answers = msgs.filter((m) => m.role === "assistant").map((m) => m.text);
    expect(answers).toEqual(["Patched.", "Double-checked: suite is green."]);

    // The check held and changed nothing: recorded as such, and clients are told,
    // so the chat marks the original answer instead of adding a second message.
    expect(users[1]!.turn).toMatchObject({ status: "done", reason: "verify", verified: true });
    const stamped = events.filter((e) => e.type === "room-msg");
    expect(stamped).toHaveLength(1);
    expect(stamped[0]).toMatchObject({
      chatId: nova.primaryChatId,
      msg: { id: users[1]!.id, note: "verify", turn: { status: "done", verified: true } },
    });
    stop();
    // The roster preview stays on the answer, not the confirmation line after it.
    expect(team.getBotsActivity().bots[nova.id]).toMatchObject({ working: false, preview: "Patched." });
  });

  test("a double-check that edits, or is stopped, is never recorded as verified", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 5 });
    const nova = await bots.createBot({ name: "Nova" });
    const edit = (callId: string): Update[] => {
      const toolCall = { type: "edit", args: { path: `${nova.workspacePath}/parser.ts` } };
      return [
        { type: "tool-call-started", callId, toolCall },
        { type: "tool-call-completed", callId, toolCall },
      ];
    };
    const verifyRow = () =>
      tabOf(nova.projectId, nova.primaryChatId)
        .messages.filter((m) => m.role === "user" && m.note === "verify")
        .pop()!;

    // 1) The check finds a problem and fixes it.
    script = (t) =>
      ask(t).startsWith("[Double-check pass")
        ? { updates: [...edit("e2"), text("Empty input was still broken — fixed.")], result: "fixed" }
        : { updates: [...shell("c1", "bun test"), text("Patched.")], result: "Patched." };
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "patch the parser" },
      () => undefined,
    );
    await until(() => turns.length === 2);
    await idle(nova);
    await until(() => !!verifyRow().turn);
    expect(verifyRow().turn).toMatchObject({ status: "done", reason: "verify" });
    expect(verifyRow().turn!.verified).toBeUndefined();

    // 2) The operator stops the check partway.
    script = (t) =>
      ask(t).startsWith("[Double-check pass")
        ? { updates: [text("Double-checked: ")], hang: true }
        : { updates: [...shell("c3", "bun test"), text("Patched again.")], result: "Patched again." };
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "patch it once more" },
      () => undefined,
    );
    await until(() => turns.length === 4 && releases.length === 1);
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "cancel", chatId: nova.primaryChatId },
      () => undefined,
    );
    await idle(nova);
    await until(() => !!verifyRow().turn);
    expect(verifyRow().turn!.status).toBe("interrupted");
    expect(verifyRow().turn!.verified).toBeUndefined();
    // Stopping the check does not start another one.
    await new Promise((r) => setTimeout(r, 30));
    expect(turns).toHaveLength(4);
  });

  test("plain conversation gets no double-check, even at max depth", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 5 });
    const nova = await bots.createBot({ name: "Nova" });
    script = () => ({ updates: [text("Morning!")], result: "Morning!" });
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "good morning" },
      () => undefined,
    );
    await until(() => turns.length === 1);
    await idle(nova);
    await new Promise((r) => setTimeout(r, 30));
    expect(turns).toHaveLength(1);
    expect(bots.listBotMemory(nova.id).bot.filter((m) => m.kind === "work_log")).toHaveLength(0);
  });

  test("reasoning depth picks the model's effort setting", async () => {
    const nova = await bots.createBot({ name: "Nova", model: "think-model" });
    const send = async () => {
      const before = turns.length;
      await cursor.handleCursorMessage(
        nova.projectId,
        { type: "send", chatId: nova.primaryChatId, prompt: `hello ${before}` },
        () => undefined,
      );
      await until(() => turns.length === before + 1);
      await idle(nova);
      return turns[before]!.model;
    };
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 5 });
    expect(await send()).toEqual({ id: "think-model", params: [{ id: "effort", value: "max" }] });
    bots.setBotsSettings({ reasoningDepth: 3 });
    expect(await send()).toEqual({ id: "think-model", params: [{ id: "effort", value: "high" }] });
    bots.setBotsSettings({ reasoningDepth: 1 });
    expect(await send()).toEqual({ id: "think-model", params: [{ id: "effort", value: "low" }] });

    // "auto" (and models with no effort setting) run untouched.
    bots.updateBot(nova.id, { model: "auto" });
    bots.setBotsSettings({ reasoningDepth: 5 });
    expect(await send()).toEqual({ id: "auto" });
  });

  test("a routine or remote controller waits its turn instead of cancelling live work", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const nova = await bots.createBot({ name: "Nova" });
    script = (t) =>
      ask(t).includes("long job")
        ? { updates: [text("Working")], hang: true, result: "Long job done." }
        : { updates: [text("Routine handled.")], result: "Routine handled." };
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "do the long job" },
      () => undefined,
    );
    await until(() => releases.length === 1);

    const queued = await bots.botChatSend({ botId: nova.id, prompt: "[Bot routine: health]", sourceLabel: "cron" });
    expect(queued.status).toBe("started");
    await new Promise((r) => setTimeout(r, 60));
    // Still the first turn — the queued prompt did not interrupt it.
    expect(turns).toHaveLength(1);
    expect(cursor.isCursorChatRunning(nova.projectId, nova.primaryChatId)).toBe(true);

    releases[0]!();
    await until(() => turns.length === 2);
    await idle(nova);
    const msgs = tabOf(nova.projectId, nova.primaryChatId).messages;
    expect(msgs.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([
      "Long job done.",
      "Routine handled.",
    ]);
    // The controller's words are the bubble — not the bot's whole standing context.
    const routine = msgs.filter((m) => m.role === "user")[1]!;
    expect(routine.text).toBe("[Bot routine: health]");
    expect(routine).toMatchObject({ source: "mcp", sourceLabel: "cron" });
  });

  test("the operator's own message still redirects a live turn", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const nova = await bots.createBot({ name: "Nova" });
    script = (t) =>
      ask(t).includes("old thing")
        ? { updates: [text("Starting the old thing")], hang: true }
        : { updates: [text("On the new thing.")], result: "On the new thing." };
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "do the old thing" },
      () => undefined,
    );
    await until(() => releases.length === 1);
    const sent: Update[] = [];
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "stop — do the new thing", clientId: "c-2" },
      (d) => sent.push(d as Update),
    );
    // Queued sends are confirmed right away, so the bubble never looks lost.
    await until(() => sent.some((e) => e.type === "send-ack" && e.clientId === "c-2"));
    await until(() => turns.length === 2, 8000);
    await idle(nova);
    expect(ask(turns[1]!)).toBe("stop — do the new thing");
    const last = tabOf(nova.projectId, nova.primaryChatId).messages.filter((m) => m.role === "assistant").pop()!;
    expect(last.text).toBe("On the new thing.");
  });

  test("a run that goes silent is stopped and reported — the chat never hangs", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    process.env.HOMEBASE_BOT_STALL_MS = "120";
    const nova = await bots.createBot({ name: "Nova" });
    script = () => ({ updates: [text("Thinking")], hang: true });
    const { events, stop } = listen(nova.projectId);
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "go" },
      () => undefined,
    );
    await until(() => events.some((e) => e.type === "error" && e.stalled === true), 8000);
    await idle(nova);
    stop();
    const err = events.find((e) => e.type === "error")!;
    expect(String(err.error)).toContain("no activity");
    expect(tabOf(nova.projectId, nova.primaryChatId).running).toBe(false);
    expect(cursor.getLastCursorRunError(nova.projectId, nova.primaryChatId)).toContain("no activity");
  });
});

describeIso("team room through the real run path", () => {
  test("each bot runs as its own agent; the room gets its message, steps and review", async () => {
    bots.setBotsSettings({ collabLevel: 3, reasoningDepth: 1 });
    const nova = await bots.createBot({ name: "Nova", label: "Developer" });
    const vera = await bots.createBot({ name: "Vera", label: "QA" });
    const group = await bots.createBotGroup({ name: "Squad", botIds: [nova.id, vera.id] });
    script = (t) => {
      if (t.prompt.includes('You are "Nova"')) {
        return {
          updates: [text("On it."), ...shell("c1", "bun test"), text("Patched the parser.")],
          result: "Patched the parser.",
        };
      }
      return { updates: [...shell("c2", "bun test")], result: "Approved: suite passes." };
    };
    const { events, stop } = listen(group.projectId);
    const sent: Update[] = [];
    await cursor.handleCursorMessage(
      group.projectId,
      { type: "send", chatId: group.chatId, prompt: "@Nova patch the parser", clientId: "c-9" },
      (d) => sent.push(d as Update),
    );
    // The room is busy from the moment the message lands.
    expect(tabOf(group.projectId, group.chatId).running).toBe(true);
    expect(await team._waitRoomIdleForTests(group.id, 8000)).toBe(true);
    stop();

    expect(sent.some((e) => e.type === "send-ack" && e.clientId === "c-9")).toBe(true);
    // Two separate agents, each in its own workspace, with its own persona.
    expect(turns.map((t) => t.cwd)).toEqual([nova.workspacePath, vera.workspacePath]);
    expect(turns[0]!.agentId).not.toBe(turns[1]!.agentId);
    expect(turns[0]!.prompt).toContain('You are "Nova" (Developer)');
    expect(turns[0]!.prompt).toContain("The operator addressed you directly");
    expect(turns[0]!.prompt).toContain("▸ Operator: @Nova patch the parser");
    expect(turns[1]!.prompt).toContain('You are "Vera" (QA)');
    expect(turns[1]!.prompt).toContain("Peer review: Nova reported finished work");
    expect(turns[1]!.prompt).toContain("▸ Nova: Patched the parser.");

    const room = tabOf(group.projectId, group.chatId).messages;
    expect(room.map((m) => `${m.role}:${m.bot?.name || ""}:${m.text}`)).toEqual([
      "user::@Nova patch the parser",
      "assistant:Nova:Patched the parser.",
      "assistant:Vera:Approved: suite passes.",
    ]);
    const card = room[1]!;
    expect(card.turn).toMatchObject({ status: "done", reason: "operator" });
    expect(card.streaming).toBe(false);
    // Narration before the work is folded into the trail; the answer is the message.
    expect(card.steps!.map((s) => `${s.kind}:${s.label}:${s.status}`)).toEqual([
      "note:On it.:done",
      "shell:bun test:done",
    ]);
    expect(room[2]!.turn).toMatchObject({ status: "done", reason: "review" });

    // Live: the card streamed under one id and finished with the same id.
    const cardEvents = events.filter((e) => e.type === "room-msg" && (e.msg as ChatMsg).id === card.id);
    expect(cardEvents.length).toBe(2);
    expect((cardEvents[0]!.msg as ChatMsg).turn?.status).toBe("working");
    expect(events.some((e) => e.type === "room-step" && e.msgId === card.id)).toBe(true);
    const streamed = events
      .filter((e) => e.type === "room-delta" && e.msgId === card.id)
      .map((e) => (e.replace ? `=${e.text}` : `+${e.append}`));
    expect(streamed).toEqual(["=On it.", "=", "=Patched the parser."]);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(tabOf(group.projectId, group.chatId).running).toBe(false);

    // Seat sessions are private. Nova's seat lives in the same project that hosts
    // the room, yet a client watching that project never hears from it or lists it.
    const seats = bots.getBotGroup(group.id)!.seats!;
    const novaSeat = seats[nova.id]!;
    expect(tabOf(nova.projectId, novaSeat).messages.some((m) => m.role === "tool")).toBe(true);
    expect(room.some((m) => m.role === "tool")).toBe(false);
    expect(events.some((e) => e.chatId === novaSeat)).toBe(false);
    expect(events.some((e) => e.type === "tab" && (e.tab as { id: string }).id === novaSeat)).toBe(false);
    const listed = (cursor.clientWorkspace(nova.projectId) as { tabs: Array<{ id: string }> }).tabs.map(
      (t) => t.id,
    );
    expect(listed).toContain(group.chatId);
    expect(listed).toContain(nova.primaryChatId);
    expect(listed).not.toContain(novaSeat);
  });

  test("Stop in a room cancels the live agent run and frees everything", async () => {
    bots.setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    const nova = await bots.createBot({ name: "Nova" });
    const vera = await bots.createBot({ name: "Vera" });
    const group = await bots.createBotGroup({ name: "Squad", botIds: [nova.id, vera.id] });
    script = () => ({ updates: [text("Half an answ")], hang: true });
    await cursor.handleCursorMessage(
      group.projectId,
      { type: "send", chatId: group.chatId, prompt: "@Nova start" },
      () => undefined,
    );
    await until(() => releases.length === 1);
    const seat = bots.getBotGroup(group.id)!.seats![nova.id]!;
    expect(cursor.isCursorChatRunning(nova.projectId, seat)).toBe(true);

    const sent: Update[] = [];
    await cursor.handleCursorMessage(
      group.projectId,
      { type: "cancel", chatId: group.chatId },
      (d) => sent.push(d as Update),
    );
    expect(sent).toContainEqual({ type: "cancelled", ok: true, chatId: group.chatId });
    expect(await team._waitRoomIdleForTests(group.id, 8000)).toBe(true);
    expect(cursor.isCursorChatRunning(nova.projectId, seat)).toBe(false);
    const card = tabOf(group.projectId, group.chatId).messages.find((m) => m.bot)!;
    expect(card.turn?.status).toBe("interrupted");
    expect(card.text).toBe("Half an answ");
    expect(tabOf(group.projectId, group.chatId).running).toBe(false);
  });

  test("a stalled member is reported in the room and the room moves on", async () => {
    bots.setBotsSettings({ collabLevel: 2, reasoningDepth: 1 });
    process.env.HOMEBASE_BOT_STALL_MS = "120";
    const nova = await bots.createBot({ name: "Nova" });
    const vera = await bots.createBot({ name: "Vera" });
    const group = await bots.createBotGroup({ name: "Squad", botIds: [nova.id, vera.id] });
    script = () => ({ hang: true });
    await cursor.handleCursorMessage(
      group.projectId,
      { type: "send", chatId: group.chatId, prompt: "@Nova start" },
      () => undefined,
    );
    expect(await team._waitRoomIdleForTests(group.id, 8000)).toBe(true);
    const card = tabOf(group.projectId, group.chatId).messages.find((m) => m.bot)!;
    expect(card.turn?.status).toBe("error");
    expect(card.text).toContain("no activity");
    expect(tabOf(group.projectId, group.chatId).running).toBe(false);
  });
});

describeIso("bots messaging each other", () => {
  test("ask a teammate and wait: the answer comes back into the same turn", async () => {
    bots.setBotsSettings({ collabLevel: 5, reasoningDepth: 1 });
    const atlas = await bots.createBot({ name: "Atlas", label: "Lead" });
    const nova = await bots.createBot({ name: "Nova", label: "Developer" });
    let reply: Record<string, unknown> = {};
    script = (t) => {
      if (t.prompt.includes('You are "Nova"')) {
        return { updates: [text("It listens on 8081.")], result: "It listens on 8081." };
      }
      return {
        useTools: async (tools) => {
          reply = JSON.parse(
            await tools.homebase_team_message!.execute({
              to: "Nova",
              text: "Which port does the dev API use?",
              wait: true,
            }),
          ) as Record<string, unknown>;
        },
        result: "Nova says 8081.",
      };
    };
    await cursor.handleCursorMessage(
      atlas.projectId,
      { type: "send", chatId: atlas.primaryChatId, prompt: "what port is the dev API on?" },
      () => undefined,
    );
    await until(() => turns.length === 2);
    await idle(atlas);
    await idle(nova);

    expect(reply).toEqual({ ok: true, to: "Nova", reply: "It listens on 8081." });
    // The ask is visible in Nova's own chat, attributed to Atlas.
    const novaMsgs = tabOf(nova.projectId, nova.primaryChatId).messages;
    const dm = novaMsgs.find((m) => m.role === "user")!;
    expect(dm.fromBot).toEqual({ id: atlas.id, name: "Atlas" });
    expect(dm.note).toBe("dm");
    expect(dm.text).toContain("who is waiting on your answer");
    expect(dm.text).toContain("Which port does the dev API use?");
    expect(tabOf(atlas.projectId, atlas.primaryChatId).messages.filter((m) => m.role === "assistant").pop()!.text).toBe(
      "Nova says 8081.",
    );
    // A waited answer is consumed in the turn — it is not delivered a second time.
    expect(tabOf(atlas.projectId, atlas.primaryChatId).messages.filter((m) => m.fromBot)).toHaveLength(0);
  });

  test("hand off without waiting: the reply arrives later as a message and wakes the sender", async () => {
    bots.setBotsSettings({ collabLevel: 5, reasoningDepth: 1 });
    const atlas = await bots.createBot({ name: "Atlas" });
    const nova = await bots.createBot({ name: "Nova" });
    let handoff: Record<string, unknown> = {};
    script = (t) => {
      const mine = ask(t);
      if (t.prompt.includes('You are "Nova"')) {
        return { updates: [text("Report is in reports/q3.md.")], result: "Report is in reports/q3.md." };
      }
      if (mine.startsWith("[Reply from your teammate Nova")) {
        return { updates: [text("Nova finished the report.")], result: "Nova finished the report." };
      }
      return {
        useTools: async (tools) => {
          handoff = JSON.parse(
            await tools.homebase_team_message!.execute({ to: "Nova", text: "Please write the Q3 report." }),
          ) as Record<string, unknown>;
        },
        result: "Handed the report to Nova.",
      };
    };
    await cursor.handleCursorMessage(
      atlas.projectId,
      { type: "send", chatId: atlas.primaryChatId, prompt: "get the Q3 report written" },
      () => undefined,
    );
    await until(() => turns.length === 3);
    await idle(atlas);
    await idle(nova);

    expect(handoff).toMatchObject({ ok: true, sent: true, to: "Nova" });
    const atlasMsgs = tabOf(atlas.projectId, atlas.primaryChatId).messages;
    const back = atlasMsgs.find((m) => m.fromBot)!;
    expect(back.fromBot).toEqual({ id: nova.id, name: "Nova" });
    expect(back.note).toBe("dm-reply");
    expect(back.text).toContain("Report is in reports/q3.md.");
    expect(atlasMsgs.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual([
      "Handed the report to Nova.",
      "Nova finished the report.",
    ]);
    // What a client sees for Atlas's chat: operator, answer, Nova's reply, follow-up.
    expect(wire(atlas.projectId, atlas.primaryChatId).map((m) => `${m.role}:${m.fromBot?.name || ""}`)).toEqual([
      "user:",
      "assistant:",
      "user:Nova",
      "assistant:",
    ]);
  });

  test("a bot saves to its own memory and it is in its context next turn", async () => {
    bots.setBotsSettings({ collabLevel: 1, reasoningDepth: 1 });
    const nova = await bots.createBot({ name: "Nova" });
    let saved: Record<string, unknown> = {};
    let refused: Record<string, unknown> = {};
    script = (t) =>
      ask(t).includes("remember")
        ? {
            useTools: async (tools) => {
              saved = JSON.parse(
                await tools.homebase_bot_remember!.execute({ text: "Always open a PR, never push to main", kind: "rule" }),
              ) as Record<string, unknown>;
              refused = JSON.parse(
                await tools.homebase_bot_remember!.execute({ text: "the deploy password is hunter2!" }),
              ) as Record<string, unknown>;
            },
            result: "Noted.",
          }
        : { result: "ok" };
    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "remember: always open a PR" },
      () => undefined,
    );
    await until(() => turns.length === 1);
    await idle(nova);
    expect(saved).toMatchObject({ ok: true, kind: "rule" });
    expect(refused.ok).toBe(false);
    expect(String(refused.error)).toMatch(/secret/i);

    await cursor.handleCursorMessage(
      nova.projectId,
      { type: "send", chatId: nova.primaryChatId, prompt: "what are my rules?" },
      () => undefined,
    );
    await until(() => turns.length === 2);
    await idle(nova);
    expect(turns[1]!.prompt).toContain("[rule] Always open a PR, never push to main");
    expect(turns[1]!.prompt).not.toContain("hunter2");
  });
});
