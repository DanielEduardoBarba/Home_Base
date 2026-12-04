import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import {
  _resetBotWorkersForTests,
  _setBotWorkerCapsForTests,
  _setBotWorkerRuntimeForTests,
  type BotWorker,
  type BotWorkerRuntime,
  cancelBotWorker,
  getBotWorker,
  listBotWorkers,
  recoverBotWorkersOnBoot,
  startBotWorker,
  workerCapsForDials,
  botWorkerCaps,
  _setBotWorkerDialsForTests,
} from "../../src/bot_workers";
import { buildHomebaseTools } from "../../src/homebase_tools";
import { getBot } from "../../src/bots";

type Settled = { projectId: string; chatId: string; outcome: "done" | "error" | "cancelled"; error?: string };

function fakeRuntime() {
  let listener: ((i: Settled) => void) | null = null;
  const started: Array<{ w: BotWorker; prompt: string }> = [];
  const cancelled: string[] = [];
  const wakes: Array<{ botId: string; prompt: string }> = [];
  const replies = new Map<string, string>();
  let n = 0;
  const r: BotWorkerRuntime = {
    getBot: (id) => getBot(id),
    createChat: () => ({ id: `chat${++n}` }),
    startRun: async (w, prompt) => {
      started.push({ w, prompt });
    },
    cancelRun: async (_p, chatId) => {
      cancelled.push(chatId);
      listener?.({ projectId: _p, chatId, outcome: "cancelled" });
      return true;
    },
    lastAssistantText: (_p, chatId) => replies.get(chatId) || "",
    onSettled: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    wake: async (botId, prompt) => {
      wakes.push({ botId, prompt });
    },
    scrub: (_b, t) => t.replace("SECRETVALUE", "[bot secret X]"),
  };
  const settle = async (i: Settled) => {
    listener?.(i);
    await new Promise((res) => setTimeout(res, 20));
  };
  return { r, started, cancelled, wakes, replies, settle };
}

describe("bot background workers (1.26)", () => {
  let f: ReturnType<typeof fakeRuntime>;
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotWorkersForTests();
    f = fakeRuntime();
    _setBotWorkerRuntimeForTests(f.r);
    _setBotWorkerCapsForTests({ perBot: 2, total: 3 });
  });
  afterEach(() => {
    _setBotWorkerRuntimeForTests(null);
    _setBotWorkerCapsForTests(null);
  });

  test("start runs in the bot's own project/chat; completion wakes the bot with a scrubbed report", async () => {
    const bot = await createBot({ name: "Worky" });
    const w = await startBotWorker({ botId: bot.id, title: "Audit deps", prompt: "Check outdated deps.", createdBy: "bot" });
    expect(w.status).toBe("running");
    expect(w.projectId).toBe(bot.projectId);
    expect(f.started[0]!.prompt).toContain("background worker");
    expect(f.started[0]!.prompt).toContain("Check outdated deps.");
    f.replies.set(w.chatId, "3 outdated. token SECRETVALUE seen.");
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    const done = getBotWorker(w.id)!;
    expect(done.status).toBe("done");
    expect(done.summary).toBe("3 outdated. token [bot secret X] seen.");
    expect(done.woke).toBe(true);
    expect(f.wakes).toHaveLength(1);
    expect(f.wakes[0]!.botId).toBe(bot.id);
    expect(f.wakes[0]!.prompt).toContain('"Audit deps"');
    expect(f.wakes[0]!.prompt).toContain("3 outdated.");
    // Unrelated chats settling never touch workers.
    await f.settle({ projectId: bot.projectId, chatId: "primary", outcome: "done" });
    expect(f.wakes).toHaveLength(1);
  });

  test("caps per bot and in total; errors wake, cancels do not; nested workers refused", async () => {
    const a = await createBot({ name: "CapA" });
    const b = await createBot({ name: "CapB" });
    const a1 = await startBotWorker({ botId: a.id, prompt: "one", createdBy: "bot" });
    await startBotWorker({ botId: a.id, prompt: "two", createdBy: "bot" });
    await expect(startBotWorker({ botId: a.id, prompt: "three", createdBy: "bot" })).rejects.toThrow(/already has 2/);
    const b1 = await startBotWorker({ botId: b.id, prompt: "b one", createdBy: "bot" });
    await expect(startBotWorker({ botId: b.id, prompt: "b two", createdBy: "bot" })).rejects.toThrow(/limit of 3/);
    await expect(
      startBotWorker({ botId: a.id, prompt: "nested", createdBy: "bot", fromChatId: a1.chatId }),
    ).rejects.toThrow(/cannot start more workers/);

    const c = await cancelBotWorker(a1.id);
    expect(c.status).toBe("cancelled");
    expect(f.cancelled).toEqual([a1.chatId]);
    await f.settle({ projectId: b1.projectId, chatId: b1.chatId, outcome: "error", error: "boom" });
    expect(getBotWorker(b1.id)!.status).toBe("error");
    expect(f.wakes.map((w) => w.botId)).toEqual([b.id]);
    expect(f.wakes[0]!.prompt).toContain("error: boom");
    // Capacity freed by the cancel.
    await startBotWorker({ botId: a.id, prompt: "again", createdBy: "bot" });
  });

  test("bots manage only their own workers; operator sees and stops all; seatmates lack operator tools", async () => {
    const a = await createBot({ name: "OwnA" });
    const b = await createBot({ name: "OwnB" });
    const seatA = buildHomebaseTools(a.projectId, false, { chatId: "chatA" }, "cursor");
    const seatB = buildHomebaseTools(b.projectId, false, { chatId: "chatB" }, "cursor");
    expect(seatA.homebase_bot_worker_list).toBeUndefined();
    expect(seatA.homebase_bot_worker_cancel).toBeUndefined();

    const started = JSON.parse(await seatA.homebase_worker_start!.execute({ title: "T", prompt: "do it" }));
    expect(started.ok).toBe(true);
    const id = started.worker.id as string;
    expect(started.worker.botId).toBe(a.id);

    expect(JSON.parse(await seatB.homebase_worker_list!.execute({})).workers).toEqual([]);
    expect(JSON.parse(await seatB.homebase_worker_status!.execute({ workerId: id })).error).toBe("worker not found");
    expect(JSON.parse(await seatB.homebase_worker_cancel!.execute({ workerId: id })).ok).toBe(false);
    expect(getBotWorker(id)!.status).toBe("running");
    expect(JSON.parse(await seatA.homebase_worker_status!.execute({ workerId: id })).worker.status).toBe("running");

    await startBotWorker({ botId: b.id, prompt: "b work", createdBy: "operator" });
    const op = buildHomebaseTools("", false, {}, "mcp");
    const all = JSON.parse(await op.homebase_bot_worker_list!.execute({}));
    expect(all.workers).toHaveLength(2);
    expect(all.caps).toEqual({ perBot: 2, total: 3 });
    const stopped = JSON.parse(await op.homebase_bot_worker_cancel!.execute({ workerId: id }));
    expect(stopped.worker.status).toBe("cancelled");
  });

  test("restart marks running workers interrupted", async () => {
    const a = await createBot({ name: "BootA" });
    await startBotWorker({ botId: a.id, prompt: "long", createdBy: "bot" });
    expect(recoverBotWorkersOnBoot()).toBe(1);
    expect(listBotWorkers(a.id)[0]!.status).toBe("error");
    expect(listBotWorkers(a.id)[0]!.error).toContain("restart");
  });

  test("limits follow the dials, capped by the env hard limits", async () => {
    const hard = { perBot: 3, total: 6 };
    expect(workerCapsForDials({ collabLevel: 1, reasoningDepth: 1 }, hard)).toEqual({ perBot: 1, total: 1 });
    expect(workerCapsForDials({ collabLevel: 3, reasoningDepth: 3 }, hard)).toEqual({ perBot: 2, total: 3 });
    expect(workerCapsForDials({ collabLevel: 5, reasoningDepth: 5 }, hard)).toEqual({ perBot: 3, total: 6 });
    // per bot never exceeds the team total
    expect(workerCapsForDials({ collabLevel: 1, reasoningDepth: 5 }, hard)).toEqual({ perBot: 1, total: 1 });
    // env hard limits win over high dials
    expect(workerCapsForDials({ collabLevel: 5, reasoningDepth: 5 }, { perBot: 1, total: 2 })).toEqual({ perBot: 1, total: 2 });

    _setBotWorkerCapsForTests(null);
    const saved = { p: process.env.HOMEBASE_BOT_WORKERS_PER_BOT, t: process.env.HOMEBASE_BOT_WORKERS_TOTAL };
    try {
      _setBotWorkerDialsForTests(() => ({ collabLevel: 2, reasoningDepth: 1 }));
      delete process.env.HOMEBASE_BOT_WORKERS_PER_BOT;
      delete process.env.HOMEBASE_BOT_WORKERS_TOTAL;
      expect(await botWorkerCaps()).toEqual({ perBot: 1, total: 2 });
      const a = await createBot({ name: "DialA" });
      await startBotWorker({ botId: a.id, prompt: "one", createdBy: "bot" });
      await expect(startBotWorker({ botId: a.id, prompt: "two", createdBy: "bot" })).rejects.toThrow(/already has 1/);
      _setBotWorkerDialsForTests(() => ({ collabLevel: 5, reasoningDepth: 5 }));
      process.env.HOMEBASE_BOT_WORKERS_PER_BOT = "2";
      process.env.HOMEBASE_BOT_WORKERS_TOTAL = "4";
      expect(await botWorkerCaps()).toEqual({ perBot: 2, total: 4 });
      await startBotWorker({ botId: a.id, prompt: "two", createdBy: "bot" });
    } finally {
      _setBotWorkerDialsForTests(null);
      if (saved.p === undefined) delete process.env.HOMEBASE_BOT_WORKERS_PER_BOT;
      else process.env.HOMEBASE_BOT_WORKERS_PER_BOT = saved.p;
      if (saved.t === undefined) delete process.env.HOMEBASE_BOT_WORKERS_TOTAL;
      else process.env.HOMEBASE_BOT_WORKERS_TOTAL = saved.t;
    }
  });
});
