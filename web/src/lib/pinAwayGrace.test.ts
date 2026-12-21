import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_PIN_AWAY_GRACE_MS,
  MAX_PIN_AWAY_GRACE_MS,
  PIN_AWAY_GRACE_OPTIONS,
  formatAwayGrace,
  normalizeAwayGraceMs,
  pinPresentFailureLocks,
  pinReturnDecision,
} from './pinAwayGrace'

const IDLE = 5 * 60_000
const GRACE = 30_000

describe('pinAwayGrace', () => {
  test('back within the grace asks the server instead of locking', () => {
    const now = 1_000_000
    expect(
      pinReturnDecision({ now, hiddenAt: now - 10_000, lastActive: now - 15_000, idleMs: IDLE, awayGraceMs: GRACE }),
    ).toBe('ask_server')
  })

  test('away past the grace locks without asking', () => {
    const now = 1_000_000
    expect(
      pinReturnDecision({ now, hiddenAt: now - GRACE, lastActive: now - GRACE, idleMs: IDLE, awayGraceMs: GRACE }),
    ).toBe('lock')
  })

  test('idle timeout still wins even inside the grace', () => {
    const now = 10_000_000
    expect(
      pinReturnDecision({ now, hiddenAt: now - 1_000, lastActive: now - IDLE, idleMs: IDLE, awayGraceMs: GRACE }),
    ).toBe('lock')
  })

  test('grace 0 always locks on return from hidden', () => {
    const now = 1_000_000
    expect(
      pinReturnDecision({ now, hiddenAt: now, lastActive: now, idleMs: IDLE, awayGraceMs: 0 }),
    ).toBe('lock')
  })

  test('present failure fails closed only past the grace', () => {
    const now = 1_000_000
    expect(pinPresentFailureLocks({ now, hiddenAt: now - 5_000, awayGraceMs: GRACE })).toBe(false)
    expect(pinPresentFailureLocks({ now, hiddenAt: now - GRACE, awayGraceMs: GRACE })).toBe(true)
  })

  test('normalize matches the server range and default', () => {
    expect(DEFAULT_PIN_AWAY_GRACE_MS).toBe(30_000)
    expect(MAX_PIN_AWAY_GRACE_MS).toBe(600_000)
    for (const bad of [Number.NaN, -1, 1.5, 600_001, '30000', null, undefined]) {
      expect(normalizeAwayGraceMs(bad)).toBe(DEFAULT_PIN_AWAY_GRACE_MS)
    }
    expect(normalizeAwayGraceMs(0)).toBe(0)
    expect(normalizeAwayGraceMs(600_000)).toBe(600_000)
  })

  test('options stay within range and format', () => {
    for (const o of PIN_AWAY_GRACE_OPTIONS) {
      expect(normalizeAwayGraceMs(o.ms)).toBe(o.ms)
    }
    expect(formatAwayGrace(30_000)).toBe('30 sec')
    expect(formatAwayGrace(0)).toBe('Immediately')
    expect(formatAwayGrace(45_000)).toBe('45 sec')
  })
})
