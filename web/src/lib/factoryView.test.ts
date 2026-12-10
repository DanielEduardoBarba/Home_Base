import { describe, expect, test } from 'bun:test'
import {
  addableFactoryRoles,
  FACTORY_FLOW,
  canAddFactoryBot,
  defaultsBlurb,
  devcon1CreateFlag,
  devcon1SwitchLocked,
  etaLabel,
  filterFactoryTargets,
  floorTargetOptions,
  nameAlreadyHasRole,
  roleLabel,
  spendCapFromInput,
  stageCountLabel,
  stageLabel,
  stageTitle,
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

  test('New Floor hides a cached workspace list until the dialog load finishes', () => {
    const cached = [
      { id: 'myapp', name: 'My App' },
      { id: 'homebase', name: 'Home Base' },
    ]
    const before = floorTargetOptions(cached, { ready: false, projects: null })
    expect(before.ready).toBe(false)
    expect(before.rows).toEqual([])

    const after = floorTargetOptions(cached, {
      ready: true,
      projects: [...cached, { id: 'notes-1', name: 'Notes' }],
    })
    expect(after.ready).toBe(true)
    expect(after.rows.map((row) => row.name)).toEqual(['My App', 'Notes'])

    const failed = floorTargetOptions(cached, { ready: true, projects: null })
    expect(failed.rows.map((row) => row.name)).toEqual(['My App'])
  })

  test('internal fm- and fx- workspaces are hidden from the New Floor target list', () => {
    const rows = filterFactoryTargets([
      { id: 'fm-notes', name: 'Floor Manager' },
      { id: 'fx-notes-developer', name: 'Developer' },
      { id: 'notes', name: 'fm-shadow' },
      { id: 'app', name: 'fx-helper' },
      { id: 'notes-app', name: 'Notes' },
    ])
    expect(rows.map((r) => r.id)).toEqual(['notes-app'])
  })

  test('ETA label is a range or unknown, never a date', () => {
    expect(etaLabel({ range: null, confidence: 'unknown' })).toBe('unknown')
    const label = etaLabel({ minDays: 2, maxDays: 5, confidence: 'low' })
    expect(label).toBe('2–5 days · low')
    expect(label).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(etaLabel({ minDays: 0, maxDays: 0, confidence: 'low' })).toBe('under one day')
    expect(etaLabel({ minDays: 0, maxDays: 0.4, confidence: 'medium' })).toBe('under one day')
    expect(stageLabel('build')).toBe('BUILD (6 of 11)')
    expect(stageTitle('ui_judge')).toBe('UI judge')
    expect(stageCountLabel('build')).toBe('6 of 11')
    expect(roleLabel('floor_manager')).toBe('Floor Manager')
    expect(roleLabel('qa_tester')).toBe('QA tester')
    expect(roleLabel('code_quality')).toBe('Code Quality')
    const build = FACTORY_FLOW.find((row) => row.stage === 'build')
    expect(build?.roles).toContain('code_quality')
    expect(build?.roles).toContain('qa_tester')
    expect(addableFactoryRoles(['code_quality'])).not.toContain('code_quality')
    expect(nameAlreadyHasRole('Floor Manager · Notes app', 'Floor Manager')).toBe(true)
    expect(nameAlreadyHasRole('developer', 'Developer')).toBe(true)
    expect(nameAlreadyHasRole('Dev 1', 'Developer')).toBe(false)
  })

  test('ETA never reads 0–0 days', () => {
    expect(etaLabel({ minDays: 0, maxDays: 0, confidence: 'high' })).toBe('under one day')
    expect(etaLabel({ minDays: 0, maxDays: 0, confidence: 'low' })).not.toContain('0–0')
    expect(etaLabel({ range: null, confidence: 'unknown' })).toBe('unknown')
  })

  test('DevCon1 copy names the defaults, and a blank spend cap is display-only', () => {
    expect(defaultsBlurb(true)).toMatch(/Diamond 2/)
    expect(defaultsBlurb(true)).toMatch(/Spend without asking/)
    expect(defaultsBlurb(false)).toMatch(/product defaults/)
    expect(defaultsBlurb(true, true)).toMatch(/Locked on/)
    expect(spendCapFromInput('')).toEqual({ ok: true })
    expect(spendCapFromInput('25')).toEqual({ ok: true, spendCap: { value: 25 } })
    expect(spendCapFromInput('soon').ok).toBe(false)
    expect(addableFactoryRoles(['floor_manager', 'spec_writer'])).not.toContain('spec_writer')
    expect(addableFactoryRoles(['developer'])).toContain('developer')
  })
})
