/**
 * 1.27 — unattended approval cards stay pending 24 hours, survive a restart,
 * release the run (no worker slot held), and on approve run the exact action once.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.HOMEBASE_RUNTIME) {
  const runtime = mkdtempSync(join(tmpdir(), "hb-unatt-rt-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = mkdtempSync(join(tmpdir(), "hb-unatt-ws-"));
  process.env.HOMEBASE_PROJECTS = join(runtime, "projects.json");
  writeFileSync(process.env.HOMEBASE_PROJECTS, '{"projects":[]}\n');
}

const {
  _reloadUnattendedApprovalsForTests,
  listPending,
  requestApproval,
  resolveApproval,
  setPolicy,
} = await import("../../src/approvals");
const {
  _awaitLastUnattendedRunForTests,
  _clearUnattendedActionMemoryForTests,
  _resetUnattendedApprovalsForTests,
  _setUnattendedActionRunnerForTests,
  _setUnattendedHoldForTests,
  UNATTENDED_HOLD_MS,
  getUnattendedCard,
  unattendedHoldMs,
} = await import("../../src/unattended_approvals");
const { isUnattendedBotRun } = await import("../../src/cursor");
const { _resetBotsStoreForTests, createBot } = await import("../../src/bots");
import type { BotWorker, BotWorkerRuntime } from "../../src/bot_workers";
const {
  _resetBotWorkersForTests,
  _setBotWorkerCapsForTests,
  _setBotWorkerRuntimeForTests,
  getBotWorker,
  recoverBotWorkersOnBoot,
  startBotWorker,
} = await import("../../src/bot_workers");
const { getBot } = await import("../../src/bots");

function fakeRuntime() {
  const started: Array<{ w: BotWorker; prompt: string }> = [];
  let n = 0;
  const r: BotWorkerRuntime = {
    getBot: (id) => getBot(id),
    createChat: () => ({ id: `chat${++n}` }),
    startRun: async (w, prompt) => {
      started.push({ w, prompt });
    },
    cancelRun: async () => true,
    lastAssistantText: () => "",
    onSettled: () => () => undefined,
    wake: async () => undefined,
    scrub: (_b, t) => t,
  };
  return { r, started };
}

describe("unattended vs live", () => {
  test("routines, triggers, workers and MCP starts are unattended; operator chats are not", () => {
    expect(isUnattendedBotRun({ source: "mcp", sourceLabel: "MCP" })).toBe(true);
    expect(isUnattendedBotRun({ source: "mcp", sourceLabel: "routine" })).toBe(true);
    expect(isUnattendedBotRun({ source: "mcp", sourceLabel: "cron" })).toBe(true);
    expect(isUnattendedBotRun({ source: "mcp", sourceLabel: "Trigger · inbox" })).toBe(true);
    expect(isUnattendedBotRun({ source: "mcp", sourceLabel: "Background worker" })).toBe(true);
    expect(isUnattendedBotRun({ source: "system" })).toBe(true);
    expect(isUnattendedBotRun({ source: "web" })).toBe(false);
    expect(isUnattendedBotRun({ source: "web", sourceLabel: "Chat" })).toBe(false);
    expect(isUnattendedBotRun(null)).toBe(false);
  });
  test("the unattended hold is 24 hours", () => {
    expect(UNATTENDED_HOLD_MS).toBe(24 * 60 * 60 * 1000);
    expect(unattendedHoldMs()).toBe(UNATTENDED_HOLD_MS);
  });
});

describe("24h unattended card survives a restart and runs the action once", () => {
  const runs: string[] = [];
  beforeEach(() => {
    setPolicy("ask");
    _resetUnattendedApprovalsForTests();
    _reloadUnattendedApprovalsForTests();
    runs.length = 0;
    _setUnattendedActionRunnerForTests((card) => {
      runs.push(`${card.id}:${card.action.command || card.command}`);
    });
    _setUnattendedHoldForTests(60_000);
  });
  afterEach(() => {
    _setUnattendedActionRunnerForTests(null);
    _setUnattendedHoldForTests(null);
    _resetUnattendedApprovalsForTests();
  });

  test("the hook returns at once (no 24h pause); the card stays pending", async () => {
    const started = Date.now();
    const r = await requestApproval({
      unattended: true,
      kind: "shell",
      tool: "Shell",
      detail: "npm test",
      command: "npm test",
      projectId: "p1",
      chatId: "c1",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.permission).toBe("deny");
    expect(r.agent_message).toContain("24 hours");
    expect(r.agent_message).toContain("Do not retry");
    expect(r.agent_message).toContain("final");
    const card = listPending().find((p) => p.command === "npm test");
    expect(card).toBeDefined();
    expect(card!.unattended).toBe(true);
    expect(card!.expiresAt).toBeGreaterThan(Date.now() + 1_000);
  });

  test("queue, restart (rehydrate the store), approve: the action runs exactly once", async () => {
    await requestApproval({
      unattended: true,
      kind: "shell",
      tool: "Shell",
      detail: "deploy now",
      command: "deploy now",
      projectId: "p1",
      chatId: "c1",
    });
    const id = listPending().find((p) => p.command === "deploy now")!.id;
    // Simulate a process restart: forget in-memory waiters and the once-guard, reload the store.
    _clearUnattendedActionMemoryForTests();
    _reloadUnattendedApprovalsForTests();
    expect(listPending().some((p) => p.id === id)).toBe(true);
    expect(getUnattendedCard(id)?.status).toBe("pending");
    expect(resolveApproval(id, true)).toEqual({ ok: true });
    await _awaitLastUnattendedRunForTests();
    expect(runs).toEqual([`${id}:deploy now`]);
    expect(getUnattendedCard(id)?.status).toBe("ran");
    expect(listPending().some((p) => p.id === id)).toBe(false);
    // a second approve is a no-op
    expect(resolveApproval(id, true)).toEqual({ ok: false });
    expect(runs).toEqual([`${id}:deploy now`]);
  });

  test("after a restart, decline and expiry stay final and never run the action", async () => {
    await requestApproval({
      unattended: true,
      kind: "shell",
      tool: "Shell",
      detail: "wire money",
      command: "wire money",
    });
    const declinedId = listPending().find((p) => p.command === "wire money")!.id;
    _clearUnattendedActionMemoryForTests();
    _reloadUnattendedApprovalsForTests();
    expect(resolveApproval(declinedId, false)).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(getUnattendedCard(declinedId)?.status).toBe("declined");
    expect(runs).toEqual([]);
    expect(resolveApproval(declinedId, true)).toEqual({ ok: false });
    expect(runs).toEqual([]);

    _setUnattendedHoldForTests(40);
    await requestApproval({
      unattended: true,
      kind: "shell",
      tool: "Shell",
      detail: "shred it",
      command: "shred it",
    });
    const expId = listPending().find((p) => p.command === "shred it")!.id;
    _clearUnattendedActionMemoryForTests();
    _reloadUnattendedApprovalsForTests();
    await new Promise((r) => setTimeout(r, 80));
    expect(getUnattendedCard(expId)?.status).toBe("expired");
    expect(listPending().some((p) => p.id === expId)).toBe(false);
    expect(resolveApproval(expId, true)).toEqual({ ok: false });
    expect(runs).toEqual([]);
  });
});

describe("a parked worker does not hold a slot and can be resumed after a restart", () => {
  let f: ReturnType<typeof fakeRuntime>;
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotWorkersForTests();
    _resetUnattendedApprovalsForTests();
    setPolicy("ask");
    f = fakeRuntime();
    _setBotWorkerRuntimeForTests(f.r);
    _setBotWorkerCapsForTests({ perBot: 1, total: 2 });
    _setUnattendedHoldForTests(60_000);
    _setUnattendedActionRunnerForTests(null); // use the real worker resume path
  });
  afterEach(() => {
    _setBotWorkerRuntimeForTests(null);
    _setBotWorkerCapsForTests(null);
    _setUnattendedActionRunnerForTests(null);
    _setUnattendedHoldForTests(null);
  });

  test("parking frees the slot; recover-on-boot keeps waiting_approval; approve resumes once", async () => {
    const bot = await createBot({ name: "Parker" });
    const w = await startBotWorker({ botId: bot.id, prompt: "audit logs", createdBy: "bot" });
    expect(w.status).toBe("running");
    const r = await requestApproval({
      unattended: true,
      kind: "shell",
      tool: "Shell",
      detail: "ls /secrets",
      command: "ls /secrets",
      projectId: w.projectId,
      chatId: w.chatId,
      botId: bot.id,
      workerId: w.id,
    });
    expect(r.permission).toBe("deny");
    // releaseParkedRun is async
    for (let i = 0; i < 20 && getBotWorker(w.id)!.status === "running"; i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(getBotWorker(w.id)!.status).toBe("waiting_approval");
    // slot is free: this bot can start another worker (perBot 1)
    const other = await startBotWorker({ botId: bot.id, prompt: "other", createdBy: "bot" });
    expect(other.status).toBe("running");
    expect(other.id).not.toBe(w.id);
    const { cancelBotWorker } = await import("../../src/bot_workers");
    await cancelBotWorker(other.id);

    // a restart must not turn waiting_approval into "interrupted"
    recoverBotWorkersOnBoot();
    expect(getBotWorker(w.id)!.status).toBe("waiting_approval");
    _clearUnattendedActionMemoryForTests();
    _reloadUnattendedApprovalsForTests();
    const id = listPending().find((p) => p.command === "ls /secrets")!.id;
    expect(resolveApproval(id, true)).toEqual({ ok: true });
    await _awaitLastUnattendedRunForTests();
    expect(getBotWorker(w.id)!.status).toBe("running");
    const last = f.started[f.started.length - 1]!;
    expect(last.w.id).toBe(w.id);
    expect(last.prompt).toContain("ls /secrets");
    expect(last.prompt).toContain("exactly this one call");
    // H4: "ran" only after the call is made and the run settles; in flight it is "replaying"
    expect(getUnattendedCard(id)?.status).toBe("replaying");
    // approve again does not start a second resume
    const started = f.started.length;
    expect(resolveApproval(id, true)).toEqual({ ok: false });
    await new Promise((res) => setTimeout(res, 20));
    expect(f.started.length).toBe(started);
  });
});

describe("live chats still wait 560s in-process (nobody watching, fail-closed)", () => {
  test("a non-unattended fail-closed ask with no UI parks a 24h card (does not hang in-process)", async () => {
    setPolicy("ask");
    const r = await requestApproval({
      kind: "shell",
      tool: "Shell",
      detail: "from a live chat",
      command: "from a live chat",
      failClosedWithoutListener: true,
    });
    expect(r.permission).toBe("deny");
    expect(r.agent_message).toContain("24 hours");
    const { listPendingUnattendedCards, UNATTENDED_HOLD_MS, getUnattendedCard } = await import("../../src/unattended_approvals");
    const card = listPendingUnattendedCards().find((c) => c.detail === "from a live chat");
    expect(card).toBeDefined();
    expect(getUnattendedCard(card!.id)!.expiresAt - card!.createdAt * 1000).toBe(UNATTENDED_HOLD_MS);
  });
});
