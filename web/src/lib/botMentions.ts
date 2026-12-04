/**
 * Composer @mentions for Bots chats. In a team room, `@Name` hands the message
 * to that bot and `@everyone` to the whole room; the server does the real
 * parsing, this only powers the picker and the insertion.
 */
import type { BotChatParticipant } from './botChatTypes'

export type MentionOption = {
  key: string
  /** Text inserted after the `@`. */
  insert: string
  label: string
  hint?: string
  botId?: string
  color?: string
}

/** The `@partial` being typed just before the caret, if any. */
export function mentionQueryAt(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  const upto = String(text || '').slice(0, Math.max(0, caret))
  // `@` must start a word (so an email address never opens the picker). A
  // single space is allowed inside the query so multi-word names can match.
  const m = /(^|[\s(])@([\w-]*(?: [\w-]*)?)$/.exec(upto)
  if (!m) return null
  const query = m[2] || ''
  if (query.length > 32) return null
  return { start: upto.length - query.length - 1, query }
}

export function mentionOptions(
  query: string,
  participants: BotChatParticipant[],
  opts: { everyone?: boolean } = {},
): MentionOption[] {
  const q = query.trim().toLowerCase()
  const out: MentionOption[] = []
  for (const p of participants) {
    const name = p.name.trim()
    // Match the start of the name, or the start of any word in the name / role.
    const words = `${name} ${p.label || ''}`.toLowerCase().split(/[\s/_-]+/)
    if (q && !name.toLowerCase().startsWith(q) && !words.some((w) => w.startsWith(q))) continue
    out.push({
      key: p.id,
      insert: name,
      label: name,
      hint: p.label || undefined,
      botId: p.id,
      color: p.color,
    })
  }
  // Names that start with the query first, then the rest.
  out.sort((a, b) => {
    const as = a.label.toLowerCase().startsWith(q) ? 0 : 1
    const bs = b.label.toLowerCase().startsWith(q) ? 0 : 1
    return as - bs
  })
  if (opts.everyone && participants.length > 1 && (!q || 'everyone'.startsWith(q))) {
    out.push({ key: '@everyone', insert: 'everyone', label: 'everyone', hint: 'Whole room' })
  }
  return out.slice(0, 8)
}

/** Replace the `@partial` at `start` with a completed mention. */
export function applyMention(
  text: string,
  caret: number,
  start: number,
  insert: string,
): { text: string; caret: number } {
  const before = text.slice(0, start)
  const after = text.slice(caret)
  const token = `@${insert} `
  const next = `${before}${token}${after.replace(/^ /, '')}`
  return { text: next, caret: before.length + token.length }
}
