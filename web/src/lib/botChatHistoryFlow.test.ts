import { describe, expect, test } from 'bun:test'
import { botHistoryLoadState } from './botChatHistoryFlow'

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
})
