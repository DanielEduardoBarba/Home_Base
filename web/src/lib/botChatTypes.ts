/** Bots-only chat types — never import ChatPanel message chrome. */

import type { ChatImage, ChatMsg, ChatRole } from './chatTypes'

export type BotChatMode = 'agent' | 'ask' | 'plan' | 'debug'

export type BotPresenceForm =
  | 'pill'
  | 'cloud'
  | 'drop'
  | 'circle'
  | 'hex'
  | 'diamond'
  | 'soft'
  | 'cluster'

export type BotPresenceMood =
  | 'idle'
  | 'active'
  | 'thinking'
  | 'happy'
  | 'alert'
  | 'working'
  | 'listening'

export type BotStepKind =
  | 'shell'
  | 'edit'
  | 'read'
  | 'search'
  | 'browser'
  | 'web'
  | 'team'
  | 'memory'
  | 'note'
  | 'tool'

/** One line of a bot's activity trail (what it did — never the payload). */
export type BotStep = {
  id: string
  kind: BotStepKind
  label: string
  status: 'running' | 'done' | 'error' | 'stopped'
}

export type BotTurnStatus = 'working' | 'done' | 'error' | 'interrupted'

/**
 * A row on the Bots chat wire. Conversational rows are ChatMsg-shaped; tool
 * activity arrives as compact `step` rows (one-to-one chats) or as `steps`
 * inside a room message (team rooms, where each bot owns its own message).
 */
export type BotWireMsg = Omit<ChatMsg, 'role'> & {
  role: ChatRole | 'step'
  /** Team rooms: which bot authored this message. */
  bot?: { id: string; name: string }
  /** A teammate (not the operator) wrote this user-role message. */
  fromBot?: { id: string; name: string }
  steps?: BotStep[]
  /** Present on `step` rows. */
  step?: BotStep
  turn?: {
    status: BotTurnStatus
    reason?: string
    startedAt?: number
    endedAt?: number
    phase?: string
    /** The bot re-checked this work in a separate pass and it held up. */
    verified?: boolean
  }
  replyTo?: string
  mentions?: string[]
  clientId?: string
  /** System-authored marker: verify | followup | dm | dm-reply | info | error. */
  note?: string
  /** Client only: optimistic bubble not yet confirmed by the server. */
  pending?: boolean
  /** Client only: the server never confirmed this send. */
  failed?: boolean
}

export type BotChatUtterance = {
  id: string
  /** human = the operator · bot = a bot's message · teammate = another bot wrote in · note = system line. */
  kind: 'human' | 'bot' | 'teammate' | 'note'
  text: string
  at?: number
  streaming?: boolean
  /** MCP / system label when the human bubble came from a controller. */
  sourceLabel?: string
  botName?: string
  botId?: string
  color?: string
  images?: ChatImage[]
  /** 1.26: non-image files attached to a human message (name/size only on the wire). */
  files?: Array<{ name: string; path?: string; size: number; mimeType?: string }>
  /** 1.26.2: bot→operator share cards (files/links). */
  shares?: Array<{
    kind: string
    id: string
    name?: string
    path?: string
    size?: number
    mimeType?: string
    url?: string
    title?: string
    host?: string
    text?: string
    preview?: { kind: string; text?: string }
  }>
  /** What the bot did to get here. */
  steps?: BotStep[]
  status?: BotTurnStatus
  /** Live sub-state while working: thinking | working | writing | double-checking. */
  phase?: string
  /** Why this bot spoke: operator | mention | handover | reply | peer | review | wrapup | discuss | verify | followup | update | ask. */
  reason?: string
  /** The bot double-checked this answer afterwards and it held up. */
  verified?: boolean
  startedAt?: number
  endedAt?: number
  /** The message this one answers. */
  replyTo?: { id: string; who: string; text: string }
  /** Operator bubbles only. */
  delivery?: 'sending' | 'sent' | 'failed'
  noteKind?: 'info' | 'error'
  /** Raw wire id to reply to (differs from `id` for folded turns). */
  replyTargetId?: string
}

export type BotChatParticipant = {
  id: string
  name: string
  color: string
  form?: BotPresenceForm
  avatar?: string
  label?: string
}

export const BOT_CHAT_MODES: BotChatMode[] = ['agent', 'ask', 'plan', 'debug']

export const BOT_PRESENCE_FORMS: BotPresenceForm[] = [
  'pill',
  'cloud',
  'drop',
  'circle',
  'hex',
  'diamond',
  'soft',
  'cluster',
]

export function normalizeBotChatMode(raw: unknown): BotChatMode {
  const m = String(raw || '')
    .trim()
    .toLowerCase()
  return BOT_CHAT_MODES.includes(m as BotChatMode) ? (m as BotChatMode) : 'agent'
}

export function normalizeBotPresenceForm(raw: unknown): BotPresenceForm | undefined {
  const f = String(raw || '')
    .trim()
    .toLowerCase()
  return BOT_PRESENCE_FORMS.includes(f as BotPresenceForm)
    ? (f as BotPresenceForm)
    : undefined
}
