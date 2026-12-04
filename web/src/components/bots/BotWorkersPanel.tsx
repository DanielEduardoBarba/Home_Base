'use client'

/**
 * 1.26 — Workers section of a bot's profile. Lists this bot's background
 * workers (status, report, cancel). "All bots" switches to the operator view
 * of every bot's workers, where any running worker can be stopped.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { runningCount, sortWorkers, workerStatusLabel, type WorkerRow } from '../../lib/botWorkersView'

export function BotWorkersPanel({
  botId,
  botNames = {},
}: {
  botId: string
  botNames?: Record<string, string>
}) {
  const [scope, setScope] = useState<'bot' | 'all'>('bot')
  const [rows, setRows] = useState<WorkerRow[]>([])
  const [caps, setCaps] = useState<{ perBot: number; total: number } | null>(null)
  const [open, setOpen] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const all = await api.botWorkersAll()
      setCaps(all.caps)
      setRows(scope === 'all' ? all.workers : all.workers.filter((w) => w.botId === botId))
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [botId, scope])

  useEffect(() => {
    void load()
  }, [load])

  // Refresh while anything is running.
  const live = runningCount(rows) > 0
  useEffect(() => {
    if (!live) return
    const id = window.setInterval(() => void load(), 5_000)
    return () => window.clearInterval(id)
  }, [live, load])

  const cancel = async (id: string) => {
    setBusy(true)
    try {
      await api.botWorkerCancel(id)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const sorted = sortWorkers(rows)

  return (
    <div className="hb-bots-connectors hb-bots-workers">
      <p className="hb-bots-empty-hint">
        Background workers are long tasks a bot hands off to its own run in its workspace. When one
        finishes, its report goes back to the bot&apos;s chat.
        {caps ? ` Limits right now: ${caps.perBot} per bot, ${caps.total} in total (set by the Settings dials).` : ''}
      </p>
      <div className="hb-bots-workers-scope" role="tablist" aria-label="Which workers">
        <button
          type="button"
          role="tab"
          aria-selected={scope === 'bot'}
          className={`hb-btn hb-btn-sm ${scope === 'bot' ? '' : 'hb-btn-ghost'}`}
          onClick={() => setScope('bot')}
        >
          This bot
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={scope === 'all'}
          className={`hb-btn hb-btn-sm ${scope === 'all' ? '' : 'hb-btn-ghost'}`}
          onClick={() => setScope('all')}
        >
          All bots
        </button>
        <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {error ? <p className="hb-bots-error" role="alert">{error}</p> : null}
      {sorted.length ? (
        <ul className="hb-bots-routine-list hb-bots-connector-list">
          {sorted.map((w) => (
            <li key={w.id} className="hb-bots-worker-row">
              <div className="hb-bots-connector-main">
                <strong>{w.title}</strong>
                <span className="hb-bots-row-label">
                  {scope === 'all' ? `${botNames[w.botId] || w.botId} · ` : ''}
                  {workerStatusLabel(w)}
                  {w.createdBy === 'operator' ? ' · started by you' : ''}
                </span>
                {w.error ? <span className="hb-bots-row-label hb-bots-connector-warn">{w.error}</span> : null}
                {open === w.id ? (
                  <div className="hb-bots-worker-detail">
                    <span className="hb-bots-row-label">Task</span>
                    <p>{w.prompt}</p>
                    {w.summary ? (
                      <>
                        <span className="hb-bots-row-label">Report</span>
                        <p>{w.summary}</p>
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div className="hb-bots-chat-head-actions hb-bots-worker-actions">
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost hb-btn-sm"
                  aria-expanded={open === w.id}
                  onClick={() => setOpen(open === w.id ? '' : w.id)}
                >
                  {open === w.id ? 'Hide' : 'Details'}
                </button>
                {w.status === 'running' ? (
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost hb-btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`Stop worker "${w.title}"?`)) void cancel(w.id)
                    }}
                  >
                    Stop
                  </button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="hb-bots-empty-hint">{scope === 'all' ? 'No workers yet.' : 'This bot has no workers yet.'}</p>
      )}
    </div>
  )
}
