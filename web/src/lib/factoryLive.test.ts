import { describe, expect, test } from 'bun:test'
import type { FactoryFloorDetail, FactoryLedgerEntry, FactoryTeamBot } from './factoryApi'
import {
  ETA_ESTIMATING,
  aboutDuration,
  elapsedText,
  etaText,
  idleReason,
  nextSince,
  recentEvents,
  relativeTime,
  stageTrack,
  stepPlain,
  workingCards,
} from './factoryLive'
import { needsYouItems } from './factorySimple'

function detail(over: Partial<FactoryFloorDetail> = {}): FactoryFloorDetail {
  return {
    floor: {
      id: 'fl_t',
      slug: 't',
      name: 'T',
      idea: 'idea',
      isDevcon1: true,
      status: 'active',
      stage: 'build',
      settings: {},
    },
    team: [],
    spend: { tokens: 0, turns: 0 },
    spendCap: null,
    usageOverride: true,
    blocked: false,
    pendingGates: [],
    progress: { percentVerified: 0, eta: { range: null, confidence: 'unknown' } },
    ...over,
  }
}

const team: FactoryTeamBot[] = [
  { id: 'b_dev', name: 'Dev One', role: 'developer', avatar: 'D1', color: '#123456' },
  { id: 'b_qa', name: 'Quinn', role: 'qa_tester' },
  { id: 'b_fm', name: 'Floor Manager', role: 'floor_manager' },
]

describe('stageTrack', () => {
  test('earlier stages done, the Floor stage current, later ones next', () => {
    const steps = stageTrack('build')
    expect(steps).toHaveLength(11)
    expect(steps.slice(0, 5).every((s) => s.state === 'done')).toBe(true)
    expect(steps[5]).toEqual({ stage: 'build', label: 'Building', state: 'current' })
    expect(steps.slice(6).every((s) => s.state === 'next')).toBe(true)
  })

  test('a signed-off later stage is ticked; an unknown stage marks nothing current', () => {
    const steps = stageTrack('feasibility', [
      { stage: 'spec1', planWeight: 1, itemWeight: 1, percent: 100, status: 'done', signoff: null },
    ] as never)
    expect(steps[0]!.state).toBe('current')
    expect(steps[1]!.state).toBe('done')
    expect(stageTrack('nope').some((s) => s.state === 'current')).toBe(false)
  })
})

describe('etaText', () => {
  test('no data says it is still estimating, never "unknown"', () => {
    expect(etaText(undefined)).toBe(ETA_ESTIMATING)
    expect(etaText({ percentVerified: 0, eta: { range: null, confidence: 'unknown' } })).toBe(ETA_ESTIMATING)
  })

  test('uses the verified history rate once it moved', () => {
    const t0 = 1_000_000
    const text = etaText(
      {
        percentVerified: 50,
        eta: { range: null, confidence: 'unknown' },
        history: [
          { seq: 1, ts: t0, percent: 0 },
          { seq: 2, ts: t0 + 25 * 60_000, percent: 50 },
        ],
      },
      t0 + 25 * 60_000,
    )
    expect(text).toBe('about 25 min')
  })

  test('falls back to the server day range', () => {
    expect(etaText({ percentVerified: 10, eta: { minDays: 2, maxDays: 4, confidence: 'low' } })).toBe(
      'about 2–4 days · low',
    )
    expect(etaText({ percentVerified: 10, eta: { minDays: 0, maxDays: 0, confidence: 'high' } })).toBe(
      'under a day',
    )
  })

  test('aboutDuration rounds to min, hours, days', () => {
    expect(aboutDuration(10_000)).toBe('about 1 min')
    expect(aboutDuration(3 * 3_600_000)).toBe('about 3 h')
    expect(aboutDuration(3 * 86_400_000)).toBe('about 3 days')
  })
})

describe('relativeTime and elapsedText', () => {
  const now = 10 * 86_400_000
  test('relative times', () => {
    expect(relativeTime(now - 5_000, now)).toBe('just now')
    expect(relativeTime(now + 5_000, now)).toBe('just now')
    expect(relativeTime(now - 4 * 60_000, now)).toBe('4 min ago')
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3 h ago')
    expect(relativeTime(now - 86_400_000, now)).toBe('yesterday')
    expect(relativeTime(now - 5 * 86_400_000, now)).toBe('5 days ago')
  })

  test('elapsed', () => {
    expect(elapsedText(20_000)).toBe('under a minute')
    expect(elapsedText(4 * 60_000)).toBe('4 min')
    expect(elapsedText(80 * 60_000)).toBe('1 h 20 min')
    expect(elapsedText(120 * 60_000)).toBe('2 h')
  })
})

describe('stepPlain', () => {
  test('maps common steps to plain words', () => {
    expect(stepPlain('Running bun test src/lib/factoryLive.test.ts')).toBe('Running tests')
    expect(stepPlain('I am editing FloorView.tsx to add the track')).toBe('Editing FloorView.tsx')
    expect(stepPlain('Reading factory.css first')).toBe('Reading factory.css')
    expect(stepPlain('Running tsc --noEmit')).toBe('Checking types')
    expect(stepPlain('Committing the change and pushing')).toBe('Saving work to git')
    expect(stepPlain('')).toBe('Working')
    expect(stepPlain(undefined)).toBe('Working')
  })

  test('other text is shortened, not dropped', () => {
    expect(stepPlain('Thinking about the layout')).toBe('Thinking about the layout')
    const long = stepPlain('x'.repeat(100))
    expect(long.length).toBeLessThanOrEqual(58)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('workingCards and nextSince', () => {
  const now = 1_000_000
  test('only busy Floor bots, with face, role and plain step', () => {
    const activity = {
      b_dev: { working: true, preview: 'Editing FloorView.tsx', at: now - 120_000 },
      b_qa: { working: false, preview: 'done' },
      other: { working: true },
    }
    const cards = workingCards(team, activity, {}, now)
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({
      id: 'b_dev',
      name: 'Dev One',
      role: 'Developer',
      avatar: 'D1',
      color: '#123456',
      doing: 'Editing FloorView.tsx',
      since: now - 120_000,
    })
  })

  test('a room run says where; missing face falls back to an initial and grey', () => {
    const cards = workingCards(team, { b_qa: { working: true, where: 'QA room', preview: 'bun test' } }, {}, now)
    expect(cards[0]!.doing).toBe('In QA room: Running tests')
    expect(cards[0]!.avatar).toBe('Q')
    expect(cards[0]!.color).toBe('#64748b')
    expect(cards[0]!.since).toBe(now)
  })

  test('since keeps the first sighting and drops stopped bots', () => {
    const first = nextSince({}, { a: { working: true, at: now - 1000 }, b: { working: false } }, now)
    expect(first).toEqual({ a: now - 1000 })
    const later = nextSince(first, { a: { working: true, at: now + 50 } }, now + 5000)
    expect(later).toEqual({ a: now - 1000 })
    expect(nextSince(later, { a: { working: false } }, now + 9000)).toEqual({})
  })
})

describe('idleReason', () => {
  test('paused offers Resume', () => {
    const d = detail({ paused: true })
    expect(idleReason(d, needsYouItems(d))).toMatchObject({ action: 'resume', button: 'Resume' })
    expect(idleReason(d, []).text.startsWith('Paused')).toBe(true)
  })

  test('archived offers Restore', () => {
    const d = detail()
    d.floor.status = 'archived'
    expect(idleReason(d, []).action).toBe('restore')
  })

  test('a waiting gate says what to approve', () => {
    const d = detail({
      pendingGates: [
        { kind: 'dan_gate', gate: 'brief', stage: 'feasibility', asks: 'a', expiresAt: null, expiryNote: '' },
      ],
    })
    const why = idleReason(d, needsYouItems(d))
    expect(why.text).toBe('Waiting on you: approve the brief')
    expect(why.action).toBe('dan_gate')
    expect(why.item?.gate).toBe('brief')
  })

  test('blocked, queued, and between steps', () => {
    expect(idleReason(detail({ blocked: true }), []).action).toBe('advanced')
    expect(idleReason(detail(), [], 'Notes').text).toBe("Queued: starts when Notes's current job finishes")
    expect(idleReason(detail(), []).action).toBe('refresh')
  })
})

describe('recentEvents', () => {
  const entry = (seq: number, over: Partial<FactoryLedgerEntry> = {}): FactoryLedgerEntry => ({
    id: `e${seq}`,
    seq,
    ts: seq * 1000,
    kind: 'claim',
    actor: { type: 'bot', id: 'b_dev', role: 'developer' },
    evidence: [],
    claim: `step ${seq}`,
    ...over,
  })

  test('newest five first, with the bot face when it is on the team', () => {
    const events = recentEvents([1, 2, 3, 4, 5, 6, 7].map((n) => entry(n)), team)
    expect(events.map((e) => e.id)).toEqual(['e7', 'e6', 'e5', 'e4', 'e3'])
    expect(events[0]).toMatchObject({ label: 'Claim: step 7', who: 'Dev One', ts: 7000 })
    expect(events[0]!.bot?.id).toBe('b_dev')
  })

  test('humans read as You; unknown bots by role', () => {
    const events = recentEvents(
      [
        entry(1, { kind: 'signoff', claim: '', actor: { type: 'human', id: 'dan' } }),
        entry(2, { actor: { type: 'bot', id: 'gone', role: 'qa_manager' } }),
      ],
      team,
    )
    expect(events[0]).toMatchObject({ who: 'QA manager', bot: null })
    expect(events[1]).toMatchObject({ who: 'You', label: 'Sign-off' })
  })
})
