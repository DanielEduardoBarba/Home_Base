import { describe, expect, test } from 'bun:test'
import {
  activityToastCandidates,
  botSeenKey,
  compareActivityDesc,
  groupSeenKey,
  isUnread,
  slimActivity,
  sortSectionRosterByActivity,
} from './botsRosterActivity'

describe('isUnread', () => {
  test('false when no at', () => {
    expect(isUnread({ __init: 100 }, botSeenKey('a'))).toBe(false)
  })

  test('uses per-chat seen when present', () => {
    const seen = { __init: 100, [botSeenKey('a')]: 200 }
    expect(isUnread(seen, botSeenKey('a'), 250)).toBe(true)
    expect(isUnread(seen, botSeenKey('a'), 150)).toBe(false)
  })

  test('falls back to __init for bots and groups', () => {
    const seen = { __init: 500 }
    expect(isUnread(seen, botSeenKey('x'), 600)).toBe(true)
    expect(isUnread(seen, groupSeenKey('g'), 400)).toBe(false)
  })
})

describe('sortSectionRosterByActivity', () => {
  test('orders by at desc and puts missing at at the bottom', () => {
    const activity = {
      bots: { b1: { at: 10 }, b2: {} },
      groups: { g1: { at: 30 }, g2: { at: 20 } },
    }
    const rows = sortSectionRosterByActivity(
      [{ id: 'b1' }, { id: 'b2' }],
      [{ id: 'g1' }, { id: 'g2' }],
      activity,
    )
    expect(rows.map((r) => `${r.kind}:${r.id}`)).toEqual([
      'group:g1',
      'group:g2',
      'bot:b1',
      'bot:b2',
    ])
  })

  test('mixes bots and groups by activity', () => {
    const activity = {
      bots: { b1: { at: 50 } },
      groups: { g1: { at: 40 } },
    }
    const rows = sortSectionRosterByActivity([{ id: 'b1' }], [{ id: 'g1' }], activity)
    expect(rows.map((r) => `${r.kind}:${r.id}`)).toEqual(['bot:b1', 'group:g1'])
  })

  test('compareActivityDesc puts newer first', () => {
    expect(compareActivityDesc(10, 20)).toBeGreaterThan(0)
    expect(compareActivityDesc(20, 10)).toBeLessThan(0)
    expect(compareActivityDesc(undefined, 1)).toBeGreaterThan(0)
  })
})

describe('activityToastCandidates', () => {
  const seen = { __init: 1 }

  test('first snapshot (prev null) yields no toasts', () => {
    const next = { bots: { a: { at: 100, preview: 'hi' } }, groups: {} }
    expect(
      activityToastCandidates({
        prev: null,
        next,
        focusedKey: '',
        seen,
        botNames: { a: 'Ada' },
        groupNames: {},
      }),
    ).toEqual([])
  })

  test('toasts when unfocused bot gets newer at', () => {
    const prev = { bots: { a: { at: 100 } }, groups: {} }
    const next = { bots: { a: { at: 200, preview: 'hello' } }, groups: {} }
    expect(
      activityToastCandidates({
        prev,
        next,
        focusedKey: '',
        seen,
        botNames: { a: 'Ada' },
        groupNames: {},
      }),
    ).toEqual([
      {
        key: 'bot:a',
        title: 'Ada',
        body: 'hello',
        category: 'bots-chat:bot:a',
      },
    ])
  })

  test('no toast when that chat is focused', () => {
    const prev = { bots: { a: { at: 100 } }, groups: {} }
    const next = { bots: { a: { at: 200, preview: 'hello' } }, groups: {} }
    expect(
      activityToastCandidates({
        prev,
        next,
        focusedKey: botSeenKey('a'),
        seen,
        botNames: { a: 'Ada' },
        groupNames: {},
      }),
    ).toEqual([])
  })

  test('no toast when already seen', () => {
    const prev = { bots: { a: { at: 100 } }, groups: {} }
    const next = { bots: { a: { at: 200, preview: 'hello' } }, groups: {} }
    expect(
      activityToastCandidates({
        prev,
        next,
        focusedKey: '',
        seen: { __init: 1, [botSeenKey('a')]: 250 },
        botNames: { a: 'Ada' },
        groupNames: {},
      }),
    ).toEqual([])
  })

  test('group toast includes who + preview', () => {
    const prev = { bots: {}, groups: { g: { at: 10 } } }
    const next = {
      bots: {},
      groups: { g: { at: 20, preview: 'shipped', who: 'Nova' } },
    }
    expect(
      activityToastCandidates({
        prev,
        next,
        focusedKey: '',
        seen,
        botNames: {},
        groupNames: { g: 'Crew' },
      }),
    ).toEqual([
      {
        key: 'group:g',
        title: 'Crew',
        body: 'Nova: shipped',
        category: 'bots-chat:group:g',
      },
    ])
  })

  test('slimActivity keeps at/preview/who only', () => {
    const slim = slimActivity({
      bots: { a: { at: 1, preview: 'p' } },
      groups: { g: { at: 2, preview: 'q', who: 'w' } },
    })
    expect(slim).toEqual({
      bots: { a: { at: 1, preview: 'p' } },
      groups: { g: { at: 2, preview: 'q', who: 'w' } },
    })
  })
})
