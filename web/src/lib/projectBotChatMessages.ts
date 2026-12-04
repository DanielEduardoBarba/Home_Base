import type { ChatMsg } from './chatTypes'
import type { BotChatParticipant, BotChatUtterance } from './botChatTypes'

const HIDDEN_ROLES = new Set([
  'thinking',
  'tool',
  'file',
  'todo',
  'mode_prompt',
  'status',
  'system',
  'task',
])

/** Match `**Name:**` utterance headers used by group seatmates. */
const BOT_HEADER_RE = /^\*\*(.+?):?\*\*\s*/gm

function matchParticipant(
  name: string,
  participants: BotChatParticipant[],
): BotChatParticipant | undefined {
  const needle = name.trim().toLowerCase()
  if (!needle) return undefined
  return (
    participants.find((p) => p.name.trim().toLowerCase() === needle) ||
    participants.find((p) => needle.startsWith(p.name.trim().toLowerCase())) ||
    participants.find((p) => p.name.trim().toLowerCase().startsWith(needle))
  )
}

/**
 * Split a group assistant blob into one card per `**Name:**` block.
 * Text before the first header stays on a generic bot card.
 */
export function splitGroupBotUtterances(
  msg: ChatMsg,
  participants: BotChatParticipant[],
): BotChatUtterance[] {
  const text = String(msg.text || '')
  if (!text.trim()) return []

  const headers: { name: string; index: number; end: number }[] = []
  BOT_HEADER_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = BOT_HEADER_RE.exec(text)) !== null) {
    headers.push({
      name: String(m[1] || '').trim(),
      index: m.index,
      end: m.index + m[0].length,
    })
  }

  if (!headers.length) {
    return [
      {
        id: msg.id,
        kind: 'bot',
        text: text.trimEnd(),
        at: msg.at,
        streaming: msg.streaming,
      },
    ]
  }

  const out: BotChatUtterance[] = []
  if (headers[0]!.index > 0) {
    const lead = text.slice(0, headers[0]!.index).trim()
    if (lead) {
      out.push({
        id: `${msg.id}:lead`,
        kind: 'bot',
        text: lead,
        at: msg.at,
        streaming: false,
      })
    }
  }

  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]!
    const next = headers[i + 1]
    const body = text.slice(h.end, next ? next.index : text.length).trim()
    if (!body && !msg.streaming) continue
    const who = matchParticipant(h.name, participants)
    out.push({
      id: `${msg.id}:${i}:${who?.id || h.name}`,
      kind: 'bot',
      text: body,
      at: msg.at,
      streaming: !!msg.streaming && i === headers.length - 1,
      botName: who?.name || h.name,
      botId: who?.id,
      color: who?.color,
    })
  }
  return out
}

/**
 * Project raw Cursor ChatMsg[] into Grok-like human + bot utterance cards.
 * Hides IDE tool/thinking/file/todo/mode_prompt chrome.
 */
export function projectBotChatMessages(
  messages: ChatMsg[],
  opts?: { participants?: BotChatParticipant[]; group?: boolean },
): BotChatUtterance[] {
  const participants = opts?.participants || []
  const group = !!opts?.group
  const out: BotChatUtterance[] = []

  for (const msg of messages) {
    if (!msg || HIDDEN_ROLES.has(msg.role)) continue

    if (msg.role === 'user') {
      const text = String(msg.text || '').trim()
      if (!text && !(msg.images && msg.images.length)) continue
      out.push({
        id: msg.id,
        kind: 'human',
        text: text || (msg.images?.length ? '(image)' : ''),
        at: msg.at,
        sourceLabel:
          msg.source === 'mcp'
            ? msg.sourceLabel || 'MCP'
            : msg.sourceLabel || undefined,
      })
      continue
    }

    if (
      msg.role === 'assistant' ||
      msg.role === 'ask' ||
      msg.role === 'debug' ||
      msg.role === 'plan'
    ) {
      if (group && participants.length >= 2) {
        out.push(...splitGroupBotUtterances(msg, participants))
      } else {
        const text = String(msg.text || '')
        if (!text.trim() && !msg.streaming) continue
        const solo = participants[0]
        out.push({
          id: msg.id,
          kind: 'bot',
          text,
          at: msg.at,
          streaming: msg.streaming,
          botName: solo?.name,
          botId: solo?.id,
          color: solo?.color,
        })
      }
    }
  }

  return out
}
