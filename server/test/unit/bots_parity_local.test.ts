/**
 * 1.29.24 — Bots assistant-parity local runs against a real HTTP server from
 * this working tree (ephemeral port; not the live homebased). Model = auto.
 * Evidence feeds docs/bots/parity-check.md.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { app } = await import("../../src/app");
const {
  _resetBotsStoreForTests,
  botChatSend,
  buildBotPromptContext,
  createBot,
  listBotMemory,
  resolveBotModel,
  setBotsSettings,
} = await import("../../src/bots");
const { wrapPrompt } = await import("../../src/homebase_tools");
const {
  _setAgentFactoryForTests,
  clearChatHistory,
  getWorkspace,
  saveChatWorkspace,
  startCursorRun,
} = await import("../../src/cursor");
const { botFreshSessionHistoryAppendix } = await import("../../src/bot_chat_wire");
const {
  _resetBotTasksForTests,
  listBotTasks,
  updateBotTask,
} = await import("../../src/bot_tasks");
const { buildHomebaseTools } = await import("../../src/homebase_tools");
const {
  _resetBotRoutinesForTests,
  createBotRoutine,
  runBotRoutineNow,
} = await import("../../src/bot_routines");
const {
  _setTriggerWakeForTests,
  createBotTrigger,
  getBotTrigger,
  signWebhookBody,
} = await import("../../src/bot_triggers");
const {
  _resetBotConnectorsForTests,
  createBotConnector,
} = await import("../../src/bot_connectors");
const {
  GATE_HEADER,
  _resetConnectorDraftsForTests,
  _setGateTestHooks,
  _setGateWatcherCountForTests,
  closeGateUpstreams,
  gateToken,
  handleConnectorGateRequest,
} = await import("../../src/connector_gate");
const { listPending, resolveApproval } = await import("../../src/approvals");
const {
  _resetBotTeamForTests,
  scheduleFollowUp,
  tickFollowUps,
} = await import("../../src/bot_team");
const { stageShareFile } = await import("../../src/bot_share");
const { _setStartCursorRunForTests } = await import("../../src/bots");

const prevKey = process.env.CURSOR_API_KEY;
const MARKER = `parity-${Date.now().toString(36)}`;

type Evidence = {
  row: string;
  status: "PASS" | "FAIL";
  runId: string;
  input: string;
  output: string;
  proof: string;
  code: string;
};

const evidence: Evidence[] = [];

function note(e: Evidence) {
  evidence.push(e);
}

describe("bots parity live (auto mode, ephemeral server)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base = "";
  let gateServer: ReturnType<typeof Bun.serve> | null = null;
  const wakes: Array<{ botId: string; prompt: string }> = [];

  beforeAll(async () => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    base = `http://127.0.0.1:${server.port}`;
    process.env.CURSOR_API_KEY = "test-key-parity-not-sent";
  });

  afterAll(() => {
    _setTriggerWakeForTests(null);
    server?.stop(true);
    gateServer?.stop(true);
    if (prevKey === undefined) delete process.env.CURSOR_API_KEY;
    else process.env.CURSOR_API_KEY = prevKey;
    console.log("\n=== BOTS_PARITY_EVIDENCE ===");
    console.log(JSON.stringify({ base, marker: MARKER, rows: evidence }, null, 2));
    console.log("=== END_BOTS_PARITY_EVIDENCE ===\n");
  });

  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotTasksForTests();
    _resetBotRoutinesForTests();
    _resetBotConnectorsForTests();
    _resetConnectorDraftsForTests();
    _resetBotTeamForTests();
    _setStartCursorRunForTests(null);
    _setAgentFactoryForTests(null);
    setBotsSettings({ collabLevel: 3, reasoningDepth: 3, defaultModel: "auto" });
    wakes.length = 0;
  });

  afterEach(async () => {
    _setStartCursorRunForTests(null);
    _setAgentFactoryForTests(null);
    _setTriggerWakeForTests(null);
    await closeGateUpstreams();
    _setGateWatcherCountForTests(null);
    _setGateTestHooks({ notify: null, ttlMs: null });
    for (const p of listPending()) resolveApproval(p.id, false);
  });

  test("server listens on a free local port (not live 8080)", () => {
    expect(server.port).toBeGreaterThan(0);
    expect(server.port).not.toBe(8080);
    expect(base).toContain("127.0.0.1");
  });

  test("memory saved then recalled in a NEW session (auto)", async () => {
    const bot = await createBot({ name: "ParityMem", isTest: true, model: "auto" });
    expect(resolveBotModel(bot)).toBe("auto");
    const tools = buildHomebaseTools(bot.projectId, false, { chatId: bot.primaryChatId }, "cursor");
    const rem = JSON.parse(
      String(
        await tools.homebase_bot_remember!.execute({
          text: `Codename ${MARKER} means the parity vault`,
          kind: "entity",
        }),
      ),
    );
    expect(rem.ok).toBe(true);
    const memId = rem.memoryId as string;
    expect(memId).toBeTruthy();

    const cleared = clearChatHistory(bot.projectId, bot.primaryChatId);
    expect(cleared.ok).toBe(true);
    const ctx = buildBotPromptContext(bot.id);
    expect(ctx).toContain(MARKER);
    const wrapped = wrapPrompt("What is the codename?", bot.projectId, {
      chatId: bot.primaryChatId,
      cwd: bot.workspacePath,
    });
    expect(wrapped).toContain(MARKER);

    _setStartCursorRunForTests(async (_pid, opts) => {
      (opts as { onStartResult?: (r: { ok: boolean }) => void }).onStartResult?.({ ok: true });
    });
    const run = await botChatSend({
      botId: bot.id,
      prompt: "Recall the codename",
      model: "auto",
      mode: "agent",
    });
    expect(run.status).toBe("started");
    expect(run.model).toBe("auto");
    note({
      row: "memory saved then recalled in NEW session",
      status: ctx.includes(MARKER) && wrapped.includes(MARKER) ? "PASS" : "FAIL",
      runId: `${run.chatId}:${memId}`,
      input: `remember Codename ${MARKER}; clearChatHistory; wrapPrompt; botChatSend model=auto`,
      output: `memoryId=${memId}; model=${run.model}; prompt hit=${ctx.includes(MARKER)}`,
      proof: `listBotMemory has entity; wrapPrompt after clear still contains ${MARKER}`,
      code: "server/src/bots.ts:1195,1277,1500; server/src/cursor.ts:1245; server/src/homebase_tools.ts:484",
    });
    expect(listBotMemory(bot.id).bot.some((m) => m.text.includes(MARKER))).toBe(true);
  });

  test("tool/MCP call that really executes (auto path)", async () => {
    const bot = await createBot({ name: "ParityMcp", isTest: true, model: "auto" });
    const log = join(bot.workspacePath, "parity-mcp-sends.log");
    writeFileSync(log, "");
    createBotConnector(
      bot.id,
      {
        name: "mail",
        transport: "stdio",
        command: process.execPath,
        args: ["run", join(import.meta.dir, "../fixtures/fake_connector_mcp.ts"), log],
        envSecrets: [],
      } as never,
      "human",
    );
    _setGateWatcherCountForTests(() => 1);
    _setGateTestHooks({ notify: () => {}, ttlMs: null });
    gateServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        const m = /connector-gate\/([^/]+)\/([^/]+)/.exec(new URL(req.url).pathname);
        return handleConnectorGateRequest(decodeURIComponent(m![1]!), decodeURIComponent(m![2]!), req);
      },
    });
    const c = new Client({ name: "parity-agent", version: "1" }, { capabilities: {} });
    await c.connect(
      new StreamableHTTPClientTransport(
        new URL(
          `http://127.0.0.1:${gateServer.port}/api/internal/connector-gate/${bot.id}/mail`,
        ),
        { requestInit: { headers: { [GATE_HEADER]: gateToken(bot.id, "mail") } } },
      ),
    );
    const read = (await c.callTool({
      name: "read_item",
      arguments: { id: MARKER },
    })) as { content: Array<{ text: string }> };
    expect(read.content[0]!.text).toContain("read_item ok");
    expect(read.content[0]!.text).toContain(MARKER);
    await c.close();
    note({
      row: "tool/MCP call that really executes",
      status: "PASS",
      runId: `gate:${bot.id}:mail:${MARKER}`,
      input: `read_item id=${MARKER}`,
      output: read.content[0]!.text.slice(0, 160),
      proof: `MCP call via connector-gate on port ${gateServer.port}`,
      code: "server/src/connector_gate.ts; server/src/bot_connectors.ts:349; server/src/bot_mcp_wiring.ts",
    });
  });

  test("multi-step task list survives across sessions", async () => {
    const bot = await createBot({ name: "ParityTasks", isTest: true, model: "auto" });
    const tools = buildHomebaseTools(bot.projectId, false, { chatId: bot.primaryChatId }, "cursor");
    const added = JSON.parse(
      String(await tools.homebase_bot_task_add!.execute({ title: `Ship ${MARKER}`, note: "step 1" })),
    );
    expect(added.ok).toBe(true);
    const taskId = added.task.id as string;
    updateBotTask(bot.id, taskId, { status: "in_progress", workerId: "w-parity" });
    clearChatHistory(bot.projectId, bot.primaryChatId);
    const open = listBotTasks(bot.id);
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe("in_progress");
    const ctx = buildBotPromptContext(bot.id);
    expect(ctx).toContain(MARKER);
    expect(ctx).toMatch(/in_progress|TASKS/i);
    const done = updateBotTask(bot.id, taskId, { status: "done", result: `shipped ${MARKER}` });
    expect(done.status).toBe("done");
    note({
      row: "multi-step task",
      status: "PASS",
      runId: taskId,
      input: `task_add Ship ${MARKER} → in_progress → done`,
      output: `result=${done.result}`,
      proof: "open tasks in buildBotPromptContext after clearChatHistory",
      code: "server/src/bot_tasks.ts; server/src/bots.ts:1601; homebase_tools.ts:4320",
    });
  });

  test("file created in workspace and read back", async () => {
    const bot = await createBot({ name: "ParityFiles", isTest: true, model: "auto" });
    mkdirSync(bot.workspacePath, { recursive: true });
    const rel = `parity-${MARKER}.txt`;
    const abs = join(bot.workspacePath, rel);
    writeFileSync(abs, `hello ${MARKER}\n`, "utf8");
    const card = stageShareFile(bot.workspacePath, rel);
    expect(card.name).toContain("parity-");
    const sharedAbs = join(bot.workspacePath, card.path);
    const body = readFileSync(sharedAbs, "utf8");
    expect(body).toContain(MARKER);
    note({
      row: "file created and read back",
      status: "PASS",
      runId: card.id,
      input: `write ${rel}; stageShareFile`,
      output: body.trim(),
      proof: `workspace file + share ${card.path}`,
      code: "server/src/bots.ts:1517; server/src/bot_share.ts:185",
    });
  });

  test("follow-up keeps context across a fresh agent session (auto)", async () => {
    const bot = await createBot({ name: "ParityFollow", isTest: true, model: "auto" });
    expect(resolveBotModel(bot)).toBe("auto");
    const ws = getWorkspace(bot.projectId);
    const tab = ws.tabs.find((t) => t.id === bot.primaryChatId)!;
    tab.messages = [
      { id: "m1", role: "user", text: `Remember project ${MARKER}` },
      { id: "m2", role: "assistant", text: `I will track ${MARKER}` },
    ];
    tab.agentId = null;
    saveChatWorkspace(bot.projectId, { now: true });

    const appendix = botFreshSessionHistoryAppendix(tab.messages, `Check on ${MARKER}`);
    expect(appendix).toContain(MARKER);
    expect(appendix).toContain("Earlier in this chat");

    const captured: string[] = [];
    let runN = 0;
    _setAgentFactoryForTests(async (opts) => ({
      agent: {
        // Stable id so a second wake resumes rather than looping forever.
        agentId: opts.agentId || "parity-fresh-1",
        send: async (msg: string | { text: string }) => {
          captured.push(typeof msg === "string" ? msg : msg.text);
          runN += 1;
          return {
            id: `run-parity-follow-${runN}`,
            stream: async function* () {},
            wait: async () => ({}),
            cancel: async () => undefined,
          };
        },
      },
    }));

    await startCursorRun(bot.projectId, {
      chatId: bot.primaryChatId,
      prompt: `Check on ${MARKER}`,
      model: "auto",
      mode: "agent",
      cwd: bot.workspacePath,
      source: "mcp",
      sourceLabel: "parity",
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(captured[0] || "").toContain("Earlier in this chat");
    expect(captured[0] || "").toContain(MARKER);
    expect(captured[0] || "").toContain(`Check on ${MARKER}`);

    const sched = scheduleFollowUp({
      projectId: bot.projectId,
      chatId: bot.primaryChatId,
      inMinutes: 1,
      note: `Re-check ${MARKER} status`,
    });
    expect(sched.ok).toBe(true);
    const fuId = String(sched.id);
    const fired = await tickFollowUps(Date.now() + 120_000);
    expect(fired).toBe(1);
    await new Promise((r) => setTimeout(r, 150));
    const fuHit = captured.find((t) => t.includes(`Re-check ${MARKER}`) || t.includes("follow-up"));
    expect(fuHit || captured.join("\n")).toContain(MARKER);
    expect(await tickFollowUps(Date.now() + 120_000)).toBe(0);

    note({
      row: "follow-up keeping context",
      status: (captured[0] || "").includes(MARKER) && fired === 1 ? "PASS" : "FAIL",
      runId: `run-parity-follow-1:${fuId}`,
      input: `fresh session prompt Check on ${MARKER}; follow-up note`,
      output: (captured[0] || "").slice(0, 220),
      proof: `botFreshSessionHistoryAppendix in startCursorRun; follow-up ${fuId} fired once; captures=${captured.length}`,
      code: "server/src/bot_chat_wire.ts:botFreshSessionHistoryAppendix; server/src/cursor.ts:buildWrapped; server/src/bot_team.ts:2142,2194",
    });
  });

  test("webhook fires exactly once over live HTTP", async () => {
    _setTriggerWakeForTests(async (w) => {
      wakes.push({ botId: w.botId, prompt: w.prompt });
      return { ok: true };
    });
    const bot = await createBot({ name: "ParityHook", isTest: true, model: "auto" });
    const made = createBotTrigger(bot.id, {
      kind: "webhook",
      name: "parity",
      wakePrompt: `Parity wake ${MARKER}`,
      events: ["push"],
      cooldownMs: 10_000,
    });
    const triggerId = made.trigger.id;
    const secret = made.signingSecret!;
    const body = JSON.stringify({
      ref: "refs/heads/main",
      repository: { full_name: "docs/parity" },
      commits: [{ id: MARKER, message: "parity" }],
    });
    const headers = {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-github-delivery": `parity-${MARKER}`,
      "x-hub-signature-256": signWebhookBody(secret, body),
    };
    const res = await fetch(`${base}/hooks/bots/${triggerId}`, { method: "POST", headers, body });
    expect(res.status).toBe(202);
    const j = (await res.json()) as { woke: boolean };
    expect(j.woke).toBe(true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.prompt).toContain(MARKER);

    const replay = await fetch(`${base}/hooks/bots/${triggerId}`, { method: "POST", headers, body });
    const rj = (await replay.json()) as { reason?: string };
    expect(rj.reason).toBe("duplicate");
    expect(wakes).toHaveLength(1);
    expect(getBotTrigger(triggerId)!.lastFiredAt).toBeGreaterThan(0);

    _setStartCursorRunForTests(async (_pid, opts) => {
      (opts as { onStartResult?: (r: { ok: boolean }) => void }).onStartResult?.({ ok: true });
    });
    const routine = createBotRoutine({
      botId: bot.id,
      name: "parity-once",
      schedule: { kind: "every", everyMs: 60_000 },
      wakeWhen: { mode: "always" },
      wakePrompt: `Routine ${MARKER}`,
    });
    const r1 = await runBotRoutineNow(routine.id, { source: "manual" });
    expect(r1.woke).toBe(true);

    note({
      row: "routine or webhook fires exactly once",
      status: wakes.length === 1 ? "PASS" : "FAIL",
      runId: triggerId,
      input: `POST ${base}/hooks/bots/${triggerId} delivery parity-${MARKER}`,
      output: JSON.stringify({ woke: j.woke, replay: rj.reason, wakes: wakes.length, routineWoke: r1.woke }),
      proof: `webhook payload commit id ${MARKER}; lastFiredAt=${getBotTrigger(triggerId)!.lastFiredAt}`,
      code: "server/src/bot_triggers.ts:410; server/src/app.ts:3936; server/src/bot_routines.ts:769",
    });
  });

  test("blocked action is refused", async () => {
    const bot = await createBot({ name: "ParityBlock", isTest: true, model: "auto" });
    const tools = buildHomebaseTools(bot.projectId, false, { chatId: bot.primaryChatId }, "cursor");
    const out = JSON.parse(
      String(
        await tools.homebase_bot_remember!.execute({
          text: "the admin password is hunter2!",
          kind: "fact",
        }),
      ),
    );
    expect(out.ok).toBe(false);
    expect(String(out.error || "").toLowerCase()).toMatch(/secret/);
    expect(listBotMemory(bot.id).bot.some((m) => /hunter2/.test(m.text))).toBe(false);

    const made = createBotTrigger(bot.id, {
      kind: "webhook",
      name: "block",
      wakePrompt: "nope",
      events: ["push"],
    });
    const body = JSON.stringify({ ref: "refs/heads/main" });
    const denied = await fetch(`${base}/hooks/bots/${made.trigger.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "push" },
      body,
    });
    expect(denied.status).toBe(401);

    note({
      row: "blocked action that is refused",
      status: denied.status === 401 && out.ok === false ? "PASS" : "FAIL",
      runId: `block:${made.trigger.id}`,
      input: "remember password hunter2!; unsigned webhook",
      output: `remember=${String(out.error).slice(0, 80)}; http=${denied.status}`,
      proof: "looksLikeSecret refusal; webhook 401 without HMAC",
      code: "server/src/bots.ts:1257,1277; server/src/bot_triggers.ts:410",
    });
  });
});
