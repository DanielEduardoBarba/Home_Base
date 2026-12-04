import { describe, expect, test } from 'bun:test'
import { countBotConvo, mergeBotWindow, prependBotHistory } from './botChatStore'
import { botHistoryLoadState } from './botChatHistoryFlow'
import {
  HISTORY_LOAD_ERROR,
  HISTORY_MAX_TRIES,
  createHistoryBackfillState,
  historyBackfillBegin,
  historyBackfillChannelLost,
  historyBackfillPageArrived,
  historyBackfillRequestFailed,
  historyBackfillRetryRequested,
  historyBackfillShouldRequest,
  historyBackfillTimedOut,
  resolveBotHistoryProgress,
} from './botHistoryBackfill'
import type { BotWireMsg } from './botChatTypes'

function msg(id: string, role: BotWireMsg['role'], extra: Partial<BotWireMsg> = {}): BotWireMsg {
  return { id, role, text: id, ...extra }
}

describe('resolveBotHistoryProgress', () => {
  test('on done (or empty/repeated page) sets total to the client count', () => {
    const p = resolveBotHistoryProgress({ loaded: 82, serverTotal: 83, done: true })
    expect(p).toEqual({ historyTotal: 82, historyFrom: 0, historyDone: true })
    const empty = resolveBotHistoryProgress({
      loaded: 40,
      serverTotal: 83,
      emptyOrRepeat: true,
    })
    expect(empty.historyDone).toBe(true)
    expect(empty.historyTotal).toBe(40)
  })

  test('leading trim stub: loaded < stale server total but done hides the bar', () => {
    const rows = [
      msg('hb-history-trim', 'system'),
      ...Array.from({ length: 82 }, (_, i) =>
        msg(`m${i}`, i % 2 === 0 ? 'user' : 'assistant'),
      ),
    ]
    const client = mergeBotWindow([], rows)
    const loaded = countBotConvo(client)
    expect(loaded).toBe(82)
    const p = resolveBotHistoryProgress({ loaded, serverTotal: 83, done: true })
    const ui = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: p.historyTotal,
      historyLoaded: loaded,
      historyDone: p.historyDone,
    })
    expect(ui.show).toBe(false)
    expect(loaded).toBe(p.historyTotal)
  })
})

describe('history backfill retries', () => {
  test('failed last batch: first pages succeed, last request times out three times, Retry clears', () => {
    let s = createHistoryBackfillState()
    // page 1
    expect(historyBackfillShouldRequest(s, { ready: true, live: true, done: false })).toBe(true)
    s = historyBackfillBegin(s)
    s = historyBackfillPageArrived(s)
    const after1 = resolveBotHistoryProgress({ loaded: 40, serverTotal: 90, done: false })
    expect(after1.historyDone).toBe(false)
    // page 2
    s = historyBackfillBegin(s)
    s = historyBackfillPageArrived(s)
    const after2 = resolveBotHistoryProgress({ loaded: 80, serverTotal: 90, done: false })
    expect(after2.historyDone).toBe(false)
    expect(after2.historyFrom).toBe(10)

    // last request times out three times
    for (let i = 0; i < HISTORY_MAX_TRIES; i++) {
      expect(s.error).toBeNull()
      expect(historyBackfillShouldRequest(s, { ready: true, live: true, done: false })).toBe(true)
      s = historyBackfillBegin(s)
      s = historyBackfillTimedOut(s)
    }
    expect(s.error).toBe(HISTORY_LOAD_ERROR)
    expect(s.tries).toBe(HISTORY_MAX_TRIES)
    expect(historyBackfillShouldRequest(s, { ready: true, live: true, done: false })).toBe(false)

    const ui = botHistoryLoadState({
      workspaceReady: true,
      connState: 'live',
      historyTotal: after2.historyTotal,
      historyLoaded: 80,
      historyDone: false,
      historyError: s.error,
    })
    expect(ui.show).toBe(false)
    expect(ui.error).toBe(true)
    expect(ui.label).toBe(HISTORY_LOAD_ERROR)

    s = historyBackfillRetryRequested()
    expect(s.error).toBeNull()
    expect(s.tries).toBe(0)
    expect(historyBackfillShouldRequest(s, { ready: true, live: true, done: false })).toBe(true)
  })

  test('WS close mid-flight does not consume a try; reconnect may retry', () => {
    let s = historyBackfillBegin(createHistoryBackfillState())
    s = historyBackfillChannelLost(s)
    expect(s.tries).toBe(0)
    expect(s.error).toBeNull()
    expect(historyBackfillShouldRequest(s, { ready: true, live: true, done: false })).toBe(true)
  })

  test('an error frame for a history request sets historyError', () => {
    const s = historyBackfillRequestFailed(historyBackfillBegin(createHistoryBackfillState()))
    expect(s.error).toBe(HISTORY_LOAD_ERROR)
  })

  test('prepend of a leading stub does not keep the bar open once done', () => {
    const window = Array.from({ length: 40 }, (_, i) =>
      msg(`n${i}`, i % 2 === 0 ? 'user' : 'assistant'),
    )
    let client = mergeBotWindow([], window)
    const older = [
      msg('hb-history-trim', 'system'),
      ...Array.from({ length: 42 }, (_, i) =>
        msg(`o${i}`, i % 2 === 0 ? 'user' : 'assistant'),
      ),
    ]
    client = prependBotHistory(client, older)
    const loaded = countBotConvo(client)
    expect(loaded).toBe(82)
    const p = resolveBotHistoryProgress({ loaded, serverTotal: 83, done: true })
    expect(p.historyTotal).toBe(82)
    expect(p.historyDone).toBe(true)
  })
})
