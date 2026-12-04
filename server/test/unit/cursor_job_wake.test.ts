/**
 * 1.26.2 — first-party job-done wake must not depend on external webhook auth.
 */
import { describe, expect, test } from "bun:test";
import {
  _setJobWakeDepsForTests,
  deliverInternalJobWake,
  formatJobRoomPost,
  formatJobWakePrompt,
} from "../../src/cursor_job_wake";
import type { CursorJob } from "../../src/cursor_jobs";

function job(partial: Partial<CursorJob> = {}): CursorJob {
  return {
    id: "abc123",
    projectId: "hb-bot-demo",
    chatId: "chat-1",
    status: "done",
    prompt: "do the thing",
    model: "auto",
    mode: "agent",
    cwd: "/tmp",
    branch: "development_grok",
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
    summary: "Pushed tip deadbeef",
    commit: { short: "deadbeef", hash: "deadbeef000", subject: "x", dirty: false },
    ...partial,
  };
}

describe("cursor job wake formatting", () => {
  test("wake prompt mentions first-party and status", () => {
    const p = formatJobWakePrompt(job({ status: "needs_you", error: "approval needed" }));
    expect(p).toContain("needs_you");
    expect(p).toContain("first-party");
    expect(p).not.toContain("api2.cursor.sh");
  });

  test("room post is one line-ish", () => {
    const t = formatJobRoomPost(job());
    expect(t).toContain("abc123");
    expect(t).toContain("done");
    expect(t).toContain("deadbeef");
  });
});

describe("deliverInternalJobWake", () => {
  test("notifies + wakes bot even without callbackUrl", async () => {
    const calls = {
      notify: 0,
      chat: [] as string[],
      room: [] as string[],
    };
    _setJobWakeDepsForTests({
      pushNotification: () => {
        calls.notify += 1;
        return {};
      },
      findBotByProjectId: (pid) =>
        pid === "hb-bot-demo" ? { id: "bot-1", name: "Demo", projectId: pid } : null,
      getBot: (id) => (id === "bot-1" ? { id: "bot-1", name: "Demo", projectId: "hb-bot-demo" } : null),
      findBotGroupByChat: () => null,
      botChatSend: async ({ botId, prompt }) => {
        calls.chat.push(`${botId}:${prompt.slice(0, 40)}`);
        return { ok: true };
      },
      postRoomSystemNote: () => ({ ok: true }),
    });
    try {
      const j = job({ callbackUrl: "https://api2.cursor.sh/automations/webhook/x" });
      const r1 = await deliverInternalJobWake(j);
      expect(r1.notified).toBe(true);
      expect(r1.wokeBotId).toBe("bot-1");
      expect(calls.notify).toBe(1);
      expect(calls.chat.length).toBe(1);
      expect(j.internalWakeAt).toBeTruthy();

      // Idempotent — second call does not re-wake (webhook retries must not double-spend).
      const r2 = await deliverInternalJobWake(j);
      expect(r2.skipped).toBe("already_woke");
      expect(calls.chat.length).toBe(1);
      expect(calls.notify).toBe(1);
    } finally {
      _setJobWakeDepsForTests(null);
    }
  });

  test("wakeBotId preferred over project owner; room note when chat is a group", async () => {
    const woke: string[] = [];
    const rooms: string[] = [];
    _setJobWakeDepsForTests({
      pushNotification: () => ({}),
      findBotByProjectId: () => ({ id: "owner", name: "Owner", projectId: "homebase" }),
      getBot: (id) =>
        id === "requester"
          ? { id: "requester", name: "Req", projectId: "hb-bot-req" }
          : id === "owner"
            ? { id: "owner", name: "Owner", projectId: "homebase" }
            : null,
      findBotGroupByChat: (pid, cid) =>
        pid === "homebase" && cid === "room-1"
          ? { id: "g1", name: "Team", projectId: "homebase", chatId: "room-1" }
          : null,
      botChatSend: async ({ botId }) => {
        woke.push(botId);
        return {};
      },
      postRoomSystemNote: (gid) => {
        rooms.push(gid);
        return { ok: true };
      },
    });
    try {
      const r = await deliverInternalJobWake(
        job({
          projectId: "homebase",
          chatId: "room-1",
          wakeBotId: "requester",
          status: "needs_you",
        }),
      );
      expect(r.wokeBotId).toBe("requester");
      expect(r.postedRoomId).toBe("g1");
      expect(woke).toEqual(["requester"]);
      expect(rooms).toEqual(["g1"]);
    } finally {
      _setJobWakeDepsForTests(null);
    }
  });
});
