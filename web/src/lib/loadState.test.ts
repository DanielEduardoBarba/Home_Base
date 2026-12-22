import { describe, expect, test } from 'bun:test'
import {
  LOAD_SHOW_DELAY_MS,
  LOAD_SLOW_AFTER_MS,
  hasStaleError,
  pickLoadView,
  startLoadPhases,
  type LoadPhase,
  type LoadTimers,
} from './loadState'

describe('pickLoadView', () => {
  test('never shows the empty screen before the first successful load', () => {
    expect(pickLoadView({ loaded: false, isEmpty: true })).toBe('loading')
    expect(pickLoadView({ loaded: false, loading: true, isEmpty: true })).toBe('loading')
  })

  test('first load failed → error; retrying → loading again', () => {
    expect(pickLoadView({ loaded: false, error: 'offline', isEmpty: true })).toBe('error')
    expect(pickLoadView({ loaded: false, loading: true, error: 'offline', isEmpty: true })).toBe('loading')
  })

  test('after a good load: empty or content', () => {
    expect(pickLoadView({ loaded: true, isEmpty: true })).toBe('empty')
    expect(pickLoadView({ loaded: true, isEmpty: false })).toBe('content')
    expect(pickLoadView({ loaded: true, loading: true, isEmpty: false })).toBe('content')
  })

  test('a failed refresh keeps the last good data', () => {
    expect(pickLoadView({ loaded: true, error: 'offline', isEmpty: false })).toBe('content')
    expect(pickLoadView({ loaded: true, error: 'offline', isEmpty: true })).toBe('empty')
  })
})

describe('hasStaleError', () => {
  test('only after a good load, with an error, and not while retrying', () => {
    expect(hasStaleError({ loaded: true, error: 'offline', isEmpty: false })).toBe(true)
    expect(hasStaleError({ loaded: false, error: 'offline', isEmpty: false })).toBe(false)
    expect(hasStaleError({ loaded: true, error: '', isEmpty: false })).toBe(false)
    expect(hasStaleError({ loaded: true, loading: true, error: 'offline', isEmpty: false })).toBe(false)
  })
})

function fakeClock() {
  let now = 0
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  const timers: LoadTimers = {
    setTimeout: (fn, ms) => {
      const id = nextId++
      pending.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (id) => {
      pending.delete(id as number)
    },
  }
  const advance = (ms: number) => {
    now += ms
    for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
      if (t.at > now) continue
      pending.delete(id)
      t.fn()
    }
  }
  return { timers, advance, pendingCount: () => pending.size }
}

describe('startLoadPhases', () => {
  test('stays hidden for fast loads, shows the spinner at 300 ms, then "still connecting" at 8 s', () => {
    expect(LOAD_SHOW_DELAY_MS).toBe(300)
    expect(LOAD_SLOW_AFTER_MS).toBe(8000)
    const clock = fakeClock()
    const phases: LoadPhase[] = []
    startLoadPhases((p) => phases.push(p), clock.timers)
    clock.advance(299)
    expect(phases).toEqual([])
    clock.advance(1)
    expect(phases).toEqual(['loading'])
    clock.advance(7699)
    expect(phases).toEqual(['loading'])
    clock.advance(1)
    expect(phases).toEqual(['loading', 'slow'])
  })

  test('cancel before 300 ms means no spinner ever flashes', () => {
    const clock = fakeClock()
    const phases: LoadPhase[] = []
    const cancel = startLoadPhases((p) => phases.push(p), clock.timers)
    clock.advance(150)
    cancel()
    clock.advance(10_000)
    expect(phases).toEqual([])
    expect(clock.pendingCount()).toBe(0)
  })
})
