import { describe, expect, test } from 'bun:test'
import { initialRecursiveOn } from './chatTypes'

describe('Recursive toggle default', () => {
  test('fresh UI state is off when nothing is stored and the app-wide setting is missing', () => {
    expect(initialRecursiveOn({})).toBe(false)
    expect(initialRecursiveOn({ stored: null, legacyMode: null, globalDefault: null })).toBe(false)
    expect(initialRecursiveOn({ stored: null, legacyMode: 'agent', globalDefault: false })).toBe(false)
  })

  test('app-wide setting turns the toggle on only when the user has not chosen', () => {
    expect(initialRecursiveOn({ globalDefault: true })).toBe(true)
    expect(initialRecursiveOn({ stored: '0', globalDefault: true, legacyMode: 'recursive' })).toBe(false)
    expect(initialRecursiveOn({ stored: '1', globalDefault: false })).toBe(true)
  })

  test('a saved explicit on stays on', () => {
    expect(initialRecursiveOn({ stored: '1' })).toBe(true)
    expect(initialRecursiveOn({ legacyMode: 'recursive' })).toBe(true)
  })
})
