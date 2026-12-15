import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'
import {
  PHASE1_LIMIT_NOTE,
  PHASE1_LOCKED_OFF,
  SETTING_ROWS,
  buildSignoffBody,
  devcon1FlagChange,
  displayedPercent,
  etaIsRange,
  etaLabel,
  formatStoredPercent,
  latestDropBanner,
  ledgerKindLabel,
  ledgerRowView,
  ledgerShowsNote,
  ledgerTimeLabel,
  stageProgressDetail,
  numberSettingValue,
  scopeChip,
  settingChangeNeedsHold,
  settingsPatchBody,
  settingsSurface,
  sparklinePoints,
  spendCapDisplay,
} from './factoryProgress'

describe('factory progress view helpers', () => {
  test('percent is the stored server figure, not a claim', () => {
    expect(formatStoredPercent(40)).toBe('40%')
    expect(displayedPercent(40)).toBe(40)
    expect(formatStoredPercent(Number.NaN)).toBe('0%')
  })

  test('a drop banner shows the stored reason', () => {
    expect(latestDropBanner([])).toBeNull()
    const banner = latestDropBanner([
      { stage: 'build', reason: 'API regression', delta: -40 },
    ])
    expect(banner?.reason).toBe('API regression')
    expect(banner?.text).toContain('API regression')
    expect(banner?.text).toContain('build')
  })

  test('ETA label is a range with confidence, or unknown, never a date', () => {
    expect(etaLabel({ range: null, confidence: 'unknown' })).toBe('unknown')
    const label = etaLabel({ minDays: 2, maxDays: 5, confidence: 'low' })
    expect(label).toBe('2–5 days · low')
    expect(label).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(etaIsRange({ minDays: 1, maxDays: 3, confidence: 'medium' })).toBe(true)
    expect(etaIsRange({ range: null, confidence: 'unknown' })).toBe(true)
  })

  test('restricted toggles need a hold only on a DevCon1 Floor', () => {
    expect(settingChangeNeedsHold(true, 'spendWithoutAsking', true)).toBe(true)
    expect(settingChangeNeedsHold(true, 'autoMergeDevelopmentMain', false)).toBe(true)
    expect(settingChangeNeedsHold(true, 'diamond2Required', false)).toBe(true)
    expect(settingChangeNeedsHold(true, 'diamond2Required', true)).toBe(false)
    expect(settingChangeNeedsHold(false, 'spendWithoutAsking', true)).toBe(false)
    expect(settingChangeNeedsHold(true, 'autoCreateBots', false)).toBe(false)
  })

  test('the DevCon1 Floor flag stays on when the instance locks it', () => {
    expect(devcon1FlagChange(true, false).ok).toBe(false)
    expect(devcon1FlagChange(true, true)).toEqual({ ok: true, isDevcon1: true })
    expect(devcon1FlagChange(false, false)).toEqual({ ok: true, isDevcon1: false })
    const locked = settingsPatchBody({ key: 'isDevcon1', value: true })
    expect(locked).toEqual({ isDevcon1: true })
    expect(locked).not.toHaveProperty('confirmRestricted')
    const held = settingsPatchBody({
      key: 'newPaidAccounts',
      value: true,
      confirmRestricted: true,
    })
    expect(held.confirmRestricted).toBe(true)
    const off = settingsPatchBody({ key: 'autoMergeDevelopmentGrok', value: false })
    expect(off).not.toHaveProperty('confirmAutoMergeDevelopmentGrok')
    const on = settingsPatchBody({
      key: 'autoMergeDevelopmentGrok',
      value: true,
      confirmAutoMergeDevelopmentGrok: true,
    })
    expect(on.confirmAutoMergeDevelopmentGrok).toBe(true)
    expect(on.settings).toEqual({ autoMergeDevelopmentGrok: true })
    expect(PHASE1_LOCKED_OFF).toEqual([
      'autoMergeDevelopmentMain',
      'autoStoreSubmit',
      'spendWithoutAsking',
      'newPaidAccounts',
    ])
    expect(PHASE1_LIMIT_NOTE).toBe("Needs Dan's approval per action (phase 1 limit)")
  })

  test('scope chips follow the DevCon1 defaults', () => {
    expect(scopeChip('createSecrets', true)).toBe('test/staging only')
    expect(scopeChip('setupCredentials', true)).toBe('test/staging only')
    expect(scopeChip('autoDeployTest', true)).toBe('test/staging only')
    expect(scopeChip('createSecrets', false)).toBeNull()
    expect(scopeChip('vaultAccountLookup', false)).toBe('free/test accounts only')
    expect(scopeChip('browserAccountCreation', true)).toBe('free/test accounts only')
  })

  test('a sign-off without a QA or Ops report is refused', () => {
    const missing = buildSignoffBody({
      stage: 'qa',
      itemId: '',
      role: 'qa',
      verdict: 'pass',
      reportRef: '   ',
      reason: '',
    })
    expect(missing.ok).toBe(false)
    const fail = buildSignoffBody({
      stage: 'build',
      itemId: '',
      role: 'ops',
      verdict: 'fail',
      reportRef: 'reports/ops.txt',
      reason: '',
    })
    expect(fail.ok).toBe(false)
    const ok = buildSignoffBody({
      stage: 'qa',
      itemId: 'pi_1',
      role: 'qa',
      verdict: 'reopen',
      reportRef: 'reports/qa.txt',
      reason: 'needs another pass',
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.body.evidence[0]).toEqual({
      type: 'report',
      kind: 'qa_report',
      ref: 'reports/qa.txt',
    })
    expect(ok.body).not.toHaveProperty('actor')
    expect(JSON.stringify(ok.body)).not.toContain('"actor"')
  })

  test('a spend cap is display only and does not block', () => {
    const cap = spendCapDisplay({ value: 1 }, 999)
    expect(cap?.over).toBe(true)
    expect(cap?.blocksFloor).toBe(false)
    expect(cap?.refusesWrite).toBe(false)
    expect(cap?.text).toContain('display only')
    expect(spendCapDisplay(null, 10)).toBeNull()
  })

  test('ledger rows name the actor, time, and evidence refs', () => {
    const row = ledgerRowView({
      actor: { type: 'human', id: 'dan', role: 'qa' },
      ts: Date.parse('2026-12-06T15:00:00.000Z'),
      kind: 'signoff',
      stage: 'qa',
      evidence: [{ type: 'report', kind: 'qa_report', ref: 'reports/qa.txt' }],
    })
    expect(row.actor).toContain('human')
    expect(row.actor).toContain('dan')
    expect(row.time).toBe('2026-12-06T15:00:00.000Z')
    expect(row.evidence).toEqual(['report:qa_report:reports/qa.txt'])
    expect(ledgerKindLabel('item_reopened')).toBe('Criterion reopened')
    expect(ledgerTimeLabel(Date.parse('2026-12-06T15:04:00.000Z'))).toBe('2026-12-06 15:04 UTC')
    expect(stageProgressDetail({ percent: 0, status: 'done', itemWeight: 0 })).toBe(
      'Done · no criteria on this stage',
    )
    expect(stageProgressDetail({ percent: 50, status: 'in_progress', itemWeight: 2 })).toBe(
      '50% of criteria · in progress',
    )
  })

  test('a fail reason stored on the item and the sign-off is shown once', () => {
    const pair = [
      { kind: 'item_failed', evidenceNote: 'Layout still overflows' },
      { kind: 'signoff', evidenceNote: 'Layout still overflows' },
    ]
    expect(ledgerShowsNote(pair, 0)).toBe(true)
    expect(ledgerShowsNote(pair, 1)).toBe(false)
    expect(ledgerShowsNote([pair[1]!], 0)).toBe(true)
    const reopen = [
      { kind: 'signoff', evidenceNote: 'Needs another pass' },
      { kind: 'item_reopened', evidenceNote: 'Needs another pass' },
    ]
    expect(ledgerShowsNote(reopen, 0)).toBe(false)
    expect(ledgerShowsNote(reopen, 1)).toBe(true)
    expect(
      ledgerShowsNote(
        [
          { kind: 'signoff', evidenceNote: 'qa pass' },
          { kind: 'item_verified', evidenceNote: 'qa pass' },
        ],
        0,
      ),
    ).toBe(true)
  })

  test('settings use a sheet at 390 and a popover at 1280', () => {
    expect(settingsSurface(390)).toBe('sheet')
    expect(settingsSurface(1279)).toBe('sheet')
    expect(settingsSurface(1280)).toBe('popover')
    expect(numberSettingValue('auditorRetries', '11').ok).toBe(false)
    expect(numberSettingValue('recursiveMaxRounds', '3')).toEqual({ ok: true, value: 3 })
  })

  test('the release plan flag is listed off until a human turns it on', () => {
    const row = SETTING_ROWS.find((item) => item.key === 'phase4Enabled')
    expect(row?.group).toBe('Merge and release')
    expect(row?.risk.toLowerCase()).toContain('off')
    expect(settingChangeNeedsHold(true, 'phase4Enabled', true)).toBe(false)
  })

  test('the sparkline uses stored history percents only', () => {
    expect(sparklinePoints([])).toBeNull()
    const line = sparklinePoints([{ percent: 0 }, { percent: 40 }, { percent: 0 }])
    expect(line).toBe('0,100 50,60 100,100')
  })

  test('the Floor list is not capped near 380px on phones', () => {
    const css = readFileSync(new URL('../app/factory.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.hb-factory-list\s*\{[^}]*max-height:\s*none/)
    expect(css).not.toMatch(/\.hb-factory-list\s*\{[^}]*min\(24rem,\s*45vh\)/)
  })

  test('layout CSS scrolls the ledger and does not overflow the page', () => {
    const css = readFileSync(new URL('../app/factory.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.hb-factory-page\s*\{[^}]*overflow-x:\s*hidden/)
    expect(css).toMatch(/\.hb-factory-ledger\s*\{[^}]*overflow-y:\s*auto/)
    expect(css).toMatch(/\.hb-factory-ledger\s*\{[^}]*max-height:\s*min\(24rem,\s*45vh\)/)
    expect(css).toMatch(/@media \(min-width: 940px\)\s*\{\s*\.hb-factory-floor-grid\s*\{[^}]*grid-template-columns:\s*minmax\([^)]+\)\s+minmax\(/)
  })
})
