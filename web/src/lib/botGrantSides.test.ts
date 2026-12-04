import { describe, expect, test } from 'bun:test'
import { crossSideWarning, isCrossSide } from './botGrantSides'

describe('botGrantSides', () => {
  test('cross-side only between DevCon1 and personal, both ways', () => {
    expect(isCrossSide('devcon1', 'personal')).toBe(true)
    expect(isCrossSide('personal', 'devcon1')).toBe(true)
    expect(isCrossSide('devcon1', 'devcon1')).toBe(false)
    expect(isCrossSide('unassigned', 'personal')).toBe(false)
    expect(isCrossSide(undefined, 'devcon1')).toBe(false)
  })
  test('warning names both bots and sides', () => {
    const w = crossSideWarning('Dev', 'devcon1', 'Home', 'personal')
    expect(w).toContain('Dev is a DevCon1 bot')
    expect(w).toContain('Home is a personal bot')
    expect(w).toContain('Allow it anyway?')
  })
})
