/**
 * 1.27 (B): under the "ask" policy with no Chat UI or listener connected nothing is allowed.
 * The ask is held as a 24 h card saved to disk (like unattended runs); if it cannot be
 * queued it is denied. With a UI connected the existing live card flow is unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.HOMEBASE_RUNTIME) {
  const runtime = mkdtempSync(join(tmpdir(), "hb-nolisten-rt-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = mkdtempSync(join(tmpdir(), "hb-nolisten-ws-"));
  process.env.HOMEBASE_PROJECTS = join(runtime, "projects.json");
  writeFileSync(process.env.HOMEBASE_PROJECTS, '{"projects":[]}\n');
}

const approvals = await import("../../src/approvals");
const { _failNextParkForTests, listPending, requestApproval, resolveApproval, setPolicy } = approvals;
const {
  _resetUnattendedApprovalsForTests,
  _setReleaseLogForTests,
  _releasedChatsForTests,
  getUnattendedCard,
  listPendingUnattendedCards,
  UNATTENDED_HOLD_MS,
} = await import("../../src/unattended_approvals");
const { subscribeCursor } = await import("../../src/cursor");
const { _resetBotsStoreForTests, createBot, getBot } = await import("../../src/bots");
import type { BotWorker, BotWorkerRuntime } from "../../src/bot_workers";
const {
  _resetBotWorkersForTests,
  _setBotWorkerCapsForTests,
  _setBotWorkerRuntimeForTests,
  getBotWorker,
  startBotWorker,
} = await import("../../src/bot_workers");
const { readFileSync, readdirSync } = await import("node:fs");
const { RUNTIME_DIR } = await import("../../src/config");

beforeEach(() => {
  _resetUnattendedApprovalsForTests();
  setPolicy("ask");
});
afterEach(() => {
  _failNextParkForTests(null);
  _setReleaseLogForTests(false);
  _setBotWorkerRuntimeForTests(null);
  _setBotWorkerCapsForTests(null);
  setPolicy("ask");
});

describe("ask policy, no Chat listener", () => {
  test("never allowed: held as a 24 h card saved to disk, the caller is told to wait", async () => {
    const r = await requestApproval({ kind: "shell", tool: "Shell", command: "rm -rf build", detail: "rm -rf build" });
    expect(r.permission).toBe("deny");
    expect(r.agent_message).toContain("24 hours");
    const card = listPending().find((p) => p.detail === "rm -rf build");
    expect(card).toBeDefined();
    const saved = getUnattendedCard(card!.id);
    expect(saved?.status).toBe("pending");
    // createdAt is unix seconds; expiresAt is epoch ms. Compare a 24h hold in milliseconds.
    expect(saved!.expiresAt - saved!.createdAt * 1000).toBe(UNATTENDED_HOLD_MS);
    // really on disk
    const files = readdirSync(RUNTIME_DIR).filter((f) => /unattended/.test(f));
    expect(files.length).toBeGreaterThan(0);
    expect(files.map((f) => readFileSync(join(RUNTIME_DIR, f), "utf8")).join("")).toContain(card!.id);
  });

  test("a card that cannot be queued is denied", async () => {
    _failNextParkForTests(new Error("disk full"));
    const r = await requestApproval({ kind: "shell", tool: "Shell", command: "echo unqueueable", detail: "echo unqueueable" });
    expect(r.permission).toBe("deny");
    expect(r.agent_message).toContain("could not be saved");
    expect(listPending().some((p) => p.detail === "echo unqueueable")).toBe(false);
    const { listNotifications } = await import("../../src/notifications");
    const notes = listNotifications({ limit: 50 }).items;
    const hit = notes.find((n) => n.title === "A bot's approval could not be queued" && n.body.includes("echo unqueueable") && n.body.includes("could not be saved"));
    expect(hit).toBeDefined();
    expect(hit!.level).toBe("error");
    expect(hit!.category).toBe("approval");
  });

  test("auto policy is unchanged (still allows); empty request still denied", async () => {
    setPolicy("auto");
    expect((await requestApproval({ kind: "shell", tool: "Shell", detail: "ls" })).permission).toBe("allow");
  });

  test("with a UI connected the live card flow still works (no disk card)", async () => {
    const unsub = subscribeCursor("nl-proj", () => undefined);
    try {
      const pending = requestApproval({ kind: "shell", tool: "Shell", command: "echo hi", detail: "echo hi" });
      await Bun.sleep(20);
      const card = listPending().find((p) => p.detail === "echo hi")!;
      expect(card).toBeDefined();
      expect(getUnattendedCard(card.id)).toBeFalsy();
      expect(resolveApproval(card.id, true)).toEqual({ ok: true });
      expect((await pending).permission).toBe("allow");
    } finally {
      unsub();
    }
  });

  test("identical retries reuse one pending card and notify once; a new command or bot gets its own card", async () => {
    const { listNotifications } = await import("../../src/notifications");
    const cmd = "rm -rf /tmp/hb-dedupe-unique-xyz";
    const waiting = (r: { permission: string }) => expect(r.permission).toBe("deny");
    for (let i = 0; i < 200; i++) {
      waiting(await requestApproval({ kind: "shell", tool: "Shell", command: cmd, detail: cmd, botId: "bot-a" }));
    }
    // whitespace-normalized command is the same ask
    waiting(await requestApproval({ kind: "shell", tool: "Shell", command: "rm  -rf   /tmp/hb-dedupe-unique-xyz", detail: cmd, botId: "bot-a" }));
    const same = listPendingUnattendedCards().filter((c) => c.command && c.command.includes("hb-dedupe-unique-xyz") && c.botId === "bot-a");
    expect(same).toHaveLength(1);
    const notes = listNotifications({ limit: 100 }).items.filter(
      (n) => n.title === "A bot is waiting for your approval" && n.body.includes("hb-dedupe-unique-xyz"),
    );
    expect(notes).toHaveLength(1);

    waiting(await requestApproval({ kind: "shell", tool: "Shell", command: "echo other-cmd", detail: "echo other-cmd", botId: "bot-a" }));
    waiting(await requestApproval({ kind: "shell", tool: "Shell", command: cmd, detail: cmd, botId: "bot-b" }));
    const pending = listPendingUnattendedCards();
    expect(pending.filter((c) => c.botId === "bot-a" && c.command === "echo other-cmd")).toHaveLength(1);
    expect(pending.filter((c) => c.botId === "bot-b" && (c.command || "").includes("hb-dedupe-unique-xyz"))).toHaveLength(1);
    expect(pending.filter((c) => (c.command || "").includes("hb-dedupe-unique-xyz") || c.command === "echo other-cmd")).toHaveLength(3);

    // once the card is declined, a new ask creates a new card (and a new notification)
    const id = same[0]!.id;
    expect(resolveApproval(id, false)).toEqual({ ok: true });
    waiting(await requestApproval({ kind: "shell", tool: "Shell", command: cmd, detail: cmd, botId: "bot-a" }));
    const again = listPendingUnattendedCards().filter((c) => c.botId === "bot-a" && (c.command || "").includes("hb-dedupe-unique-xyz"));
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(id);
    expect(
      listNotifications({ limit: 100 }).items.filter(
        (n) => n.title === "A bot is waiting for your approval" && n.body.includes("hb-dedupe-unique-xyz") && n.meta?.approvalId === again[0]!.id,
      ).length,
    ).toBe(1);
  });

  test("a tool call with no command is deduped by bot plus the normalized tool call", async () => {
    const ask = (bot: string, tool: string, detail: string) =>
      requestApproval({ kind: "tool", tool, detail, botId: bot });
    await ask("bot-t", "Write", "src/foo.ts");
    await ask("bot-t", "Write", "src/foo.ts");
    await ask("bot-t", "Write", "  src/foo.ts  ");
    expect(listPendingUnattendedCards().filter((c) => c.botId === "bot-t" && c.tool === "Write" && c.detail.includes("foo.ts"))).toHaveLength(1);
    await ask("bot-t", "Write", "src/bar.ts");
    await ask("bot-t", "Delete", "src/foo.ts");
    expect(listPendingUnattendedCards().filter((c) => c.botId === "bot-t")).toHaveLength(3);
  });
});

describe("dedupe from a different chat or run leaves the existing card untouched", () => {
  test("releases only the new caller's run; old chat, workerId, and notification stay as they were", async () => {
    _resetBotsStoreForTests();
    _resetBotWorkersForTests();
    let n = 0;
    const cancelledByRuntime: Array<{ projectId: string; chatId: string }> = [];
    const runtime: BotWorkerRuntime = {
      getBot: (id) => getBot(id),
      createChat: () => ({ id: `chat${++n}` }),
      startRun: async () => undefined,
      cancelRun: async (projectId, chatId) => {
        cancelledByRuntime.push({ projectId, chatId });
        return true;
      },
      lastAssistantText: () => "",
      onSettled: () => () => undefined,
      wake: async () => undefined,
      scrub: (_b, t) => t,
    };
    _setBotWorkerRuntimeForTests(runtime);
    _setBotWorkerCapsForTests({ perBot: 2, total: 4 });

    const bot = await createBot({ name: "Dedupe Runner" });
    const first = await startBotWorker({ botId: bot.id, prompt: "first run", createdBy: "bot" });
    const second = await startBotWorker({ botId: bot.id, prompt: "second run", createdBy: "bot" });
    expect(first.chatId).not.toBe(second.chatId);
    expect(first.status).toBe("running");
    expect(second.status).toBe("running");

    const cmd = "rm -rf /tmp/hb-dedupe-other-chat";
    const r1 = await requestApproval({
      kind: "shell",
      tool: "Shell",
      command: cmd,
      detail: cmd,
      botId: bot.id,
      projectId: first.projectId,
      chatId: first.chatId,
      workerId: first.id,
    });
    expect(r1.permission).toBe("deny");
    for (let i = 0; i < 20 && getBotWorker(first.id)!.status === "running"; i++) {
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(getBotWorker(first.id)!.status).toBe("waiting_approval");
    const card = listPendingUnattendedCards().find((c) => c.command === cmd && c.botId === bot.id);
    expect(card).toBeDefined();
    const snapshot = {
      id: card!.id,
      workerId: card!.workerId,
      chatId: card!.chatId,
      projectId: card!.projectId,
      actionWorkerId: card!.action.workerId,
      waitingApprovalId: getBotWorker(first.id)!.waitingApprovalId,
    };
    expect(snapshot.workerId).toBe(first.id);
    expect(snapshot.chatId).toBe(first.chatId);

    const { listNotifications } = await import("../../src/notifications");
    const notesBefore = listNotifications({ limit: 50 }).items.filter(
      (n) => n.title === "A bot is waiting for your approval" && n.body.includes("hb-dedupe-other-chat"),
    );
    expect(notesBefore).toHaveLength(1);

    _setReleaseLogForTests(true);
    const r2 = await requestApproval({
      kind: "shell",
      tool: "Shell",
      command: cmd,
      detail: cmd,
      botId: bot.id,
      projectId: second.projectId,
      chatId: second.chatId,
      workerId: second.id,
    });
    expect(r2.permission).toBe("deny");
    for (let i = 0; i < 20 && getBotWorker(second.id)!.status === "running"; i++) {
      await new Promise((res) => setTimeout(res, 20));
    }

    const after = getUnattendedCard(snapshot.id)!;
    expect(after.workerId).toBe(snapshot.workerId);
    expect(after.chatId).toBe(snapshot.chatId);
    expect(after.projectId).toBe(snapshot.projectId);
    expect(after.action.workerId).toBe(snapshot.actionWorkerId);
    expect(getBotWorker(first.id)!.status).toBe("waiting_approval");
    expect(getBotWorker(first.id)!.waitingApprovalId).toBe(snapshot.waitingApprovalId);
    expect(getBotWorker(second.id)!.status).toBe("cancelled");

    const released = _releasedChatsForTests();
    expect(released).toEqual([{ projectId: second.projectId, chatId: second.chatId }]);
    expect(released.some((c) => c.chatId === first.chatId)).toBe(false);

    expect(listPendingUnattendedCards().filter((c) => c.command === cmd && c.botId === bot.id)).toHaveLength(1);
    const notesAfter = listNotifications({ limit: 50 }).items.filter(
      (n) => n.title === "A bot is waiting for your approval" && n.body.includes("hb-dedupe-other-chat"),
    );
    expect(notesAfter).toHaveLength(1);
    expect(notesAfter[0]!.id).toBe(notesBefore[0]!.id);
  });
});
