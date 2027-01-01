'use client'

import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import { ConsoleIcon } from './ConsoleIcon'
import { HoldButton } from './HoldButton'
import type { CursorJobRow } from '../lib/types'
import { RecursiveChecklistPanel, RecursiveStatusStrip } from './RecursiveRunView'

type JobRow = CursorJobRow

function isActiveJob(j: JobRow) {
  return j.status === 'queued' || j.status === 'running'
}

function isDismissedJob(j: JobRow) {
  return !isActiveJob(j) && Boolean(j.dismissedAt)
}

function isPastJob(j: JobRow) {
  if (isActiveJob(j) || isDismissedJob(j)) return false
  if (j.resolved) return Boolean(j.recursive || j.status === 'cancelled')
  return false
}

function jobUsageText(u: NonNullable<JobRow['usage']>): string {
  const n = (v: number | null) => (typeof v === 'number' ? v.toLocaleString('en-US') : '—')
  const model = u.model ? `${u.model} · ` : ''
  const source = u.source ? `${u.source} · ` : ''
  return `${model}${source}${n(u.inputTokens)} in · ${n(u.outputTokens)} out · ${n(u.totalTokens)} total`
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
  onUndismiss,
  onChanged,
}: {
  j: JobRow
  projectId: string
  busyId: string
  onCancel: (id: string) => void
  onDismiss: (id: string) => void
  onUndismiss: (id: string) => void
  onChanged: () => void
}) {
  return (
    <li className="hb-work-job" data-status={j.status}>
      <div className="hb-work-job-head">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center gap-2 text-xs flex-wrap">
            <span className="hb-apps-run-pill" data-running={isActiveJob(j) ? '1' : undefined}>
              {statusLabel(j)}
            </span>
            {j.recursive && <span className="hb-tag">recursive</span>}
            <span className="font-mono text-mute truncate" title={j.id}>{j.id}</span>
          </div>
          <p className="text-sm text-text line-clamp-2 break-words" title={j.prompt}>{j.prompt || '(no prompt)'}</p>
          {j.usage ? (
            <p className="hb-work-telemetry" title={jobUsageText(j.usage)}>
              {jobUsageText(j.usage)}
              {j.overTokenCap && <span className="text-warn"> · over cap</span>}
            </p>
          ) : null}
          {isActiveJob(j) && (j.lastActivityAt || j.idleSeconds != null) ? (
            <p className={`hb-work-telemetry ${j.idleWarning ? 'text-warn' : ''}`}>
              {j.idleWarning ? 'Idle warning · ' : ''}
              Last activity{' '}
              {j.lastActivityAt ? new Date(j.lastActivityAt).toLocaleString() : 'unknown'}
              {j.idleSeconds != null ? ` · idle ${j.idleSeconds}s` : ''}
            </p>
          ) : null}
          {j.codeQuality ? (
            <p className="hb-work-telemetry">
              Code quality {j.codeQuality.ok ? 'pass' : j.codeQuality.reason}
            </p>
          ) : null}
          {j.status === 'needs_you' && j.codeQuality && j.codeQuality.slop.length > 0 ? (
            <button
              type="button"
              className="hb-btn hb-btn-ghost hb-work-compact"
              disabled={!!busyId}
              onClick={() => {
                void api
                  .acceptCodeQuality(
                    projectId,
                    j.id,
                    j.codeQuality?.slop.map((f) => f.id) || [],
                  )
                  .then(() => onChanged())
              }}
            >
              Accept slop findings
            </button>
          ) : null}
          {j.dismissedAt && j.dismissedBy ? (
            <p className="text-xs text-mute">Dismissed by {j.dismissedBy}</p>
          ) : null}
        </div>
        {isActiveJob(j) ? (
          <HoldButton
            label={busyId === j.id ? '…' : 'Cancel'}
            holdLabel="Hold…"
            holdMs={1000}
            tone="danger"
            disabled={!!busyId}
            className="hb-work-compact"
            onConfirm={() => onCancel(j.id)}
          />
        ) : isDismissedJob(j) ? (
          <button
            type="button"
            disabled={!!busyId}
            className="hb-btn hb-btn-ghost hb-work-compact"
            onClick={() => onUndismiss(j.id)}
          >
            {busyId === j.id ? '…' : 'Undismiss'}
          </button>
        ) : (
          <button
            type="button"
            disabled={!!busyId}
            className="hb-btn hb-btn-ghost hb-work-compact"
            onClick={() => onDismiss(j.id)}
          >
            {busyId === j.id ? '…' : 'Dismiss'}
          </button>
        )}
      </div>
      {j.recursive && (
        <>
          {isActiveJob(j) && (
            <RecursiveStatusStrip projectId={projectId} job={j} onChanged={onChanged} />
          )}
          <RecursiveChecklistPanel projectId={projectId} job={j} onChanged={onChanged} />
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
  const [showDismissed, setShowDismissed] = useState(false)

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
    .filter((j) => j.recursive && j.status === 'needs_you' && !isPastJob(j) && !isDismissedJob(j))
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
  const past = jobs
    .filter(isPastJob)
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
  const dismissed = jobs
    .filter(isDismissedJob)
    .sort((a, b) => (b.dismissedAt ?? b.finishedAt ?? b.startedAt) - (a.dismissedAt ?? a.finishedAt ?? a.startedAt))
  const shownCurrent = [...active, ...current]
  const showingList = shownCurrent.length > 0 || (showPast && past.length > 0) || (showDismissed && dismissed.length > 0)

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

  async function undismiss(jobId: string) {
    setBusyId(jobId)
    setMsg('')
    setError('')
    try {
      await api.undismissCursorJob(projectId, jobId)
      setMsg(`Undismissed job ${jobId}`)
      await load()
      await onRefresh?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId('')
    }
  }

  if (!shownCurrent.length && !past.length && !dismissed.length && !msg && !error) return null

  const cardProps = {
    projectId,
    busyId,
    onCancel: (id: string) => void cancel(id),
    onDismiss: (id: string) => void dismiss(id),
    onUndismiss: (id: string) => void undismiss(id),
    onChanged: () => void load(),
  }

  return (
    <section className="hb-surface hb-work-panel hb-work-jobs">
      <div className="hb-panel-head">
        <h2><ConsoleIcon name="ledger" />Cursor jobs</h2>
        <div className="hb-seg hb-work-history" role="group" aria-label="Job history">
          {past.length > 0 && (
            <button
              type="button"
              className="hb-seg-btn"
              aria-expanded={showPast}
              data-active={showPast}
              onClick={() => setShowPast((v) => !v)}
            >
              {showPast ? 'Hide past jobs' : `Past jobs (${past.length})`}
            </button>
          )}
          {dismissed.length > 0 && (
            <button
              type="button"
              className="hb-seg-btn"
              aria-expanded={showDismissed}
              data-active={showDismissed}
              onClick={() => setShowDismissed((v) => !v)}
            >
              {showDismissed ? 'Hide dismissed' : `Show dismissed (${dismissed.length})`}
            </button>
          )}
        </div>
      </div>
      <p className="text-xs text-mute leading-relaxed">
        MCP / handoff jobs for this project. Cancel kills the agent run and releases the lock.
        Jobs whose commit already landed on the deployed build are under Past jobs.
      </p>

      {!showingList ? (
        <p className="hb-work-telemetry">
          {past.length || dismissed.length
            ? `No running jobs.${past.length ? ` ${past.length} past job${past.length === 1 ? '' : 's'} hidden.` : ''}${
                dismissed.length ? ` ${dismissed.length} dismissed job${dismissed.length === 1 ? '' : 's'} hidden.` : ''
              }`
            : 'No running jobs.'}
        </p>
      ) : (
        <ul className="hb-work-job-list space-y-3">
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
          {showDismissed && dismissed.length > 0 && (
            <>
              <li className="list-none pt-1">
                <p className="hb-label mb-0">Dismissed</p>
              </li>
              {dismissed.map((j) => (
                <JobCard key={j.id} j={j} {...cardProps} />
              ))}
            </>
          )}
        </ul>
      )}

      {(msg || error) && (
        <p className={error ? 'hb-state-error' : 'hb-work-feedback'} role={error ? 'alert' : 'status'}>
          {error || msg}
        </p>
      )}
    </section>
  )
}
