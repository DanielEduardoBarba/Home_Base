'use client'

import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import { HoldButton } from './HoldButton'
import type { CursorJobRow } from '../lib/types'
import { RecursiveChecklistPanel, RecursiveStatusStrip } from './RecursiveRunView'

type JobRow = CursorJobRow

function isActiveJob(j: JobRow) {
  return j.status === 'queued' || j.status === 'running'
}

function isPastJob(j: JobRow) {
  if (isActiveJob(j)) return false
  if (j.resolved) return Boolean(j.recursive || j.status === 'cancelled' || j.dismissedAt)
  return Boolean(j.dismissedAt)
}

function statusLabel(j: JobRow) {
  if (j.listLabel) return j.listLabel
  if (j.dismissedAt) return 'dismissed'
  if (j.status === 'cancelled') return 'abandoned'
  if (j.superseded) {
    const n = j.openItemCount ?? 0
    return n > 0 ? `superseded (${n} open item${n === 1 ? '' : 's'})` : 'superseded'
  }
  if (j.status === 'needs_you') return 'needs you'
  return j.status
}

function JobCard({
  j,
  projectId,
  busyId,
  onCancel,
  onDismiss,
  onChanged,
}: {
  j: JobRow
  projectId: string
  busyId: string
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
  onChanged: () => void
}) {
  return (
    <li className="border border-line/60 rounded-[var(--radius-control)] p-2.5 space-y-2 min-w-0">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 text-xs flex-wrap">
            <span className="hb-apps-run-pill" data-running={isActiveJob(j) ? '1' : undefined}>
              {statusLabel(j)}
            </span>
            {j.recursive && <span className="text-mute">recursive</span>}
            <span className="font-mono text-mute truncate">{j.id}</span>
          </div>
          <p className="text-sm text-fg line-clamp-2 break-words">{j.prompt || '(no prompt)'}</p>
        </div>
        {isActiveJob(j) ? (
          <HoldButton
            label={busyId === j.id ? '…' : 'Cancel'}
            holdLabel="Hold…"
            holdMs={1000}
            tone="danger"
            disabled={!!busyId}
            className="!min-h-9 !px-3 text-xs shrink-0"
            onConfirm={() => onCancel(j.id)}
          />
        ) : !j.dismissedAt ? (
          <button
            type="button"
            disabled={!!busyId}
            className="hb-btn hb-btn-ghost !min-h-9 !px-3 text-xs shrink-0"
            onClick={() => onDismiss(j.id)}
          >
            {busyId === j.id ? '…' : 'Dismiss'}
          </button>
        ) : null}
      </div>
      {j.recursive && (
        <>
          {isActiveJob(j) && (
            <RecursiveStatusStrip projectId={projectId} job={j} onChanged={onChanged} />
          )}
          <div className="max-h-56 sm:max-h-72 overflow-y-auto overscroll-contain min-w-0">
            <RecursiveChecklistPanel projectId={projectId} job={j} onChanged={onChanged} />
          </div>
        </>
      )}
    </li>
  )
}

export function CursorJobsPanel({
  projectId,
  onRefresh,
}: {
  projectId: string
  onRefresh?: () => void | Promise<void>
}) {
  const [jobs, setJobs] = useState<JobRow[]>([])
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const [msg, setMsg] = useState('')
  const [showPast, setShowPast] = useState(false)

  const load = useCallback(async () => {
    if (!projectId) return
    try {
      const res = await api.cursorJobs(projectId)
      setJobs(res.jobs || [])
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [projectId])

  useSceneRefresh(load)

  useEffect(() => {
    void load()
  }, [load])

  const active = jobs.filter(isActiveJob)
  const current = jobs
    .filter((j) => j.recursive && j.status === 'needs_you' && !isPastJob(j))
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
  const past = jobs
    .filter(isPastJob)
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
  const shownCurrent = [...active, ...current]

  useEffect(() => {
    if (!active.length) return
    const t = setInterval(() => void load(), 3000)
    return () => clearInterval(t)
  }, [active.length, load])

  async function cancel(jobId: string) {
    setBusyId(jobId)
    setMsg('')
    setError('')
    try {
      await api.cancelCursorJob(projectId, jobId)
      setMsg(`Cancelled job ${jobId}`)
      await load()
      await onRefresh?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId('')
    }
  }

  async function dismiss(jobId: string) {
    setBusyId(jobId)
    setMsg('')
    setError('')
    try {
      await api.dismissCursorJob(projectId, jobId)
      setMsg(`Dismissed job ${jobId}`)
      await load()
      await onRefresh?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId('')
    }
  }

  if (!shownCurrent.length && !past.length && !msg && !error) return null

  const cardProps = {
    projectId,
    busyId,
    onCancel: (id: string) => void cancel(id),
    onDismiss: (id: string) => void dismiss(id),
    onChanged: () => void load(),
  }

  return (
    <section className="hb-surface p-3.5 sm:p-4 space-y-3 min-w-0">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="hb-label mb-0">Cursor jobs</h2>
          <p className="text-[11px] text-mute mt-1 leading-relaxed">
            MCP / handoff jobs for this project. Cancel kills the agent run and releases the lock.
            Jobs whose commit already landed on the deployed build are under Past jobs.
          </p>
        </div>
        {past.length > 0 && (
          <button
            type="button"
            className="hb-btn hb-btn-ghost !min-h-9 !px-3 text-xs shrink-0"
            onClick={() => setShowPast((v) => !v)}
          >
            {showPast ? 'Hide past jobs' : `Past jobs (${past.length})`}
          </button>
        )}
      </div>

      {shownCurrent.length === 0 && !showPast ? (
        <p className="text-xs text-mute">
          {past.length > 0
            ? `No running jobs. ${past.length} past job${past.length === 1 ? '' : 's'} hidden.`
            : 'No running jobs.'}
        </p>
      ) : (
        <ul className="space-y-2 overflow-y-auto overscroll-contain max-h-[min(24rem,45vh)] sm:max-h-[min(32rem,55vh)] pr-0.5 -mr-0.5">
          {shownCurrent.map((j) => (
            <JobCard key={j.id} j={j} {...cardProps} />
          ))}
          {showPast && past.length > 0 && (
            <>
              <li className="list-none pt-1">
                <p className="hb-label mb-0">Past jobs</p>
              </li>
              {past.map((j) => (
                <JobCard key={j.id} j={j} {...cardProps} />
              ))}
            </>
          )}
        </ul>
      )}

      {(msg || error) && (
        <p className={`text-xs ${error ? 'text-danger' : 'text-mute'}`}>{error || msg}</p>
      )}
    </section>
  )
}
