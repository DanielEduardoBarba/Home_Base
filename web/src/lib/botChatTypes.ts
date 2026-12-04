/** Bots-only chat types — never import ChatPanel message chrome. */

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

export type BotChatUtterance = {
  id: string
  kind: 'human' | 'bot'
  text: string
  at?: number
  streaming?: boolean
  /** MCP / system label when the human bubble came from a controller. */
  sourceLabel?: string
  /** Matched seatmate name when split from a group reply. */
  botName?: string
  botId?: string
  color?: string
  images?: Array<{ mimeType: string; data: string; name?: string }>
}

export type BotChatParticipant = {
  id: string
  name: string
  color: string
  form?: BotPresenceForm
  avatar?: string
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
