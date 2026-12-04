import type { BotChatParticipant, BotChatUtterance } from './botChatTypes'

export type BotThinkingPhase = 'idle' | 'thinking' | 'streaming' | 'busy' | 'error'

/**
 * Seatmates that should show on the Grok-style thinking cast while a run is live.
 * Group: everyone who hasn't spoken yet (and isn't already on an empty streaming card).
 * Solo: the active presence / first participant.
 */
export function botThinkingList(opts: {
  streaming: boolean
  phase: BotThinkingPhase
  utterances: BotChatUtterance[]
  participants: BotChatParticipant[]
  group?: boolean
  presenceId?: string
}): BotChatParticipant[] {
  const { streaming, utterances, participants, group, presenceId } = opts
  // While a run is live, always allow the cast — don't depend on phase alone
  // (tab snapshots can briefly leave phase idle before thinking/busy frames).
  if (!streaming) return []
  if (!participants.length) return []

  const spokenIds = new Set<string>()
  const spokenNames = new Set<string>()
  const emptyStreamingIds = new Set<string>()
  const emptyStreamingNames = new Set<string>()

  for (const u of utterances) {
    if (u.kind !== 'bot') continue
    const nameKey = (u.botName || '').trim().toLowerCase()
    if (String(u.text || '').trim()) {
      if (u.botId) spokenIds.add(u.botId)
      if (nameKey) spokenNames.add(nameKey)
      continue
    }
    if (u.streaming) {
      if (u.botId) emptyStreamingIds.add(u.botId)
      if (nameKey) emptyStreamingNames.add(nameKey)
    }
  }

  const pool: BotChatParticipant[] = group
    ? participants
    : (() => {
        if (presenceId) {
          const one = participants.find((p) => p.id === presenceId)
          if (one) return [one]
        }
        return participants.slice(0, 1)
      })()

  return pool.filter((p) => {
    const nameKey = p.name.trim().toLowerCase()
    if (spokenIds.has(p.id) || spokenNames.has(nameKey)) return false
    if (emptyStreamingIds.has(p.id) || emptyStreamingNames.has(nameKey)) return false
    return true
  })
}
