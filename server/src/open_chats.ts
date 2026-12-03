/**
 * Connected clients report the chat ids they currently have open. Clear chats
 * skips any of those ids for a short TTL, so a chat open in another window or
 * device is not deleted just because this window did not send keepChatIds.
 */

/** A report older than this is ignored (and dropped). */
export const OPEN_CHAT_TTL_MS = 3 * 60 * 1000;

const CLIENT_ID_MAX = 80;
const CLIENT_ID_RE = /^[A-Za-z0-9._:-]+$/;
const KEEP_CHAT_IDS_MAX = 50;
const KEEP_CHAT_ID_MAX_LEN = 80;

export class OpenChatsError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

type Report = { chatIds: string[]; at: number };

const reports = new Map<string, Report>();

export function parseClientId(raw: unknown): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > CLIENT_ID_MAX || !CLIENT_ID_RE.test(raw)) {
    throw new OpenChatsError("clientId must be a short string");
  }
  return raw;
}

/** Same caps as keepChatIds: at most 50 short non-empty strings. */
export function parseOpenChatIds(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new OpenChatsError("chatIds must be an array of short strings");
  if (raw.length > KEEP_CHAT_IDS_MAX) throw new OpenChatsError("chatIds must have at most 50 ids");
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string" || v.length < 1 || v.length > KEEP_CHAT_ID_MAX_LEN) {
      throw new OpenChatsError("chatIds must be an array of short strings");
    }
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/** Record (or clear) the open chat ids for one client. Empty list removes the report. */
export function reportOpenChats(clientId: unknown, chatIds: unknown, now = Date.now()): string[] {
  const id = parseClientId(clientId);
  const ids = parseOpenChatIds(chatIds);
  if (ids.length === 0) {
    reports.delete(id);
    return [];
  }
  reports.set(id, { chatIds: ids, at: now });
  return ids;
}

/** Chat ids reported open by any client whose report is still within the TTL. */
export function openChatIds(now = Date.now()): Set<string> {
  const out = new Set<string>();
  for (const [clientId, rec] of reports) {
    if (now - rec.at > OPEN_CHAT_TTL_MS) {
      reports.delete(clientId);
      continue;
    }
    for (const id of rec.chatIds) out.add(id);
  }
  return out;
}

export function _resetOpenChatsForTests(): void {
  reports.clear();
}
