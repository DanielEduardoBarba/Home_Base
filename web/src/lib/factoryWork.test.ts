import { describe, expect, test } from 'bun:test'
import type { FactoryFloorDetail, FactoryWork } from './factoryApi'
import { idleReason } from './factoryLive'
import { floorStatus, needsYouItems } from './factorySimple'
import { filterFactoryTargets } from './factoryView'
import { pausedDetail } from '@/components/factory/FloorView'

function detail(work: FactoryWork['state'], stage = 'spec1'): FactoryFloorDetail {
  return {
    floor: { id: 'f', name: 'F', stage, status: 'active', settings: {} },
    work: { state: work, stage, ...(work === 'failed' ? { error: 'model exploded' } : {}) },
    pendingGates: [
      { kind: 'dan_gate', gate: 'spec', stage, asks: 'Approve the spec', expiresAt: null, expiryNote: '' },
    ],
    progress: { percentVerified: 0, eta: null },
  } as unknown as FactoryFloorDetail
}

const look = (d: FactoryFloorDetail) => {
  const needs = needsYouItems(d)
  return { needs: needs.length, head: floorStatus(d, needs.length).headline, idle: idleReason(d, needs) }
}

describe('a Floor says what is really happening', () => {
  test('never claims to be working when nothing runs', () => {
    const ready = look(detail('ready'))
    expect(ready.head).toBe('Not running')
    expect(ready.idle.action).toBe('start')
  })

  test('does not ask for approval before the step is written', () => {
    expect(look(detail('running')).needs).toBe(0)
    expect(look(detail('running')).head).toBe('Working')
    expect(look(detail('waiting_you')).needs).toBe(1)
    expect(look(detail('waiting_you')).idle.action).toBe('dan_gate')
  })

  test('the brief can be approved before anything runs', () => {
    expect(look(detail('ready', 'feasibility')).needs).toBe(1)
  })

  test('a failed step offers Retry and a missing folder offers a choice', () => {
    const failed = look(detail('failed'))
    expect(failed.head).toBe('Stopped')
    expect(failed.idle.button).toBe('Retry')
    expect(failed.idle.text).toContain('model exploded')
    expect(look(detail('no_workspace')).idle.action).toBe('workspace')
  })

  test('a finished step that stopped offers Continue and says why', () => {
    const d = detail('ready', 'build')
    d.work = { state: 'ready', stage: 'build', jobId: 'j', note: 'It used 5,000 tokens.' }
    expect(look(d).idle.button).toBe('Continue')
    expect(look(d).idle.text).toContain('5,000 tokens')
  })

  test('Pause does not claim a running step has stopped', () => {
    const d = { ...detail('running', 'build'), paused: true }
    expect(look(d).idle.text).toContain('still finishing')
    expect(pausedDetail(true)).toContain('still uses usage')
    expect(pausedDetail(false)).toContain('Nothing runs')
  })

  test('bot workspaces are not offered as a project folder', () => {
    const rows = filterFactoryTargets([{ id: 'hb-bot-manny', name: 'Manny' }, { id: 'app', name: 'App' }])
    expect(rows.map((r) => r.id)).toEqual(['app'])
  })
})
