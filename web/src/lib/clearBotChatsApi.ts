/**
 * Settings → Clear Grok bot messages (history only; bots/groups stay).
 */
import { getCsrfToken } from './auth'

export const CLEAR_BOT_MESSAGES_WORD = 'CLEAR BOT MESSAGES'

export type BotChatClearPreview = {
  ok: boolean
  confirmWord: string
  willClear: number
  chatsWithMessages: number
  messages: number
  bots: number
  groups: number
  targets: Array<{
    kind: 'bot' | 'group'
    id: string
    name: string
    projectId: string
    chatId: string
    messageCount: number
  }>
}

export type BotChatClearResult = {
  ok: boolean
  cleared: number
  messagesCleared: number
  skipped: number
  permanent: boolean
  botsKept: true
  groupsKept: true
}

async function post<T>(path: string, body: unknown = {}): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const csrf = getCsrfToken()
  if (csrf) headers['X-CSRF-Token'] = csrf
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail: unknown = res.statusText
    try {
      detail = await res.json()
    } catch {
      /* ignore */
    }
    const payload =
      typeof detail === 'object' && detail && 'detail' in detail
        ? (detail as { detail: unknown }).detail
        : detail
    const message =
      typeof payload === 'string' ? payload : payload != null ? JSON.stringify(payload) : String(detail)
    const err = new Error(message) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return res.json() as Promise<T>
}

export function previewClearBotMessages(): Promise<BotChatClearPreview> {
  return post('/api/bots/chats/clear/preview')
}

export function runClearBotMessages(expectedCount: number, confirm: string): Promise<BotChatClearResult> {
  return post('/api/bots/chats/clear', { expectedCount, confirm })
}

export function confirmTypedOk(typed: string, word = CLEAR_BOT_MESSAGES_WORD): boolean {
  return typed.trim() === word
}

export function resultMessage(r: BotChatClearResult): string {
  if (r.cleared === 0) return 'No bot message history to clear.'
  const chats = r.cleared === 1 ? '1 chat' : `${r.cleared} chats`
  const msgs =
    r.messagesCleared === 1 ? '1 message' : `${r.messagesCleared} messages`
  return `Cleared ${msgs} across ${chats}. Bots and groups were kept.`
}
