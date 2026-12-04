/** 1.26 — pure helpers for the bot Workers view (unit-tested). */

export type WorkerRow = {
  id: string
  botId: string
  title: string
  prompt: string
  status: 'running' | 'done' | 'error' | 'cancelled'
  createdBy: 'bot' | 'operator'
  startedAt: number
  endedAt?: number
  error?: string
  summary?: string
  woke?: boolean
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

export function workerStatusLabel(w: WorkerRow, now = Date.now()): string {
  const took = formatDuration((w.endedAt ?? now) - w.startedAt)
  switch (w.status) {
    case 'running':
      return `Running · ${took}`
    case 'done':
      return `Done in ${took}${w.woke ? ' · reported back' : ''}`
    case 'error':
      return `Stopped with an error after ${took}`
    case 'cancelled':
      return `Cancelled after ${took}`
  }
}

/** Running first (oldest first), then finished (newest first). */
export function sortWorkers(rows: WorkerRow[]): WorkerRow[] {
  const running = rows.filter((w) => w.status === 'running').sort((a, b) => a.startedAt - b.startedAt)
  const done = rows.filter((w) => w.status !== 'running').sort((a, b) => b.startedAt - a.startedAt)
  return [...running, ...done]
}

export function runningCount(rows: WorkerRow[], botId?: string): number {
  return rows.filter((w) => w.status === 'running' && (!botId || w.botId === botId)).length
}
