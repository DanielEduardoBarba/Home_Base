import { describe, expect, test } from 'bun:test'
import { agentHistoryStep, agentHistoryView } from './agentHistoryBackfill'
import {
  HISTORY_LOAD_ERROR,
  createHistoryBackfillState,
  historyBackfillBegin,
  historyBackfillChannelLost,
  historyBackfillPageArrived,
  historyBackfillRetryRequested,
  historyBackfillTimedOut,
} from './botHistoryBackfill'

const base = { chatId: 'c1', total: 162, loaded: 80, oldestId: 'm81', flight: '', socketOpen: true }

describe('Agent chat history backfill (1.26)', () => {
  test('a dropped page retries twice with backoff, then errors instead of sticking at 80 of 162', () => {
    let state = createHistoryBackfillState()
    const delays: number[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      const step = agentHistoryStep({ ...base, state })
      expect(step.kind).toBe('request')
      if (step.kind === 'request') {
        expect(step.key).toBe('c1:m81')
        delays.push(step.delayMs)
      }
      state = historyBackfillBegin(state)
      // While in flight nothing else is sent.
      expect(agentHistoryStep({ ...base, flight: 'c1:m81', state }).kind).toBe('idle')
      state = historyBackfillTimedOut(state) // page never came back
    }
    expect(delays).toEqual([0, 1000, 3000])
    expect(state.error).toBe(HISTORY_LOAD_ERROR)
    expect(agentHistoryStep({ ...base, state }).kind).toBe('idle')
    expect(agentHistoryView({ workspaceReady: true, hasActive: true, total: 162, loaded: 80, from: 82, error: state.error })).toEqual({
      showBar: false,
      showError: true,
    })
    // Retry starts over immediately.
    state = historyBackfillRetryRequested()
    const again = agentHistoryStep({ ...base, state })
    expect(again).toEqual({ kind: 'request', key: 'c1:m81', delayMs: 0 })
  })

  test('a page arriving resets tries; finishing hides everything', () => {
    let state = historyBackfillTimedOut(historyBackfillBegin(createHistoryBackfillState()))
    expect(state.tries).toBe(1)
    state = historyBackfillPageArrived(state)
    expect(state).toEqual({ tries: 0, error: null, inFlight: false })
    expect(agentHistoryStep({ ...base, loaded: 120, oldestId: 'm41', state })).toEqual({
      kind: 'request',
      key: 'c1:m41',
      delayMs: 0,
    })
    expect(agentHistoryStep({ ...base, loaded: 162, state }).kind).toBe('idle')
    expect(agentHistoryView({ workspaceReady: true, hasActive: true, total: 162, loaded: 162, from: 0, error: null })).toEqual({
      showBar: false,
      showError: false,
    })
    expect(agentHistoryView({ workspaceReady: true, hasActive: true, total: 162, loaded: 80, from: 82, error: null }).showBar).toBe(false)
    expect(agentHistoryView({ workspaceReady: true, hasActive: true, total: 162, loaded: 80, from: 82, error: null, loadingOlder: true }).showBar).toBe(true)
  })

  test('opening a chat does not request older pages by itself', () => {
    const state = createHistoryBackfillState()
    expect(agentHistoryStep({ ...base, loaded: 50, oldestId: 'm50', state }).kind).toBe('request')
    expect(
      agentHistoryView({
        workspaceReady: true,
        hasActive: true,
        total: 162,
        loaded: 50,
        from: 112,
        error: null,
      }).showBar,
    ).toBe(false)
  })

  test('socket drop mid-request frees the slot without spending a try', () => {
    const state = historyBackfillBegin(createHistoryBackfillState())
    expect(agentHistoryStep({ ...base, flight: 'c1:m81', socketOpen: false, state }).kind).toBe('channel-lost')
    const after = historyBackfillChannelLost(state)
    expect(after.tries).toBe(0)
    expect(agentHistoryStep({ ...base, socketOpen: false, state: after }).kind).toBe('idle')
    expect(agentHistoryStep({ ...base, state: after }).kind).toBe('request')
  })
})
