import { describe, expect, test } from 'bun:test'
import { formatDuration, runningCount, sortWorkers, workerStatusLabel, type WorkerRow } from './botWorkersView'

const w = (p: Partial<WorkerRow>): WorkerRow => ({
  id: 'w', botId: 'a', title: 't', prompt: 'p', status: 'running', createdBy: 'bot', startedAt: 0, ...p,
})

describe('bot workers view', () => {
  test('durations and labels', () => {
    expect(formatDuration(5_000)).toBe('5s')
    expect(formatDuration(125_000)).toBe('2m 5s')
    expect(formatDuration(3_725_000)).toBe('1h 2m')
    expect(workerStatusLabel(w({}), 30_000)).toBe('Running · 30s')
    expect(workerStatusLabel(w({ status: 'done', endedAt: 61_000, woke: true }))).toBe('Done in 1m 1s · reported back')
    expect(workerStatusLabel(w({ status: 'cancelled', endedAt: 2_000 }))).toBe('Cancelled after 2s')
    expect(workerStatusLabel(w({ status: 'error', endedAt: 2_000 }))).toBe('Stopped with an error after 2s')
  })
  test('running first, then newest finished; counts per bot', () => {
    const rows = [
      w({ id: 'd1', status: 'done', startedAt: 1 }),
      w({ id: 'r2', startedAt: 5, botId: 'b' }),
      w({ id: 'd2', status: 'error', startedAt: 9 }),
      w({ id: 'r1', startedAt: 2 }),
    ]
    expect(sortWorkers(rows).map((r) => r.id)).toEqual(['r1', 'r2', 'd2', 'd1'])
    expect(runningCount(rows)).toBe(2)
    expect(runningCount(rows, 'b')).toBe(1)
  })
})
