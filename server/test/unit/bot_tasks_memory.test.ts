/**
 * 1.27 (d) — lasting per-bot task list and memory recall (search), plus the
 * workstream / entity memory kinds.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests, addBotMemory, buildBotPromptContext, createBot, normalizeMemoryKind } from "../../src/bots";
import { _resetBotTasksForTests, addBotTask, botTasksPromptBlock, deleteBotTasks, listBotTasks, updateBotTask } from "../../src/bot_tasks";
import { memoryTerms, searchBotMemory } from "../../src/bot_memory_search";
import { buildHomebaseTools } from "../../src/homebase_tools";

beforeEach(() => {
  _resetBotsStoreForTests();
  _resetBotTasksForTests();
});

describe("bot task list", () => {
  test("add, move, close with a result; closed tasks leave the open list", () => {
    const t = addBotTask("b1", { title: "  Ship the  invoice export ", note: "for Dan" });
    expect(t.title).toBe("Ship the invoice export");
    expect(listBotTasks("b1").map((x) => x.status)).toEqual(["open"]);
    updateBotTask("b1", t.id, { status: "in_progress", workerId: "w9" });
    expect(listBotTasks("b1")[0]).toMatchObject({ status: "in_progress", workerId: "w9" });
    const done = updateBotTask("b1", t.id, { status: "done", result: "Exported; opened the CSV to check" });
    expect(done.closedAt).toBeGreaterThan(0);
    expect(listBotTasks("b1")).toEqual([]);
    expect(listBotTasks("b1", { includeClosed: true })[0]!.result).toContain("opened the CSV");
  });

  test("validation and isolation between bots", () => {
    expect(() => addBotTask("b1", { title: "  " })).toThrow(/title/);
    const t = addBotTask("b1", { title: "x" });
    expect(() => updateBotTask("b1", t.id, { status: "finished" })).toThrow(/status/);
    expect(() => updateBotTask("b2", t.id, { status: "done" })).toThrow(/not found/);
    expect(listBotTasks("b2")).toEqual([]);
    deleteBotTasks("b1");
    expect(listBotTasks("b1", { includeClosed: true })).toEqual([]);
  });

  test("open tasks appear in the bot's context so it resumes them in any chat", async () => {
    const bot = await createBot({ name: "Taskbot" });
    addBotTask(bot.id, { title: "Reconcile November statements", workerId: "w1" });
    const p = buildBotPromptContext(bot.id);
    expect(p).toContain("=== TASKS ===");
    expect(p).toContain("[open] Reconcile November statements");
    expect(p).toContain("[worker w1]");
    expect(botTasksPromptBlock("nobody")).not.toContain("Your open tasks");
  });
});

describe("memory recall", () => {
  test("terms drop stop words; ranking by matches then recency; includes the whole work log", async () => {
    expect(memoryTerms("What is the Chase account ending?")).toEqual(["chase", "account", "ending"]);
    const bot = await createBot({ name: "Recall" });
    addBotMemory({ botId: bot.id, text: "Dan prefers short replies", kind: "preference" });
    addBotMemory({ botId: bot.id, text: "Chase checking account ending 5528 is household", kind: "entity" });
    addBotMemory({ botId: bot.id, text: "ClockTrakr release 2.1 waiting on Apple review", kind: "workstream" });
    for (let i = 0; i < 20; i++) addBotMemory({ botId: bot.id, text: `log line ${i}`, kind: "work_log" });
    addBotMemory({ text: "Operator time zone is America/New_York", shared: true });
    const hits = searchBotMemory(bot.id, "chase account");
    expect(hits[0]!.text).toContain("5528");
    expect(hits[0]!.kind).toBe("entity");
    expect(searchBotMemory(bot.id, "log line 0")[0]!.text).toBe("log line 0"); // older than the 12 in context
    expect(searchBotMemory(bot.id, "time zone")[0]!.shared).toBe(true);
    expect(searchBotMemory(bot.id, "", { kind: "workstream" }).map((h) => h.kind)).toEqual(["workstream"]);
    expect(searchBotMemory(bot.id, "zebra")).toEqual([]);
  });

  test("workstream and entity are real kinds; unknown kinds fall back to fact", () => {
    expect(normalizeMemoryKind("workstream")).toBe("workstream");
    expect(normalizeMemoryKind("ENTITY")).toBe("entity");
    expect(normalizeMemoryKind("nonsense")).toBe("fact");
  });
});

describe("seat tools", () => {
  test("a bot manages only its own tasks and searches only its own memory", async () => {
    const a = await createBot({ name: "Ada" });
    const b = await createBot({ name: "Bo" });
    addBotMemory({ botId: b.id, text: "Bo secret plan codename heron", kind: "fact" });
    const tools = buildHomebaseTools(a.projectId, false, { chatId: "c" }, "cursor");
    for (const n of ["homebase_bot_memory_search", "homebase_bot_task_add", "homebase_bot_task_update", "homebase_bot_task_list"]) {
      expect(tools[n]).toBeDefined();
    }
    const added = JSON.parse(String(await tools.homebase_bot_task_add!.execute({ title: "Draft the Q1 plan" })));
    expect(added.ok).toBe(true);
    expect(listBotTasks(a.id).map((t) => t.title)).toEqual(["Draft the Q1 plan"]);
    expect(listBotTasks(b.id)).toEqual([]);
    const upd = JSON.parse(String(await tools.homebase_bot_task_update!.execute({ taskId: added.task.id, status: "done", result: "Drafted and re-read" })));
    expect(upd.task.status).toBe("done");
    const rem = JSON.parse(String(await tools.homebase_bot_remember!.execute({ text: "Q1 plan lives in plans/q1.md", kind: "workstream" })));
    expect(rem.kind).toBe("workstream");
    const found = JSON.parse(String(await tools.homebase_bot_memory_search!.execute({ query: "q1 plan" })));
    expect(found.hits[0].text).toContain("plans/q1.md");
    const leak = JSON.parse(String(await tools.homebase_bot_memory_search!.execute({ query: "heron" })));
    expect(leak.hits).toEqual([]);
    // Operator MCP surface does not get the seat tools.
    expect(buildHomebaseTools("operator", false, { chatId: "c" }, "mcp").homebase_bot_task_add).toBeUndefined();
  });
});
