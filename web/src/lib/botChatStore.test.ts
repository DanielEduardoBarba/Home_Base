import { describe, expect, test } from 'bun:test'
import type { BotStep, BotWireMsg } from './botChatTypes'
import {
  ackPendingMessage,
  applyBotStepRow,
  applyBotText,
  applyRoomStep,
  countBotConvo,
  dropPendingMessage,
  failPendingMessage,
  mergeBotWindow,
  prependBotHistory,
  removeBotMessage,
  settleBotMessages,
  upsertBotMessage,
} from './botChatStore'

function m(id: string, role: BotWireMsg['role'], extra: Partial<BotWireMsg> = {}): BotWireMsg {
  return { id, role, text: id, at: 100, ...extra }
}

const ids = (list: BotWireMsg[]) => list.map((x) => x.id)

describe('mergeBotWindow', () => {
  test('a finished run leaves exactly one copy of the answer, in order', () => {
    // Live: the answer streamed in under the server's own message id.
    let state: BotWireMsg[] = [m('u1', 'user', { at: 1 })]
    state = applyBotText(state, { msgId: 'a1', role: 'assistant', text: 'Hel' })
    state = applyBotText(state, { msgId: 'a1', text: 'lo' })
    expect(state.map((x) => `${x.id}:${x.text}`)).toEqual(['u1:u1', 'a1:Hello'])

    // The end-of-run snapshot carries the same ids — nothing doubles or reorders.
    const merged = mergeBotWindow(state, [
      m('u1', 'user', { at: 1 }),
      m('a1', 'assistant', { text: 'Hello', at: 2 }),
    ])
    expect(merged.map((x) => `${x.id}:${x.text}`)).toEqual(['u1:u1', 'a1:Hello'])
  })

  test('the snapshot is authoritative from its first row on', () => {
    const prev = [
      m('old1', 'user', { at: 1 }),
      m('old2', 'assistant', { at: 2 }),
      m('u1', 'user', { at: 10 }),
      m('ghost', 'assistant', { at: 11 }),
    ]
    const merged = mergeBotWindow(prev, [m('u1', 'user', { at: 10 }), m('a1', 'assistant', { at: 12 })])
    // Earlier history stays; a row the server no longer has is gone.
    expect(ids(merged)).toEqual(['old1', 'old2', 'u1', 'a1'])
  })

  test('history older than a window that shares no rows with it is kept by time', () => {
    const prev = [m('h1', 'user', { at: 1 }), m('h2', 'assistant', { at: 2 }), m('x', 'assistant', { at: 50 })]
    const merged = mergeBotWindow(prev, [m('u9', 'user', { at: 40 }), m('a9', 'assistant', { at: 41 })])
    expect(ids(merged)).toEqual(['h1', 'h2', 'u9', 'a9'])
  })

  test('an optimistic bubble waits for its own clientId — not for matching text', () => {
    const pending = m('pending-c1', 'user', { text: 'hello', pending: true, clientId: 'c1', at: 20 })
    // A snapshot that does not contain it yet keeps it.
    let merged = mergeBotWindow(
      [m('u0', 'user', { text: 'hello', at: 1 }), pending],
      [m('u0', 'user', { text: 'hello', at: 1 })],
    )
    expect(ids(merged)).toEqual(['u0', 'pending-c1'])
    // The server row with that clientId replaces it — one bubble, real id.
    merged = mergeBotWindow(merged, [
      m('u0', 'user', { text: 'hello', at: 1 }),
      m('u1', 'user', { text: 'hello', clientId: 'c1', at: 21 }),
    ])
    expect(ids(merged)).toEqual(['u0', 'u1'])
  })

  test('image bytes the wire blanked are restored from the local copy', () => {
    const pending = m('pending-c1', 'user', {
      pending: true,
      clientId: 'c1',
      images: [{ mimeType: 'image/png', data: 'AAA', name: 'a.png' }],
    })
    const merged = mergeBotWindow(
      [pending],
      [m('u1', 'user', { clientId: 'c1', images: [{ mimeType: 'image/png', data: '', name: 'a.png' }] })],
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]!.images![0]!.data).toBe('AAA')
  })

  test('an emptied chat clears everything but unsent bubbles', () => {
    const prev = [m('u1', 'user'), m('a1', 'assistant'), m('pending-c9', 'user', { pending: true, clientId: 'c9' })]
    expect(ids(mergeBotWindow(prev, []))).toEqual(['pending-c9'])
  })

  test('history stubs never enter the store', () => {
    expect(ids(mergeBotWindow([], [m('hb-wire-trim', 'system'), m('u1', 'user')]))).toEqual(['u1'])
  })
})

describe('live events', () => {
  test('send-ack adopts the server id in place', () => {
    const state = [m('u0', 'user'), m('pending-c1', 'user', { pending: true, clientId: 'c1' })]
    const acked = ackPendingMessage(state, 'c1', 'u1')
    expect(acked[1]).toMatchObject({ id: 'u1', pending: false, failed: false })
    // Acking twice, or an unknown clientId, is a no-op.
    expect(ackPendingMessage(acked, 'c1', 'u1')).toBe(acked)
    expect(ackPendingMessage(acked, 'nope', 'u2')).toBe(acked)
  })

  test('a failed send is flagged, can be retried or dropped', () => {
    const state = [m('pending-c1', 'user', { pending: true, clientId: 'c1' })]
    const failed = failPendingMessage(state, 'c1')
    expect(failed[0]!.failed).toBe(true)
    expect(dropPendingMessage(failed, 'c1')).toEqual([])
    expect(ackPendingMessage(failed, 'c1', 'u1')[0]).toMatchObject({ id: 'u1', failed: false })
  })

  test('room message with a clientId replaces the optimistic bubble without duplicating', () => {
    const state = [m('pending-c1', 'user', { pending: true, clientId: 'c1' })]
    const once = upsertBotMessage(state, m('u1', 'user', { clientId: 'c1' }))
    expect(ids(once)).toEqual(['u1'])
    // The ack may race the room event — still one bubble.
    expect(ids(upsertBotMessage(ackPendingMessage(state, 'c1', 'u1'), m('u1', 'user', { clientId: 'c1' })))).toEqual([
      'u1',
    ])
  })

  test('upsert replaces by id, and can insert before a live card', () => {
    const state = [m('u1', 'user'), m('card', 'assistant', { streaming: true })]
    const updated = upsertBotMessage(state, m('card', 'assistant', { text: 'final', streaming: false }))
    expect(updated[1]).toMatchObject({ text: 'final', streaming: false })
    const withUpdate = upsertBotMessage(state, m('upd', 'assistant'), 'card')
    expect(ids(withUpdate)).toEqual(['u1', 'upd', 'card'])
    // Unknown anchor → append.
    expect(ids(upsertBotMessage(state, m('z', 'assistant'), 'missing'))).toEqual(['u1', 'card', 'z'])
  })

  test('text deltas append, snapshots replace, a new bubble closes the previous one', () => {
    let state: BotWireMsg[] = []
    state = applyBotText(state, { msgId: 'a1', role: 'assistant', text: 'Let me ' })
    state = applyBotText(state, { msgId: 'a1', text: 'check.' })
    expect(state[0]).toMatchObject({ text: 'Let me check.', streaming: true })
    state = applyBotText(state, { msgId: 'a1', text: 'Rewritten.', replace: true })
    expect(state[0]!.text).toBe('Rewritten.')
    state = applyBotText(state, { msgId: 'a2', role: 'assistant', text: 'Done.' })
    expect(state.map((x) => `${x.id}:${x.streaming}`)).toEqual(['a1:false', 'a2:true'])
    // No message id → nothing to attach to (never invent a bubble).
    expect(applyBotText(state, { msgId: '', text: 'x' })).toBe(state)
  })

  test('live output lands above a bubble the operator typed meanwhile', () => {
    const state = [m('u1', 'user'), m('pending-c2', 'user', { pending: true, clientId: 'c2' })]
    const step: BotStep = { id: 't1', kind: 'shell', label: 'ls', status: 'running' }
    let next = applyBotStepRow(state, 't1', step)
    next = applyBotText(next, { msgId: 'a1', text: 'hi' })
    expect(ids(next)).toEqual(['u1', 't1', 'a1', 'pending-c2'])
    // The same step updating does not add a row.
    next = applyBotStepRow(next, 't1', { ...step, status: 'done' })
    expect(ids(next)).toEqual(['u1', 't1', 'a1', 'pending-c2'])
    expect(next[1]!.step!.status).toBe('done')
  })

  test('room steps attach to the right bot message', () => {
    const state = [m('c1', 'assistant', { bot: { id: 'b1', name: 'Nova' }, steps: [] }), m('c2', 'assistant')]
    const step: BotStep = { id: 's1', kind: 'edit', label: 'Edit a.ts', status: 'running' }
    let next = applyRoomStep(state, 'c1', step)
    next = applyRoomStep(next, 'c1', { ...step, status: 'done' })
    expect(next[0]!.steps).toEqual([{ ...step, status: 'done' }])
    expect(next[1]!.steps).toBeUndefined()
    expect(applyRoomStep(next, 'missing', step)).toBe(next)
  })

  test('remove and settle', () => {
    const state = [
      m('a1', 'assistant', { streaming: true }),
      m('t1', 'step', { step: { id: 't1', kind: 'shell', label: 'x', status: 'running' } }),
      m('a2', 'assistant'),
    ]
    expect(ids(removeBotMessage(state, 'a1'))).toEqual(['t1', 'a2'])
    expect(removeBotMessage(state, 'zzz')).toBe(state)
    const settled = settleBotMessages(state)
    expect(settled[0]!.streaming).toBe(false)
    expect(settled[1]!.step!.status).toBe('stopped')
    // Already settled → same reference (no needless re-render).
    expect(settleBotMessages(settled)).toBe(settled)
  })

  test('history pages go in front without repeats; counts ignore steps and unsent', () => {
    const state = [m('u2', 'user'), m('t2', 'step'), m('a2', 'assistant')]
    const paged = prependBotHistory(state, [m('u1', 'user'), m('a1', 'assistant'), m('u2', 'user')])
    expect(ids(paged)).toEqual(['u1', 'a1', 'u2', 't2', 'a2'])
    expect(prependBotHistory(paged, [m('u1', 'user')])).toBe(paged)
    expect(
      countBotConvo([...paged, m('pending-c1', 'user', { pending: true }), m('n', 'system')]),
    ).toBe(5)
  })
})
