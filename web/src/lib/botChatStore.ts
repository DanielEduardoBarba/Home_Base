/**
 * Bots chat — client message store (pure functions).
 *
 * The server is authoritative: every stream event names the server message it
 * belongs to, and a tab snapshot replaces everything from its first row on. The
 * only client-invented rows are optimistic operator bubbles (`pending`), which
 * are matched back by `clientId` — never by guessing from text or timing. That
 * is what keeps replies from doubling up or reordering after a resync.
 */
import type { BotStep, BotWireMsg } from './botChatTypes'

const CONVO_ROLES = new Set(['user', 'assistant', 'ask', 'debug', 'plan', 'system'])
const ANSWER_ROLES = new Set(['assistant', 'ask', 'debug', 'plan'])

export function isBotHistoryStub(id: string): boolean {
  return id === 'hb-wire-trim' || id === 'hb-history-trim' || /-r\d+$/.test(id)
}

export function isBotConvoRole(role: string): boolean {
  return CONVO_ROLES.has(role)
}

export function isBotAnswerRole(role: string): boolean {
  return ANSWER_ROLES.has(role)
}

/** Conversational rows the server knows about (history totals count these). */
export function countBotConvo(messages: BotWireMsg[]): number {
  let n = 0
  for (const m of messages) {
    if (m.pending || !m.id || isBotHistoryStub(m.id)) continue
    if (isBotConvoRole(m.role)) n += 1
  }
  return n
}

/** The wire blanks large image bytes; keep the copy this client already holds. */
function keepLocalImages(server: BotWireMsg, local: BotWireMsg | undefined): BotWireMsg {
  if (!server.images?.length || !local?.images?.length) return server
  if (!server.images.some((img) => !String(img.data || '').trim())) return server
  const pool = local.images.filter((img) => String(img.data || '').trim())
  if (!pool.length) return server
  return {
    ...server,
    images: server.images.map((img, i) => {
      if (String(img.data || '').trim()) return img
      const match = pool[i] || pool.find((p) => p.name && p.name === img.name)
      return match ? { ...img, data: match.data } : img
    }),
  }
}

/**
 * Apply a server tab snapshot. The snapshot is a window (the newest part of
 * the chat): rows we hold from before it are kept as history, everything from
 * its first row on is replaced, and optimistic bubbles survive only until the
 * server row carrying their `clientId` shows up.
 */
export function mergeBotWindow(prev: BotWireMsg[], incoming: BotWireMsg[]): BotWireMsg[] {
  const next = (incoming || []).filter((m) => m && m.id && !isBotHistoryStub(m.id))
  if (!prev.length) return next
  const pendings = prev.filter((m) => m.pending)
  const confirmed = prev.filter((m) => !m.pending)

  let older: BotWireMsg[] = []
  if (next.length) {
    const first = next[0]!
    const at = confirmed.findIndex((m) => m.id === first.id)
    if (at >= 0) {
      older = confirmed.slice(0, at)
    } else {
      const ids = new Set(next.map((m) => m.id))
      const firstAt = first.at || 0
      older = firstAt
        ? confirmed.filter((m) => !ids.has(m.id) && (m.at || 0) > 0 && (m.at || 0) < firstAt)
        : []
    }
  }

  const byId = new Map(confirmed.map((m) => [m.id, m] as const))
  const byClient = new Map(
    prev.filter((m) => m.clientId).map((m) => [m.clientId as string, m] as const),
  )
  const enriched = next.map((m) =>
    m.role === 'user'
      ? keepLocalImages(m, byId.get(m.id) || (m.clientId ? byClient.get(m.clientId) : undefined))
      : m,
  )

  const acked = new Set(next.map((m) => m.clientId).filter(Boolean) as string[])
  const stillPending = pendings.filter((p) => !(p.clientId && acked.has(p.clientId)))
  return [...older, ...enriched, ...stillPending]
}

/** Older history page: goes in front, skipping rows already held. */
export function prependBotHistory(prev: BotWireMsg[], page: BotWireMsg[]): BotWireMsg[] {
  const have = new Set(prev.map((m) => m.id))
  const older = (page || []).filter(
    (m) => m && m.id && !have.has(m.id) && !isBotHistoryStub(m.id),
  )
  return older.length ? [...older, ...prev] : prev
}

/**
 * Insert or replace one server message. A row carrying a `clientId` takes over
 * the matching optimistic bubble in place (same position, real id).
 */
export function upsertBotMessage(
  list: BotWireMsg[],
  msg: BotWireMsg,
  beforeId?: string,
): BotWireMsg[] {
  if (!msg?.id) return list
  if (msg.clientId) {
    const at = list.findIndex((m) => m.pending && m.clientId === msg.clientId)
    if (at >= 0) {
      const next = list.slice()
      next[at] = keepLocalImages({ ...msg, pending: false, failed: false }, list[at])
      // The same server row may also have arrived on its own — keep one.
      return next.filter((m, i) => i === at || m.id !== msg.id)
    }
  }
  const at = list.findIndex((m) => m.id === msg.id)
  if (at >= 0) {
    const next = list.slice()
    next[at] = keepLocalImages(msg, list[at])
    return next
  }
  if (beforeId) {
    const before = list.findIndex((m) => m.id === beforeId)
    if (before >= 0) return [...list.slice(0, before), msg, ...list.slice(before)]
  }
  return [...list, msg]
}

/** The server confirmed an optimistic send: adopt its message id, clear the flags. */
export function ackPendingMessage(
  list: BotWireMsg[],
  clientId: string,
  msgId?: string,
): BotWireMsg[] {
  const at = list.findIndex((m) => m.pending && m.clientId === clientId)
  if (at < 0) return list
  const next = list.slice()
  const id = msgId || next[at]!.id
  next[at] = { ...next[at]!, id, pending: false, failed: false }
  return next.filter((m, i) => i === at || m.id !== id)
}

export function failPendingMessage(list: BotWireMsg[], clientId: string): BotWireMsg[] {
  return list.map((m) => (m.pending && m.clientId === clientId ? { ...m, failed: true } : m))
}

export function dropPendingMessage(list: BotWireMsg[], clientId: string): BotWireMsg[] {
  return list.filter((m) => !(m.pending && m.clientId === clientId))
}

/**
 * Streamed answer text for a server message. Unknown ids start a new bubble at
 * the end; a new bubble in a one-to-one chat closes the previous streaming one
 * (the bot moved on to more work, then started writing again).
 */
export function applyBotText(
  list: BotWireMsg[],
  ev: { msgId: string; role?: string; text: string; replace?: boolean },
): BotWireMsg[] {
  if (!ev.msgId) return list
  const at = list.findIndex((m) => m.id === ev.msgId)
  if (at >= 0) {
    const cur = list[at]!
    const next = list.slice()
    next[at] = {
      ...cur,
      text: ev.replace ? ev.text : `${cur.text || ''}${ev.text}`,
      streaming: true,
    }
    return next
  }
  const role = (isBotAnswerRole(String(ev.role || '')) ? ev.role : 'assistant') as BotWireMsg['role']
  const sealed = list.map((m) =>
    m.streaming && !m.bot && isBotAnswerRole(m.role) ? { ...m, streaming: false } : m,
  )
  // Keep optimistic operator bubbles last: they were typed after this turn began.
  const tailStart = sealed.findIndex((m) => m.pending)
  const row: BotWireMsg = { id: ev.msgId, role, text: ev.text, streaming: true, at: Date.now() }
  if (tailStart < 0) return [...sealed, row]
  return [...sealed.slice(0, tailStart), row, ...sealed.slice(tailStart)]
}

/** One-to-one chats: a tool call becomes (or updates) a compact step row. */
export function applyBotStepRow(list: BotWireMsg[], msgId: string, step: BotStep): BotWireMsg[] {
  if (!msgId || !step?.id) return list
  const at = list.findIndex((m) => m.id === msgId)
  if (at >= 0) {
    const next = list.slice()
    next[at] = { ...next[at]!, role: 'step', step }
    return next
  }
  const sealed = list.map((m) =>
    m.streaming && !m.bot && isBotAnswerRole(m.role) ? { ...m, streaming: false } : m,
  )
  const row: BotWireMsg = { id: msgId, role: 'step', text: '', step, at: Date.now() }
  const tailStart = sealed.findIndex((m) => m.pending)
  if (tailStart < 0) return [...sealed, row]
  return [...sealed.slice(0, tailStart), row, ...sealed.slice(tailStart)]
}

/** Team rooms: a step belongs to one bot's message. */
export function applyRoomStep(list: BotWireMsg[], msgId: string, step: BotStep): BotWireMsg[] {
  const at = list.findIndex((m) => m.id === msgId)
  if (at < 0 || !step?.id) return list
  const cur = list[at]!
  const steps = (cur.steps || []).slice()
  const sAt = steps.findIndex((s) => s.id === step.id)
  if (sAt >= 0) steps[sAt] = step
  else steps.push(step)
  const next = list.slice()
  next[at] = { ...cur, steps }
  return next
}

export function removeBotMessage(list: BotWireMsg[], id: string): BotWireMsg[] {
  return list.some((m) => m.id === id) ? list.filter((m) => m.id !== id) : list
}

/** The run ended: nothing is streaming any more and no step is still running. */
export function settleBotMessages(list: BotWireMsg[]): BotWireMsg[] {
  let changed = false
  const next = list.map((m) => {
    const running = m.role === 'step' && m.step?.status === 'running'
    if (!m.streaming && !running) return m
    changed = true
    return {
      ...m,
      streaming: false,
      ...(running && m.step ? { step: { ...m.step, status: 'stopped' as const } } : {}),
    }
  })
  return changed ? next : list
}
