import { describe, expect, test } from 'bun:test'
import { countBotConvo } from './botChatStore'
import { botHistoryLoadState } from './botChatHistoryFlow'
import type { BotWireMsg } from './botChatTypes'

describe('botHistoryLoadState', () => {
  test('hides bar when loaded catches total (remote off-by-one)', () => {
    const s = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: 33,
      historyLoaded: 33,
    })
    expect(s.show).toBe(false)
    expect(s.backfilling).toBe(false)
  })

  test('shows earlier messages while behind', () => {
    const s = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: 33,
      historyLoaded: 32,
    })
    expect(s.show).toBe(true)
    expect(s.backfilling).toBe(true)
    expect(s.label).toContain('32 of 33')
  })

  test('historyDone hides the bar even when loaded < total (filtered stub rows)', () => {
    const rows: BotWireMsg[] = [
      { id: 'hb-history-trim', role: 'system', text: 'trimmed' },
      { id: 'm1-r1', role: 'system', text: 'retry stub' },
      { id: 'pend', role: 'user', text: 'soon', pending: true },
      { id: '', role: 'user', text: 'id-less' },
      { id: 'u1', role: 'user', text: 'hi' },
      { id: 'a1', role: 'assistant', text: 'hello' },
    ]
    const loaded = countBotConvo(rows)
    expect(loaded).toBe(2)
    const s = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: 5,
      historyLoaded: loaded,
      historyDone: true,
    })
    expect(s.show).toBe(false)
    expect(s.backfilling).toBe(false)
  })

  test('clamps the label when loaded exceeds total', () => {
    const s = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: 10,
      historyLoaded: 12,
    })
    expect(s.show).toBe(false)
    expect(s.label).toContain('10 of 10')
  })

  test('historyError hides the bar and reports an error state', () => {
    const s = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: 90,
      historyLoaded: 80,
      historyError: "Couldn't load earlier messages",
    })
    expect(s.show).toBe(false)
    expect(s.error).toBe(true)
    expect(s.backfilling).toBe(false)
    expect(s.label).toBe("Couldn't load earlier messages")
  })
})
