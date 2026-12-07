import { describe, expect, test } from 'bun:test'
import {
  canAddFactoryBot,
  devcon1CreateFlag,
  devcon1SwitchLocked,
  etaLabel,
  filterFactoryTargets,
  stageLabel,
} from './factoryView'

describe('factory view helpers', () => {
  test('DevCon1 switch locks on a DevCon1 instance and never sends false', () => {
    expect(devcon1SwitchLocked(true)).toBe(true)
    expect(devcon1SwitchLocked(false)).toBe(false)
    expect(devcon1CreateFlag(true, false)).toEqual({ isDevcon1: true })
    expect(devcon1CreateFlag(false, true)).toEqual({ isDevcon1: true })
    expect(devcon1CreateFlag(false, false)).toEqual({ isDevcon1: false })
  })

  test('the add-bot control stops at 12, counting the hidden manager', () => {
    expect(canAddFactoryBot(1)).toBe(true)
    expect(canAddFactoryBot(11)).toBe(true)
    expect(canAddFactoryBot(12)).toBe(false)
    expect(canAddFactoryBot(13)).toBe(false)
  })

  test('Home Base is not offered as a Floor target', () => {
    const rows = filterFactoryTargets([
      { id: 'homebase', name: 'Home Base' },
      { id: 'home_base', name: 'Other' },
      { id: 'app', name: 'Home_Base' },
      { id: 'notes', name: 'Notes' },
    ])
    expect(rows.map((r) => r.id)).toEqual(['notes'])
  })

  test('ETA label is a range or unknown, never a date', () => {
    expect(etaLabel({ range: null, confidence: 'unknown' })).toBe('unknown')
    const label = etaLabel({ minDays: 2, maxDays: 5, confidence: 'low' })
    expect(label).toBe('2–5 days · low')
    expect(label).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(stageLabel('build')).toBe('BUILD (6 of 11)')
  })
})
