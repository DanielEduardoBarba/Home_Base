import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FactoryFloorDetail, FactoryLedgerEntry } from './factoryApi'
import {
  FACTORY_MODE_KEY,
  advancedSettingKeys,
  builtSoFar,
  floorStatus,
  latestActivity,
  needsYouItems,
  readFactoryMode,
  stagePlain,
  writeFactoryMode,
} from './factorySimple'
import { FACTORY_STAGES } from './factoryView'

function detail(over: Partial<FactoryFloorDetail> = {}): FactoryFloorDetail {
  return {
    floor: {
      id: 'fl_t',
      slug: 't',
      name: 'T',
      idea: 'idea',
      isDevcon1: true,
      status: 'active',
      stage: 'feasibility',
      settings: {},
    },
    team: [],
    spend: { tokens: 0, turns: 0 },
    spendCap: null,
    blocked: false,
    usageStartGated: false,
    progress: { percentVerified: 0, eta: { range: null, confidence: 'unknown' } },
    ...over,
  }
}

function entry(seq: number, kind: string, claim?: string): FactoryLedgerEntry {
  return { id: `e${seq}`, seq, ts: 1000 + seq, kind, actor: { type: 'bot', id: 'b' }, evidence: [], claim }
}

describe('factory mode storage', () => {
  test('simple by default, advanced only when stored', () => {
    expect(FACTORY_MODE_KEY).toBe('hb-factory-mode')
    expect(readFactoryMode(null)).toBe('simple')
    expect(readFactoryMode({ getItem: () => 'nonsense' })).toBe('simple')
    expect(readFactoryMode({ getItem: () => 'advanced' })).toBe('advanced')
    expect(readFactoryMode({ getItem: () => { throw new Error('blocked') } })).toBe('simple')
  })

  test('write stores under the mode key and survives a throwing storage', () => {
    const saved: Record<string, string> = {}
    writeFactoryMode('advanced', { setItem: (k, v) => void (saved[k] = v) })
    expect(saved[FACTORY_MODE_KEY]).toBe('advanced')
    expect(() => writeFactoryMode('simple', { setItem: () => { throw new Error('quota') } })).not.toThrow()
  })
})

describe('needsYouItems', () => {
  test('maps server pending gates one card each, with no approve-all', () => {
    const items = needsYouItems(
      detail({
        pendingGates: [
          { kind: 'dan_gate', gate: 'brief', stage: 'feasibility', asks: 'Approve the brief.', expiresAt: null, expiryNote: 'No expiry.' },
          { kind: 'signoff', gate: 'diamond1', stage: 'diamond1', asks: 'Sign off.', expiresAt: null, expiryNote: 'No expiry.' },
          { kind: 'usage', gate: 'usage', stage: 'feasibility', asks: 'Usage high.', expiresAt: null, expiryNote: 'No expiry.' },
        ],
      }),
    )
    expect(items.map((i) => [i.id, i.action])).toEqual([
      ['dan_gate:brief', 'dan_gate'],
      ['signoff:diamond1', 'signoff'],
      ['usage', 'usage'],
    ])
    expect(items[0].title).toBe('Approve the brief')
    expect(items.every((i) => i.note === 'No expiry.')).toBe(true)
    expect(JSON.stringify(items).toLowerCase()).not.toContain('approve all')
  })

  test('older server without pendingGates still shows the usage ask when gated', () => {
    expect(needsYouItems(detail({ usageStartGated: undefined })).map((i) => i.id)).toEqual(['usage'])
    expect(needsYouItems(detail({ usageStartGated: true, usageOverride: true }))).toEqual([])
    expect(needsYouItems(detail({ usageStartGated: false }))).toEqual([])
  })

  test('ledger damage and code quality show without an approve button', () => {
    const items = needsYouItems(
      detail({
        needsYou: true,
        needsYouMessage: 'chain broken',
        codeQuality: { status: 'needs_you', reasons: ['lint failed'] },
      }),
    )
    expect(items.map((i) => [i.id, i.action])).toEqual([
      ['ledger', null],
      ['code_quality', null],
    ])
    expect(items[0].body).toBe('chain broken')
  })
})

describe('floorStatus', () => {
  test('headline order: archived, paused, blocked, waiting, working', () => {
    const base = detail()
    expect(floorStatus(base, 0).headline).toBe('Working')
    expect(floorStatus(base, 2).headline).toBe('Waiting for you (2)')
    expect(floorStatus(detail({ blocked: true }), 1).headline).toBe('Blocked')
    expect(floorStatus(detail({ blocked: true, paused: true }), 1).headline).toBe('Paused')
    const archived = detail()
    archived.floor.status = 'archived'
    expect(floorStatus({ ...archived, paused: true }, 0).headline).toBe('Archived')
  })

  test('line uses plain stage words, step count, percent and ETA', () => {
    expect(floorStatus(detail(), 0).line).toBe('Checking the idea (step 1 of 11) · 0% verified · ETA unknown')
  })

  test('every stage has a plain name', () => {
    for (const stage of FACTORY_STAGES) expect(stagePlain(stage)).not.toBe(stage)
  })
})

describe('builtSoFar and latestActivity', () => {
  test('counts verified checks, done stages, merges and deploys', () => {
    const built = builtSoFar(
      {
        percentVerified: 20,
        eta: { range: null, confidence: 'unknown' },
        items: [
          { id: 'a', stage: 'build', label: 'Login works', weight: 1, status: 'verified' },
          { id: 'b', stage: 'build', label: 'Open', weight: 1, status: 'open' },
        ],
        stages: [
          { stage: 'feasibility', planWeight: 1, itemWeight: 1, percent: 100, status: 'done', signoff: null },
          { stage: 'spec1', planWeight: 1, itemWeight: 1, percent: 0, status: 'in_progress', signoff: null },
        ],
      },
      [entry(1, 'merge'), entry(2, 'deploy'), entry(3, 'note')],
    )
    expect(built).toEqual({
      stagesDone: ['Checking the idea'],
      verified: ['Login works'],
      verifiedCount: 1,
      merges: 1,
      deploys: 1,
    })
  })

  test('latest activity is the highest seq, not the last array slot', () => {
    expect(latestActivity([])).toBeNull()
    expect(latestActivity([entry(5, 'merge', 'feat/x'), entry(2, 'note')])).toEqual({
      label: 'Merge: feat/x',
      ts: 1005,
    })
  })
})

describe('advanced settings coverage', () => {
  test('every server Floor setting key is reachable in the advanced screen', () => {
    const src = readFileSync(join(import.meta.dir, '../../../server/src/factory/settings.ts'), 'utf8')
    const block = (name: string) => {
      const m = src.match(new RegExp(`${name}[^=]*=\\s*(?:new Set<string>\\()?\\[([\\s\\S]*?)\\]`))
      expect(m).toBeTruthy()
      return [...m![1].matchAll(/"([A-Za-z0-9]+)"/g)].map((x) => x[1])
    }
    const serverKeys = new Set([...block('TOGGLE_KEYS'), ...block('KNOWN_SETTING_KEYS')])
    expect(serverKeys.size).toBeGreaterThan(25)
    const ui = new Set(advancedSettingKeys())
    const missing = [...serverKeys].filter((k) => !ui.has(k))
    expect(missing).toEqual([])
  })
})
