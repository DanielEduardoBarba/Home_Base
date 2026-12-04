/**
 * Bots / group chat wire + history — separate from Agent `slimTabsForClient` /
 * `historySlice`. Bots UI only shows human + seatmate cards, so we page
 * conversational roles and keep tool/thinking noise off the wire to avoid
 * client/server memory blowups on long group runs.
 */

/** Minimal message shape (avoids circular import with cursor.ts). */
export type BotWireMsg = {
  id: string;
  role: string;
  text: string;
  at?: number;
  streaming?: boolean;
  images?: Array<{ mimeType: string; data: string; name?: string }>;
  tool?: unknown;
  file?: unknown;
  todos?: unknown;
  task?: unknown;
  [key: string]: unknown;
};

export type BotWireTab = {
  id: string;
  messages: BotWireMsg[];
  historyTotal?: number;
  historyFrom?: number;
  [key: string]: unknown;
};

/** Roles the Bots UI reads (matches projectBotChatMessages visible set + stubs). */
export const BOT_WIRE_CONVO_ROLES = new Set([
  "user",
  "assistant",
  "ask",
  "debug",
  "plan",
  "system",
]);

const MAX_BOT_WIRE_MESSAGES = 60;
const MAX_BOT_WIRE_BYTES = 800_000;
const MAX_BOT_WIRE_TEXT = 24_000;
const TRUNC = "\n…[truncated]";

export function isBotProjectId(projectId: string): boolean {
  return String(projectId || "").startsWith("hb-bot-");
}

export function isBotConvoMsg(m: { role: string }): boolean {
  return BOT_WIRE_CONVO_ROLES.has(m.role);
}

function clipText(value: string | undefined, max: number): string {
  if (!value || value.length <= max) return value || "";
  const keep = Math.max(0, max - TRUNC.length);
  return value.slice(0, keep) + TRUNC;
}

function slimBotMsg(msg: BotWireMsg): BotWireMsg {
  const copy: BotWireMsg = { ...msg, text: clipText(msg.text, MAX_BOT_WIRE_TEXT) };
  if (copy.images?.length) {
    copy.images = copy.images.map((img) =>
      (img.data?.length || 0) > 80_000 ? { ...img, data: "" } : img,
    );
  }
  // Never ship tool/file payloads on the bot wire — Bots UI hides them anyway.
  delete copy.tool;
  delete copy.file;
  delete copy.todos;
  delete copy.task;
  return copy;
}

/** Conversational message indices into the full transcript. */
export function botConvoIndex(messages: BotWireMsg[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (isBotConvoMsg(messages[i]!)) out.push(i);
  }
  return out;
}

/**
 * Initial window for a bot/group tab: last N conversational msgs (not a raw
 * tool-storm suffix). historyTotal / historyFrom count conversational msgs.
 */
export function selectBotWireWindow(
  messages: BotWireMsg[],
  maxCount = MAX_BOT_WIRE_MESSAGES,
): { messages: BotWireMsg[]; historyTotal: number; historyFrom: number } {
  const all = Array.isArray(messages) ? messages : [];
  const idx = botConvoIndex(all);
  const historyTotal = idx.length;
  if (!historyTotal) {
    return { messages: [], historyTotal: 0, historyFrom: 0 };
  }
  const cap = Math.max(1, maxCount);
  const from = Math.max(0, historyTotal - cap);
  let slice = idx.slice(from).map((i) => slimBotMsg(all[i]!));
  let encoded = JSON.stringify(slice);
  while (encoded.length > MAX_BOT_WIRE_BYTES && slice.length > 8) {
    slice = slice.slice(1);
    encoded = JSON.stringify(slice);
  }
  return {
    messages: slice,
    historyTotal,
    historyFrom: Math.max(0, historyTotal - slice.length),
  };
}

export function slimBotTabsForClient<T extends BotWireTab>(tabs: T[]): T[] {
  return tabs.map((tab) => {
    const messages = Array.isArray(tab.messages) ? tab.messages : [];
    const win = selectBotWireWindow(messages);
    return {
      ...tab,
      messages: win.messages,
      historyTotal: win.historyTotal,
      historyFrom: win.historyFrom,
    };
  });
}

/**
 * Page older conversational messages only (Agent-style history, bot-filtered).
 * `beforeId` is a message id already on the client (usually the oldest convo).
 */
export function historySliceForBots(
  messages: BotWireMsg[],
  beforeId: string,
  limit: number,
): { messages: BotWireMsg[]; total: number; done: boolean } {
  const all = Array.isArray(messages) ? messages : [];
  const idx = botConvoIndex(all);
  const total = idx.length;
  const size = Math.min(60, Math.max(1, Math.floor(limit) || 40));
  let end = total;
  if (beforeId) {
    const beforePos = idx.findIndex((i) => all[i!]?.id === beforeId);
    if (beforePos < 0) {
      // beforeId may be a non-convo id — page before the nearest later convo.
      const fullIdx = all.findIndex((m) => m.id === beforeId);
      if (fullIdx < 0) return { messages: [], total, done: true };
      let pos = 0;
      while (pos < idx.length && idx[pos]! < fullIdx) pos += 1;
      end = pos;
    } else {
      end = beforePos;
    }
  }
  const start = Math.max(0, end - size);
  return {
    messages: idx.slice(start, end).map((i) => slimBotMsg(all[i]!)),
    total,
    done: start === 0,
  };
}
