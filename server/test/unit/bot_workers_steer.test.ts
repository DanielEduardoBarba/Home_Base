/** 1.27 (e) — background workers can be steered while running and resumed after they stop. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests, createBot, getBot } from "../../src/bots";
import {

  _resetBotWorkerClaimsForTests,
  _resetBotWorkersForTests,
  _setBotWorkerCapsForTests,
  _setBotWorkerRuntimeForTests,
  type BotWorker,
  type BotWorkerRuntime,
  getBotWorker,
  MAX_RESUMES_PER_WORKER,
  resumeBotWorker,
  startBotWorker,
  steerBotWorker,
} from "../../src/bot_workers";
import { buildHomebaseTools, SEATMATE_DENIED_BOT_TOOLS } from "../../src/homebase_tools";

type Settled = { projectId: string; chatId: string; outcome: "done" | "error" | "cancelled"; error?: string };

function fakeRuntime() {
  let listener: ((i: Settled) => void) | null = null;
  const started: Array<{ w: BotWorker; prompt: string }> = [];
  const steered: Array<{ w: BotWorker; prompt: string }> = [];
  const wakes: string[] = [];
  let n = 0;
  const r: BotWorkerRuntime = {
    getBot: (id) => getBot(id),
    createChat: () => ({ id: `chat${++n}` }),
    startRun: async (w, prompt) => {
      started.push({ w, prompt });
    },
    // Like Home Base interject: the current turn is cancelled, the message runs next.
    steerRun: async (w, prompt) => {
      steered.push({ w, prompt });
      listener?.({ projectId: w.projectId, chatId: w.chatId, outcome: "cancelled" });
      await new Promise((res) => setTimeout(res, 10));
    },
    cancelRun: async () => true,
    lastAssistantText: () => "did the thing",
    onSettled: (cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    },
    wake: async (_b, prompt) => {
      wakes.push(prompt);
    },
    scrub: (_b, t) => t,
  };
  const settle = async (i: Settled) => {
    listener?.(i);
    await new Promise((res) => setTimeout(res, 20));
  };
  return { r, started, steered, wakes, settle };
}

describe("worker steer + resume", () => {
  let f: ReturnType<typeof fakeRuntime>;
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotWorkersForTests();
    _resetBotWorkerClaimsForTests();
    f = fakeRuntime();
    _setBotWorkerRuntimeForTests(f.r);
    _setBotWorkerCapsForTests({ perBot: 1, total: 2 });
  });
  afterEach(() => {
    _setBotWorkerRuntimeForTests(null);
    _setBotWorkerCapsForTests(null);
  });

  test("steer goes into the same chat and the interject cancel does not end the worker", async () => {
    const bot = await createBot({ name: "Steerer" });
    const w = await startBotWorker({ botId: bot.id, prompt: "audit the logs", createdBy: "bot" });
    const s = await steerBotWorker(w.id, "only look at yesterday", { scopeBotId: bot.id, from: "bot" });
    expect(f.steered[0]!.w.chatId).toBe(w.chatId);
    expect(f.steered[0]!.prompt).toContain("only look at yesterday");
    expect(s.status).toBe("running");
    expect(getBotWorker(w.id)!.steerPending).toBe(false);
    expect(f.wakes).toEqual([]);
    // the next settle is the real end
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    expect(getBotWorker(w.id)!.status).toBe("done");
    expect(f.wakes.length).toBe(1);
  });

  test("steer refuses stopped workers, empty messages and other bots' workers", async () => {
    const a = await createBot({ name: "Abot" });
    const b = await createBot({ name: "Bbot" });
    const w = await startBotWorker({ botId: a.id, prompt: "x", createdBy: "bot" });
    await expect(steerBotWorker(w.id, "  ", { scopeBotId: a.id, from: "bot" })).rejects.toThrow(/message required/);
    await expect(steerBotWorker(w.id, "go", { scopeBotId: b.id, from: "bot" })).rejects.toThrow(/not found/);
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    await expect(steerBotWorker(w.id, "go", { scopeBotId: a.id, from: "bot" })).rejects.toThrow(/resume/);
  });

  test("resume restarts a stopped worker in the same chat with its history and caps", async () => {
    const bot = await createBot({ name: "Resumer" });
    const w = await startBotWorker({ botId: bot.id, prompt: "build report", createdBy: "bot" });
    await expect(resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" })).rejects.toThrow(/still running/);
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "error", error: "network" });
    // cap: another running worker for this bot blocks the resume (perBot 1)
    const other = await startBotWorker({ botId: bot.id, prompt: "other", createdBy: "bot" });
    await expect(resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" })).rejects.toThrow(/already has 1/);
    await f.settle({ projectId: other.projectId, chatId: other.chatId, outcome: "done" });
    const r = await resumeBotWorker(w.id, "skip the charts", { scopeBotId: bot.id, from: "bot" });
    expect(r).toMatchObject({ status: "running", chatId: w.chatId, resumes: 1 });
    expect(r.error).toBeUndefined();
    const last = f.started[f.started.length - 1]!;
    expect(last.w.chatId).toBe(w.chatId);
    expect(last.prompt).toContain("pick up where it left off");
    expect(last.prompt).toContain("network");
    expect(last.prompt).toContain("skip the charts");
  });

  test("resume is limited and refused from inside a worker chat", async () => {
    const bot = await createBot({ name: "Limiter" });
    const w = await startBotWorker({ botId: bot.id, prompt: "x", createdBy: "bot" });
    await expect(resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot", fromChatId: w.chatId })).rejects.toThrow(/still running/);
    for (let i = 0; i < MAX_RESUMES_PER_WORKER; i++) {
      await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
      await resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" });
    }
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    await expect(resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" })).rejects.toThrow(/already resumed/);
  });

  test("concurrent resumes start the work ONCE and count it once (idempotency guard)", async () => {
    const bot = await createBot({ name: "Racer" });
    _setBotWorkerCapsForTests({ perBot: 5, total: 9 });
    const w = await startBotWorker({ botId: bot.id, prompt: "x", createdBy: "bot" });
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    const startsBefore = f.started.length;
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => resumeBotWorker(w.id, "go", { scopeBotId: bot.id, from: "bot" })),
    );
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(results.filter((r) => r.status === "rejected").length).toBe(3);
    expect(f.started.length - startsBefore).toBe(1); // the run started once
    expect(getBotWorker(w.id)!.resumes).toBe(1); // counted once, not lost
    // the guard is released: the worker can be resumed again after it stops
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    await resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" });
    expect(getBotWorker(w.id)!.resumes).toBe(2);
  });

  test("concurrent resumes cannot bypass the resume limit", async () => {
    const bot = await createBot({ name: "Capper" });
    _setBotWorkerCapsForTests({ perBot: 5, total: 9 });
    const w = await startBotWorker({ botId: bot.id, prompt: "x", createdBy: "bot" });
    for (let i = 0; i < MAX_RESUMES_PER_WORKER - 1; i++) {
      await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
      await resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" });
    }
    await f.settle({ projectId: w.projectId, chatId: w.chatId, outcome: "done" });
    // one resume left; two race for it
    const results = await Promise.allSettled(
      [1, 2].map(() => resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" })),
    );
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(getBotWorker(w.id)!.resumes).toBe(MAX_RESUMES_PER_WORKER);
  });

  test("concurrent steers: one at a time, every accepted steer is counted, and a stale read cannot reset the counter", async () => {
    const bot = await createBot({ name: "Steery" });
    const w = await startBotWorker({ botId: bot.id, prompt: "x", createdBy: "bot" });
    const results = await Promise.allSettled(
      ["a", "b", "c"].map((m) => steerBotWorker(w.id, m, { scopeBotId: bot.id, from: "bot" })),
    );
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(f.steered.length).toBe(1);
    expect(getBotWorker(w.id)!.steers).toBe(1);
    // released afterwards; sequential steers still work and keep counting
    await steerBotWorker(w.id, "d", { scopeBotId: bot.id, from: "bot" });
    expect(getBotWorker(w.id)!.steers).toBe(2);
    expect(f.steered.length).toBe(2);
  });

  test("steer and resume racing on one worker: only the one that fits the state wins", async () => {
    const bot = await createBot({ name: "Mixer" });
    _setBotWorkerCapsForTests({ perBot: 5, total: 9 });
    const w = await startBotWorker({ botId: bot.id, prompt: "x", createdBy: "bot" });
    // running: resume is refused outright, steer works
    const [s, r] = await Promise.allSettled([
      steerBotWorker(w.id, "go", { scopeBotId: bot.id, from: "bot" }),
      resumeBotWorker(w.id, "", { scopeBotId: bot.id, from: "bot" }),
    ]);
    expect(s.status).toBe("fulfilled");
    expect(r.status).toBe("rejected");
    expect(f.started.length).toBe(1); // only the original start
  });

  test("tools: seat steer/resume exist for bots; operator versions are operator-only", async () => {
    const bot = await createBot({ name: "Seatbot" });
    const seat = buildHomebaseTools(bot.projectId, false, { chatId: "c1" }, "cursor");
    expect(seat.homebase_worker_steer).toBeDefined();
    expect(seat.homebase_worker_resume).toBeDefined();
    expect(seat.homebase_bot_worker_steer).toBeUndefined();
    const op = buildHomebaseTools("operator", false, { chatId: "c" }, "mcp");
    expect(op.homebase_bot_worker_steer).toBeDefined();
    expect(op.homebase_bot_worker_resume).toBeDefined();
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_worker_steer");
    expect(SEATMATE_DENIED_BOT_TOOLS).toContain("homebase_bot_worker_resume");
  });
});
