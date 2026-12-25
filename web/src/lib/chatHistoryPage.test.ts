import { describe, expect, test } from 'bun:test'
import {
  CHAT_PAGE_SIZE,
  chatHasOlder,
  historyFromLoaded,
  shouldLoadOlderOnScroll,
} from './chatHistoryPage'

describe('chat history paging', () => {
  test('open window is 50 messages', () => {
    expect(CHAT_PAGE_SIZE).toBe(50)
  })

  test('older pages stay unloaded until the reader scrolls up', () => {
    expect(chatHasOlder({ historyTotal: 120, loaded: 50, historyFrom: 70 })).toBe(true)
    expect(chatHasOlder({ historyTotal: 50, loaded: 50, historyFrom: 0, historyDone: true })).toBe(
      false,
    )
    expect(
      shouldLoadOlderOnScroll({ scrollTop: 0, hasMore: true, inFlight: false, opening: true }),
    ).toBe(false)
    expect(shouldLoadOlderOnScroll({ scrollTop: 400, hasMore: true, inFlight: false })).toBe(false)
    expect(shouldLoadOlderOnScroll({ scrollTop: 20, hasMore: true, inFlight: false })).toBe(true)
    expect(shouldLoadOlderOnScroll({ scrollTop: 20, hasMore: true, inFlight: true })).toBe(false)
    expect(shouldLoadOlderOnScroll({ scrollTop: 20, hasMore: false, inFlight: false })).toBe(false)
  })

  test('historyFrom follows the loaded count after a page arrives', () => {
    expect(historyFromLoaded(50, 120)).toBe(70)
    expect(historyFromLoaded(120, 120)).toBe(0)
  })
})
