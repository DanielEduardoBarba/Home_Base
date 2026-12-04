/**
 * Settings → Clear Grok bot messages: wipe message history on bot/group chats
 * without deleting bots, groups, sections, memory, or chat tabs (ids stay valid).
 */
import { clearChatHistory, getWorkspace } from "./cursor";
import { listBotRoster } from "./bots";

export const CLEAR_BOT_MESSAGES_WORD = "CLEAR BOT MESSAGES";

export type BotChatClearTarget = {
  kind: "bot" | "group";
  id: string;
  name: string;
  projectId: string;
  chatId: string;
  messageCount: number;
};

export type BotChatClearPlan = {
  willClear: number;
  chatsWithMessages: number;
  messages: number;
  bots: number;
  groups: number;
  targets: BotChatClearTarget[];
};

export class BotChatClearError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "BotChatClearError";
    this.status = status;
  }
}

function collectTargets(): BotChatClearTarget[] {
  const roster = listBotRoster({ includeHidden: true });
  const out: BotChatClearTarget[] = [];
  const seen = new Set<string>();

  const push = (
    kind: "bot" | "group",
    id: string,
    name: string,
    projectId: string,
    chatId: string,
  ) => {
    const pid = String(projectId || "").trim();
    const cid = String(chatId || "").trim();
    if (!pid || !cid) return;
    const key = `${pid}:${cid}`;
    if (seen.has(key)) return;
    seen.add(key);
    let messageCount = 0;
    try {
      const tab = getWorkspace(pid).tabs.find((t) => t.id === cid);
      messageCount = tab?.messages?.length || 0;
    } catch {
      messageCount = 0;
    }
    out.push({ kind, id, name, projectId: pid, chatId: cid, messageCount });
  };

  for (const b of roster.bots) {
    push("bot", b.id, b.name, b.projectId, b.primaryChatId);
    // Any extra tabs in the bot workspace (not just primary).
    try {
      for (const tab of getWorkspace(b.projectId).tabs) {
        if (tab.id === b.primaryChatId) continue;
        push("bot", b.id, `${b.name} · ${tab.title || "Chat"}`, b.projectId, tab.id);
      }
    } catch {
      /* ignore */
    }
  }

  for (const g of roster.groups) {
    push("group", g.id, g.name, g.projectId, g.chatId);
  }

  return out;
}

export function previewClearBotMessages(): BotChatClearPlan {
  const targets = collectTargets();
  const withMsgs = targets.filter((t) => t.messageCount > 0);
  return {
    willClear: withMsgs.length,
    chatsWithMessages: withMsgs.length,
    messages: withMsgs.reduce((n, t) => n + t.messageCount, 0),
    bots: new Set(targets.filter((t) => t.kind === "bot").map((t) => t.id)).size,
    groups: targets.filter((t) => t.kind === "group").length,
    targets: withMsgs,
  };
}

export function clearBotMessages(input: {
  expectedCount: number;
  confirm?: string;
}): {
  ok: boolean;
  cleared: number;
  messagesCleared: number;
  skipped: number;
  permanent: boolean;
  botsKept: true;
  groupsKept: true;
} {
  const word = String(input.confirm || "").trim();
  if (word !== CLEAR_BOT_MESSAGES_WORD) {
    throw new BotChatClearError(`type ${CLEAR_BOT_MESSAGES_WORD} to confirm`);
  }
  const plan = previewClearBotMessages();
  if (input.expectedCount !== plan.willClear) {
    throw new BotChatClearError(
      `count changed (${input.expectedCount} → ${plan.willClear}) — refresh and try again`,
    );
  }

  let cleared = 0;
  let messagesCleared = 0;
  let skipped = 0;
  for (const t of plan.targets) {
    if (t.kind === "group") {
      // A room that is mid-conversation must stop before its history goes,
      // or its bots would keep posting into the emptied room.
      void import("./bot_team").then((m) => m.stopRoom(t.id)).catch(() => undefined);
    }
    const r = clearChatHistory(t.projectId, t.chatId);
    if (r.found) {
      cleared += 1;
      messagesCleared += r.messagesCleared;
    } else {
      skipped += 1;
    }
  }

  return {
    ok: true,
    cleared,
    messagesCleared,
    skipped,
    permanent: true,
    botsKept: true,
    groupsKept: true,
  };
}
