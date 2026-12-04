/**
 * 1.26.2 — First-party job-done wake for bots / team rooms.
 *
 * External Settings callbacks (e.g. Cursor automations webhooks) can 401 when
 * auth is missing/wrong. finishJob always calls deliverInternalJobWake so the
 * owning bot and/or team room still get a Home Base wake even when the
 * optional external callbackUrl fails. External delivery stays best-effort.
 */
import type { CursorJob } from "./cursor_jobs";
import { appendTrace } from "./trace";

export type JobWakeResult = {
  notified: boolean;
  wokeBotId?: string;
  postedRoomId?: string;
  skipped?: string;
};

type WakeDeps = {
  pushNotification: (
    title: string,
    body?: string,
    opts?: { level?: string; category?: string; meta?: Record<string, unknown> },
  ) => unknown;
  findBotByProjectId: (projectId: string) => { id: string; name: string; projectId: string } | null;
  getBot: (botId: string) => { id: string; name: string; projectId: string } | null;
  findBotGroupByChat: (
    projectId: string,
    chatId: string,
  ) => { id: string; name: string; projectId: string; chatId: string } | null;
  botChatSend: (input: {
    botId: string;
    prompt: string;
    sourceLabel?: string;
  }) => Promise<unknown>;
  postRoomSystemNote: (
    groupId: string,
    text: string,
    note?: "info" | "error",
  ) => { ok: boolean; error?: string };
};

let depsOverride: WakeDeps | null = null;

export function _setJobWakeDepsForTests(deps: WakeDeps | null): void {
  depsOverride = deps;
}

async function loadDeps(): Promise<WakeDeps> {
  if (depsOverride) return depsOverride;
  const { pushNotification } = await import("./notifications");
  const { findBotByProjectId, getBot, findBotGroupByChat, botChatSend } = await import("./bots");
  const { postRoomSystemNote } = await import("./bot_team");
  return {
    pushNotification,
    findBotByProjectId,
    getBot,
    findBotGroupByChat,
    botChatSend,
    postRoomSystemNote,
  };
}

export function formatJobWakePrompt(job: CursorJob): string {
  const status = String(job.status || "done");
  const summary = String(job.summary || "").trim().slice(0, 1500);
  const err = String(job.error || "").trim().slice(0, 500);
  const commit = job.commit?.short || job.commit?.hash?.slice(0, 8) || "";
  const lines = [
    `[Home Base] Cursor job ${job.id} finished: status=${status}.`,
    `Project: ${job.projectId} · branch: ${job.branch || "—"}`,
    commit ? `Commit: ${commit}` : "",
    summary ? `Summary:\n${summary}` : "No summary.",
    err ? `Error: ${err}` : "",
    "",
    "This wake is first-party from Home Base (not the external job webhook).",
    "Continue or tell the operator what they need to do next.",
  ];
  return lines.filter(Boolean).join("\n");
}

export function formatJobRoomPost(job: CursorJob): string {
  const status = String(job.status || "done");
  const summary = String(job.summary || "").trim().replace(/\s+/g, " ").slice(0, 280);
  const commit = job.commit?.short || "";
  return (
    `Cursor job ${job.id} finished · ${status}` +
    (commit ? ` · ${commit}` : "") +
    (summary ? ` — ${summary}` : "")
  );
}

/**
 * Wake owning bot / team room + inbox notify.
 * Idempotent per job (job.internalWakeAt). Never throws to finishJob.
 */
export async function deliverInternalJobWake(job: CursorJob): Promise<JobWakeResult> {
  if (job.internalWakeAt) {
    return { notified: false, skipped: "already_woke" };
  }
  // Stamp first so concurrent finish/recover paths don't double-wake.
  job.internalWakeAt = Date.now();

  const result: JobWakeResult = { notified: false };
  try {
    const deps = await loadDeps();
    const title =
      job.status === "done"
        ? "Cursor job done"
        : job.status === "needs_you"
          ? "Cursor job needs you"
          : job.status === "error"
            ? "Cursor job error"
            : `Cursor job ${job.status}`;
    const body = [
      job.projectId,
      job.summary ? String(job.summary).replace(/\s+/g, " ").slice(0, 160) : "",
      job.error ? String(job.error).slice(0, 120) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    deps.pushNotification(title, body, {
      level: job.status === "error" ? "error" : job.status === "needs_you" ? "warn" : "info",
      category: "cursor-job",
      meta: {
        jobId: job.id,
        projectId: job.projectId,
        chatId: job.chatId,
        status: job.status,
      },
    });
    result.notified = true;

    const group = job.chatId
      ? deps.findBotGroupByChat(job.projectId, job.chatId)
      : null;
    if (group) {
      try {
        const posted = deps.postRoomSystemNote(
          group.id,
          formatJobRoomPost(job),
          job.status === "error" ? "error" : "info",
        );
        if (posted.ok) result.postedRoomId = group.id;
      } catch (e) {
        appendTrace(
          "warn",
          `cursor job ${job.id} room wake failed: ${e instanceof Error ? e.message : String(e)}`,
          "cursor-job",
        );
      }
    }

    const wakeId = String(job.wakeBotId || "").trim();
    const owner = deps.findBotByProjectId(job.projectId);
    const target = (wakeId && deps.getBot(wakeId)) || owner || null;
    if (target) {
      try {
        await deps.botChatSend({
          botId: target.id,
          prompt: formatJobWakePrompt(job),
          sourceLabel: "Cursor job",
        });
        result.wokeBotId = target.id;
      } catch (e) {
        appendTrace(
          "warn",
          `cursor job ${job.id} bot wake failed: ${e instanceof Error ? e.message : String(e)}`,
          "cursor-job",
        );
      }
    }

    appendTrace(
      "info",
      `cursor job ${job.id} internal wake notified=${result.notified} bot=${result.wokeBotId || "—"} room=${result.postedRoomId || "—"}`,
      "cursor-job",
    );
  } catch (e) {
    appendTrace(
      "warn",
      `cursor job ${job.id} internal wake error: ${e instanceof Error ? e.message : String(e)}`,
      "cursor-job",
    );
  }
  return result;
}
