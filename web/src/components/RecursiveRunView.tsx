'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import type { CursorJobRow, RecursiveInfo, RecursiveItemInfo } from '../lib/types'
import { HoldButton } from './HoldButton'

/** Plain-language exit reasons (mirrors server REASON_TEXT; the server's plainReason wins when present). */
const REASON_FALLBACK: Record<string, string> = {
  max_rounds: 'The agent used all allowed rounds and some checks still fail.',
  stuck: 'The same check failed twice in a row, so we stopped instead of looping.',
  budget_exceeded: 'The job budget ran out before every check passed.',
  evidence_unavailable: 'A check could not be verified, so we cannot call it done.',
  manual_items_open: 'Everything we could run passed, but some items need a person to verify them.',
  scope_violation: 'Files were changed outside what was asked.',
  guard_blocked_needed_write: 'The reviewer needed to write something to verify an item, and the read-only guard refused.',
  worker_error: 'The agent failed before the work could be checked.',
  cancelled: 'The job was cancelled.',
  approval_timeout: 'Nobody approved the proposed checklist in time, so the job did not start.',
  interrupted: 'Home Base restarted while this job was running.',
}

export type ItemUiState = 'proposed' | 'pending' | 'running' | 'pass' | 'fail' | 'unverified' | 'manual'

export function itemUiState(item: RecursiveItemInfo, info: RecursiveInfo): ItemUiState {
  if (!info.locked) return 'proposed'
  if (item.verdict === 'pass') return 'pass'
  if (item.verdict === 'fail') return 'fail'
  if (item.verdict === 'unverifiable') return 'unverified'
  if (item.kind === 'MANUAL') return 'manual'
  return info.status === 'running' ? (info.roundsUsed > 0 ? 'running' : 'pending') : 'pending'
}

const STATE_LABEL: Record<ItemUiState, string> = {
  proposed: 'proposed',
  pending: 'pending',
  running: 'checking',
  pass: 'pass',
  fail: 'fail',
  unverified: 'unverified',
  manual: 'needs you',
}

const STATE_TONE: Record<ItemUiState, string> = {
  proposed: 'border-line text-mute',
  pending: 'border-line text-mute',
  running: 'border-accent/50 text-accent',
  pass: 'border-ok/40 text-ok',
  fail: 'border-danger/50 text-danger',
  unverified: 'border-amber/40 text-amber',
  manual: 'border-amber/40 text-amber',
}

export function StateBadge({ state }: { state: ItemUiState }) {
  return (
    <span
      className={`shrink-0 text-[10px] uppercase tracking-wide font-semibold border rounded px-1.5 py-0.5 ${STATE_TONE[state]}`}
    >
      {STATE_LABEL[state]}
    </span>
  )
}

/** Acceptance-criterion id kept on the checklist, round, and evidence rows. */
export function CriterionMark({ id }: { id?: string }) {
  if (!id) return null
  return (
    <span className="shrink-0 font-mono text-[10px] tracking-wide text-mute" data-testid="criterion-id">
      {id}
    </span>
  )
}

export function isRecursiveActive(job: CursorJobRow | undefined | null): boolean {
  if (!job?.recursive) return false
  return job.status === 'queued' || job.status === 'running'
}

function formatLeft(ms: number): string {
  if (ms <= 0) return 'now'
  const m = Math.round(ms / 60_000)
  if (m < 90) return `${Math.max(1, m)} min`
  const h = ms / 3_600_000
  return `${h >= 10 ? Math.round(h) : Math.round(h * 10) / 10} h`
}

/** One-line status: "Round 2/3 · Checking 4/6 · Budget 38%" + Stop. Replaces the text box while a job runs. */
export function RecursiveStatusStrip({
  projectId,
  job,
  onChanged,
}: {
  projectId: string
  job: CursorJobRow
  onChanged?: () => void
}) {
  const info = job.recursive!
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!info.awaitingApproval) return
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [info.awaitingApproval])

  const total = info.items.length
  const passed = info.items.filter((i) => i.verdict === 'pass').length
  let text: string
  if (info.awaitingApproval) {
    text = `Waiting for you to approve the checklist · expires in ${formatLeft(info.awaitingApproval.deadline - now)}`
  } else if (!info.locked) {
    text = 'Writing the checklist…'
  } else if (info.roundsUsed === 0) {
    text = `Starting · ${total} checks`
  } else {
    text = `Round ${info.roundsUsed}/${info.maxRounds} · Checking ${passed}/${total} · Budget ${info.budget.percent}%`
  }

  async function stop() {
    setBusy(true)
    try {
      await api.cancelCursorJob(projectId, job.id)
      onChanged?.()
    } catch {
      /* the next poll shows the real state */
    } finally {
      setBusy(false)
    }
  }

  const crossCheck = info.roundsUsed > 1
  return (
    <div
      className={`flex items-center justify-between gap-2 rounded-[var(--radius-control)] border px-3 py-2 ${
        crossCheck
          ? 'hb-chat-recursive-strip--cross'
          : 'border-accent/40 bg-accent/10'
      }`}
      role="status"
      aria-live="polite"
      data-testid="recursive-status-strip"
    >
      <span
        className={`text-xs font-semibold min-w-0 truncate ${
          crossCheck ? 'hb-chat-recursive-strip-label--cross' : 'text-accent'
        }`}
      >
        Recursive · {text}
      </span>
      <HoldButton
        label={busy ? '…' : 'Stop'}
        holdLabel="Hold…"
        holdMs={800}
        tone="danger"
        disabled={busy}
        className="!min-h-8 !px-3 text-xs shrink-0"
        onConfirm={() => void stop()}
      />
    </div>
  )
}

type Draft = { id?: string; text: string; kind: 'RUNNABLE' | 'MANUAL'; criterionId?: string }

function draftFromItem(i: { id: string; text: string; kind: string; criterionId?: string }): Draft {
  return {
    id: i.id,
    text: i.text,
    kind: i.kind === 'MANUAL' ? 'MANUAL' : 'RUNNABLE',
    ...(i.criterionId ? { criterionId: i.criterionId } : {}),
  }
}

function draftPayload(items: Draft[]) {
  return items.map((i) => ({
    id: i.id,
    text: i.text.trim(),
    kind: i.kind,
    ...(i.criterionId ? { criterionId: i.criterionId } : {}),
  }))
}

/** Approval control: edit (text, kind, add, remove, allowed paths), then Approve & lock. Scope item is fixed. */
function ApprovalControl({
  projectId,
  job,
  onChanged,
}: {
  projectId: string
  job: CursorJobRow
  onChanged?: () => void
}) {
  const info = job.recursive!
  const proposed = useMemo(
    () => info.items.filter((i) => !i.scopeGuard).map((i) => draftFromItem(i)),
    // Only re-seed when the proposed list itself changes (not on every poll).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(info.items.map((i) => [i.id, i.text, i.kind, i.criterionId]))],
  )
  const [items, setItems] = useState<Draft[]>(proposed)
  const [paths, setPaths] = useState(info.allowedPaths.join('\n'))
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  useEffect(() => {
    if (!dirty) setItems(proposed)
  }, [proposed, dirty])
  useEffect(() => {
    if (!dirty) setPaths(info.allowedPaths.join('\n'))
  }, [info.allowedPaths, dirty])

  const set = (next: Draft[]) => {
    setItems(next)
    setDirty(true)
  }
  const nonEmpty = items.filter((i) => i.text.trim())

  async function approve(edited: boolean) {
    setBusy(true)
    setErr('')
    try {
      await api.approveRecursiveChecklist(
        projectId,
        job.id,
        edited
          ? {
              items: draftPayload(nonEmpty),
              allowedPaths: paths
                .split(/[\n,]/)
                .map((p) => p.trim())
                .filter(Boolean),
            }
          : undefined,
      )
      setDirty(false)
      onChanged?.()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2" data-testid="recursive-approval">
      <p className="text-xs text-amber leading-snug rounded-[var(--radius-control)] border border-amber/40 bg-amber/10 px-2.5 py-2">
        This job is waiting for you. Review or edit the checklist, then approve — nothing runs until you do.
        {info.awaitingApproval
          ? ` If nobody approves it, the job stops as “needs you” in ${formatLeft(info.awaitingApproval.deadline - Date.now())}.`
          : ''}
      </p>
      <ul className="space-y-1.5">
        {items.map((it, idx) => (
          <li key={it.id ?? `new-${idx}`} className="flex flex-wrap items-start gap-1.5">
            <CriterionMark id={it.criterionId} />
            <textarea
              className="basis-full sm:basis-0 sm:flex-1 min-w-0 rounded-[var(--radius-control)] bg-panel-2 border border-line px-2 py-1.5 text-xs resize-y"
              rows={2}
              value={it.text}
              maxLength={300}
              aria-label={`Checklist item ${idx + 1}`}
              onChange={(e) => set(items.map((x, i) => (i === idx ? { ...x, text: e.target.value } : x)))}
            />
            <select
              className="hb-select py-1 text-[11px]"
              value={it.kind}
              aria-label={`Item ${idx + 1} kind`}
              title="RUNNABLE = the reviewer checks it; MANUAL = needs a person"
              onChange={(e) =>
                set(items.map((x, i) => (i === idx ? { ...x, kind: e.target.value === 'MANUAL' ? 'MANUAL' : 'RUNNABLE' } : x)))
              }
            >
              <option value="RUNNABLE">Runnable</option>
              <option value="MANUAL">Manual</option>
            </select>
            <button
              type="button"
              className="hb-btn hb-btn-ghost !min-h-8 !px-2 text-xs"
              aria-label={`Remove item ${idx + 1}`}
              onClick={() => set(items.filter((_, i) => i !== idx))}
            >
              ✕
            </button>
          </li>
        ))}
        <li className="flex items-center gap-2 rounded-[var(--radius-control)] border border-line/60 px-2 py-1.5 text-xs text-mute">
          <span className="shrink-0 text-[10px] uppercase tracking-wide font-semibold border border-line rounded px-1.5 py-0.5">fixed</span>
          <span>No files changed outside what was asked (always checked; cannot be removed)</span>
        </li>
      </ul>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="hb-btn hb-btn-ghost !min-h-8 text-xs"
          disabled={items.length >= 8}
          onClick={() => set([...items, { text: '', kind: 'RUNNABLE' }])}
        >
          + Add item
        </button>
        <span className="text-[11px] text-mute">{nonEmpty.length}/8 items (3 minimum — short lists are padded)</span>
      </div>
      <label className="block text-[11px] text-mute">
        Allowed paths (one per line; empty = taken from the prompt; if nothing can be derived, any non-protected change ends the job as “needs you”)
        <textarea
          className="mt-1 w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-2 py-1.5 text-xs font-mono"
          rows={2}
          value={paths}
          onChange={(e) => {
            setPaths(e.target.value)
            setDirty(true)
          }}
        />
      </label>
      {err && <p className="text-xs text-danger">{err}</p>}
      <div className="sticky bottom-0 z-10 -mx-2.5 -mb-1 flex flex-wrap gap-2 border-t border-line/60 bg-[var(--hb-panel)] px-2.5 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <button
          type="button"
          className="hb-btn hb-btn-primary !min-h-9 text-xs"
          disabled={busy || nonEmpty.length === 0}
          onClick={() => void approve(dirty)}
        >
          {busy ? '…' : dirty ? 'Approve edited checklist & lock' : 'Approve & lock'}
        </button>
        {dirty && (
          <button
            type="button"
            className="hb-btn hb-btn-ghost !min-h-9 text-xs"
            disabled={busy}
            onClick={() => {
              setDirty(false)
              setItems(proposed)
              setPaths(info.allowedPaths.join('\n'))
            }}
          >
            Reset edits
          </button>
        )}
      </div>
      <p className="text-[11px] text-mute">Once approved the checklist is locked for the whole job.</p>
    </div>
  )
}

/** After-exit editor (Edit checklist): same rules as before the lock; re-locks on save. Never runs anything. */
function EditFinishedChecklist({
  projectId,
  job,
  onDone,
}: {
  projectId: string
  job: CursorJobRow
  onDone: () => void
}) {
  const info = job.recursive!
  const [items, setItems] = useState<Draft[]>(() =>
    info.items.filter((i) => !i.scopeGuard).map((i) => draftFromItem(i)),
  )
  const [paths, setPaths] = useState(info.allowedPaths.join('\n'))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const nonEmpty = items.filter((i) => i.text.trim())

  async function save() {
    setBusy(true)
    setErr('')
    try {
      await api.editRecursiveChecklist(projectId, job.id, {
        items: draftPayload(nonEmpty),
        allowedPaths: paths
          .split(/[\n,]/)
          .map((p) => p.trim())
          .filter(Boolean),
      })
      onDone()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2 rounded-[var(--radius-control)] border border-line/60 p-2" data-testid="recursive-edit-checklist">
      <p className="text-[11px] text-mute leading-snug">
        Edit the checklist and re-lock it. Items you leave unchanged keep their result; changed or new items start as
        “unverified”. This does not run anything and cannot mark the job as passed — use Re-run check afterwards.
      </p>
      <ul className="space-y-1.5">
        {items.map((it, idx) => (
          <li key={it.id ?? `new-${idx}`} className="flex flex-wrap items-start gap-1.5">
            <CriterionMark id={it.criterionId} />
            <textarea
              className="basis-full sm:basis-0 sm:flex-1 min-w-0 rounded-[var(--radius-control)] bg-panel-2 border border-line px-2 py-1.5 text-xs resize-y"
              rows={2}
              value={it.text}
              maxLength={300}
              aria-label={`Checklist item ${idx + 1}`}
              onChange={(e) => setItems(items.map((x, i) => (i === idx ? { ...x, text: e.target.value } : x)))}
            />
            <select
              className="hb-select py-1 text-[11px]"
              value={it.kind}
              aria-label={`Item ${idx + 1} kind`}
              onChange={(e) =>
                setItems(items.map((x, i) => (i === idx ? { ...x, kind: e.target.value === 'MANUAL' ? 'MANUAL' : 'RUNNABLE' } : x)))
              }
            >
              <option value="RUNNABLE">Runnable</option>
              <option value="MANUAL">Manual</option>
            </select>
            <button
              type="button"
              className="hb-btn hb-btn-ghost !min-h-8 !px-2 text-xs"
              aria-label={`Remove item ${idx + 1}`}
              onClick={() => setItems(items.filter((_, i) => i !== idx))}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="hb-btn hb-btn-ghost !min-h-8 text-xs"
        disabled={items.length >= 8}
        onClick={() => setItems([...items, { text: '', kind: 'RUNNABLE' }])}
      >
        + Add item
      </button>
      <label className="block text-[11px] text-mute">
        Allowed paths (one per line; changing them resets the scope check to “unverified”)
        <textarea
          className="mt-1 w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-2 py-1.5 text-xs font-mono"
          rows={2}
          value={paths}
          onChange={(e) => setPaths(e.target.value)}
        />
      </label>
      {err && <p className="text-xs text-danger">{err}</p>}
      <div className="flex gap-2">
        <button type="button" className="hb-btn hb-btn-primary !min-h-9 text-xs" disabled={busy || nonEmpty.length === 0} onClick={() => void save()}>
          {busy ? '…' : 'Save & re-lock'}
        </button>
        <button type="button" className="hb-btn hb-btn-ghost !min-h-9 text-xs" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  )
}

/** Post-exit buttons (AC12): Re-run check / Force done / Edit checklist. Human-only, enabled by the server's `actions`. */
function PostExitActions({ projectId, job, onChanged }: { projectId: string; job: CursorJobRow; onChanged?: () => void }) {
  const info = job.recursive!
  const a = info.actions
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [err, setErr] = useState('')
  if (info.status !== 'needs_you' || !a) return null

  async function run(fn: () => Promise<unknown>) {
    setBusy(true)
    setErr('')
    try {
      await fn()
      onChanged?.()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2 space-y-2" data-testid="recursive-post-exit">
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="hb-btn hb-btn-primary !min-h-8 text-xs"
          disabled={busy || !a.recheck}
          title={
            a.recheck
              ? 'Runs the reviewer again on the same locked checklist. No new agent run.'
              : a.unavailableReason || 'Not available right now'
          }
          onClick={() => void run(() => api.recheckRecursive(projectId, job.id))}
        >
          Re-run check
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-ghost !min-h-8 text-xs"
          disabled={busy || !a.editChecklist}
          title={a.editChecklist ? 'Change the checks, then re-run' : 'Not available right now'}
          onClick={() => setEditing((v) => !v)}
        >
          {editing ? 'Close editor' : 'Edit checklist'}
        </button>
        <HoldButton
          label="Force done"
          holdLabel="Hold…"
          holdMs={1200}
          tone="warn"
          disabled={busy || !a.forceDone}
          title="Mark this job done by your own decision. It is recorded as forced and never shown as passed."
          className="!min-h-8 !px-3 text-xs"
          onConfirm={() => void run(() => api.forceDoneRecursive(projectId, job.id))}
        />
      </div>
      {err && <p className="text-xs text-danger">{err}</p>}
      {editing && a.editChecklist && (
        <EditFinishedChecklist
          projectId={projectId}
          job={job}
          onDone={() => {
            setEditing(false)
            onChanged?.()
          }}
        />
      )}
    </div>
  )
}

/** AC16: "Looks like a correction — save it as a check?" Offer only: nothing is saved until you choose. */
function CorrectionOffers({ projectId, job, onChanged }: { projectId: string; job: CursorJobRow; onChanged?: () => void }) {
  const info = job.recursive!
  const offers = info.offers ?? []
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  if (!offers.length && !msg) return null

  async function act(fn: () => Promise<unknown>, done: string) {
    setBusy(true)
    setMsg('')
    try {
      await fn()
      setMsg(done)
      onChanged?.()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2" data-testid="recursive-offers">
      {offers.map((o) => {
        const text = texts[o.id] ?? o.text
        return (
          <div key={o.id} className="rounded-[var(--radius-control)] border border-accent/40 bg-accent/5 px-2.5 py-2 space-y-1.5">
            <p className="text-xs text-fg font-semibold">
              {o.kind === 'repeat' ? 'You asked for this again.' : 'That looks like a correction.'} Save it as a check?
            </p>
            <p className="text-[11px] text-mute">Nothing is saved unless you choose below ({o.why}).</p>
            <textarea
              className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-2 py-1.5 text-xs resize-y"
              rows={2}
              maxLength={300}
              value={text}
              aria-label="Check text"
              onChange={(e) => setTexts({ ...texts, [o.id]: e.target.value })}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-primary !min-h-8 text-xs"
                disabled={busy || !text.trim()}
                title="Adds it to this project's standing checks, used for future jobs"
                onClick={() => void act(() => api.acceptRecursiveOffer(projectId, o.id, { target: 'profile', text }), 'Added to this project’s checks.')}
              >
                Add to project checks
              </button>
              {info.actions?.editChecklist && (
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost !min-h-8 text-xs"
                  disabled={busy || !text.trim()}
                  title="Adds it to this job's checklist (unverified until you re-run the check)"
                  onClick={() => void act(() => api.acceptRecursiveOffer(projectId, o.id, { target: 'checklist', text }), 'Added to this checklist. Use Re-run check.')}
                >
                  Add to this checklist
                </button>
              )}
              <button
                type="button"
                className="hb-btn hb-btn-ghost !min-h-8 text-xs"
                disabled={busy}
                onClick={() => void act(() => api.declineRecursiveOffer(projectId, o.id), 'OK, not saved.')}
              >
                No thanks
              </button>
            </div>
          </div>
        )
      })}
      {msg && <p className="text-[11px] text-mute">{msg}</p>}
    </div>
  )
}

/** Per-round collapsible block (loads the detailed report lazily). */
function RoundBlocks({ projectId, job }: { projectId: string; job: CursorJobRow }) {
  const [detail, setDetail] = useState<CursorJobRow | null>(null)
  const [open, setOpen] = useState(false)
  const rounds = (detail?.recursive ?? job.recursive)?.rounds
  const running = isRecursiveActive(job)

  const load = useCallback(async () => {
    try {
      const res = await api.cursorJob(projectId, job.id, true)
      setDetail(res.job)
    } catch {
      /* ignore */
    }
  }, [projectId, job.id])

  useEffect(() => {
    if (!open) return
    void load()
    if (!running) return
    const t = setInterval(() => void load(), 4000)
    return () => clearInterval(t)
  }, [open, running, load])

  if ((job.recursive?.roundsUsed ?? 0) === 0) return null
  const info = detail?.recursive ?? job.recursive!
  const textOf = (id: string) => info.items.find((i) => i.id === id)?.text || id
  return (
    <details className="text-xs" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-mute select-none">Rounds ({job.recursive!.roundsUsed})</summary>
      <div className="mt-1.5 space-y-1.5">
        {!rounds && <p className="text-mute">Loading…</p>}
        {rounds?.map((r) => {
          const failed = r.items.filter((i) => i.verdict === 'fail').length
          const passedN = r.items.filter((i) => i.verdict === 'pass').length
          const verdict = !r.scope.ok ? 'scope' : failed ? 'fail' : passedN ? 'pass' : 'open'
          return (
            <details key={r.round} className="border border-line/60 rounded-[var(--radius-control)] px-2 py-1.5">
              <summary className="cursor-pointer flex items-center gap-2 select-none">
                <span className="font-semibold">Round {r.round}</span>
                <span
                  className={`text-[10px] uppercase tracking-wide font-semibold border rounded px-1.5 py-0.5 ${
                    verdict === 'pass' ? STATE_TONE.pass : verdict === 'open' ? STATE_TONE.unverified : STATE_TONE.fail
                  }`}
                >
                  {verdict === 'scope' ? 'out of scope' : verdict}
                </span>
                <span className="text-mute">
                  {passedN} pass · {failed} fail · worker {Math.round(r.workerMs / 1000)}s
                </span>
              </summary>
              <ul className="mt-1.5 space-y-1">
                {r.items.map((i) => (
                  <li key={i.id} className="leading-snug" data-testid="round-item">
                    <span className="font-semibold">{i.verdict}</span>
                    {i.criterionId ? (
                      <>
                        {' '}
                        <CriterionMark id={i.criterionId} />
                      </>
                    ) : null}{' '}
                    — {textOf(i.id)}
                    {i.evidence ? (
                      <div className="text-mute whitespace-pre-wrap break-words" data-testid="round-evidence">
                        <CriterionMark id={i.criterionId} />
                        {i.criterionId ? ' ' : null}
                        {i.evidence}
                      </div>
                    ) : null}
                  </li>
                ))}
                {r.scope.offending.length > 0 && (
                  <li className="text-danger">Outside scope: {r.scope.offending.join(', ')}</li>
                )}
                {r.workerError && <li className="text-danger">Worker error: {r.workerError}</li>}
                {r.reviewerError && <li className="text-danger">Reviewer error: {r.reviewerError}</li>}
                {r.blockedAttempts > 0 && (
                  <li className="text-amber">
                    The reviewer tried {r.blockedAttempts} command(s) the read-only guard blocked.
                  </li>
                )}
              </ul>
            </details>
          )
        })}
      </div>
    </details>
  )
}

/** Live checklist (+ approval control, exit banner, round blocks) for one recursive job. */
function ChecklistItemVerify({
  projectId,
  jobId,
  item,
  onChanged,
}: {
  projectId: string
  jobId: string
  item: RecursiveItemInfo
  onChanged?: () => void
}) {
  const current = item.verification
  const [verdict, setVerdict] = useState<'done' | 'n/a' | 'open'>(current?.verdict || 'done')
  const [evidence, setEvidence] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    const note = evidence.trim()
    if (!note) {
      setError('Evidence is required')
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.verifyChecklistItem(projectId, jobId, { itemId: item.id, verdict, evidence: note })
      setEvidence('')
      onChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1.5 space-y-1" data-testid="checklist-item-verify">
      {current ? (
        <p className="text-[11px] text-mute leading-snug">
          Verified {current.verdict} by {current.verifiedBy} on{' '}
          {new Date(current.verifiedAt).toLocaleString()} — {current.evidence}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {(['done', 'n/a', 'open'] as const).map((v) => (
          <button
            key={v}
            type="button"
            disabled={busy}
            className={`hb-btn !min-h-8 !px-2 text-[11px] ${verdict === v ? 'hb-btn-ghost ring-1 ring-line' : 'hb-btn-ghost'}`}
            onClick={() => setVerdict(v)}
          >
            {v}
          </button>
        ))}
      </div>
      <label className="block space-y-0.5">
        <span className="text-[11px] text-mute">Evidence note (required)</span>
        <textarea
          value={evidence}
          onChange={(e) => setEvidence(e.target.value)}
          rows={2}
          disabled={busy}
          className="hb-input w-full !min-h-12 text-[11px]"
          placeholder="Why this item is done, n/a, or still open"
        />
      </label>
      <button
        type="button"
        disabled={busy}
        className="hb-btn hb-btn-ghost !min-h-8 !px-2 text-[11px]"
        onClick={() => void save()}
      >
        {busy ? '…' : 'Save verification'}
      </button>
      {error ? <p className="text-[11px] text-danger">{error}</p> : null}
    </div>
  )
}

export function RecursiveChecklistPanel({
  projectId,
  job,
  onChanged,
}: {
  projectId: string
  job: CursorJobRow
  onChanged?: () => void
}) {
  const info = job.recursive
  if (!info) return null
  const finished = info.status !== 'running'
  const reason = info.reason ? info.plainReason || REASON_FALLBACK[info.reason] || info.reason : ''
  const awaiting = !!info.awaitingApproval && !info.locked && !finished

  return (
    <div className="space-y-2.5" data-testid="recursive-panel">
      {finished && (
        <div
          role="status"
          data-testid="recursive-exit-banner"
          className={`rounded-[var(--radius-control)] border px-2.5 py-2 text-xs leading-snug ${
            info.status === 'pass' ? 'border-ok/40 bg-ok/10 text-ok' : 'border-amber/40 bg-amber/10 text-amber'
          }`}
        >
          <p className="font-semibold">
            {info.status === 'pass'
              ? 'Done — every check passed'
              : `${info.userForced ? 'Forced done (not verified)' : 'Needs you'}${info.reason ? ` · ${info.reason.replace(/_/g, ' ')}` : ''}`}
          </p>
          {info.status !== 'pass' && reason && <p className="mt-0.5">{reason}</p>}
          {info.status !== 'pass' && info.openItems.length > 0 && (
            <ul className="mt-1 list-disc pl-4">
              {info.openItems.slice(0, 6).map((o, i) => (
                <li key={i} className="break-words">
                  {o}
                </li>
              ))}
            </ul>
          )}
          {info.reason === 'approval_timeout' && (
            <p className="mt-1 font-semibold">The checklist was never approved, so nothing was changed. Send the prompt again to restart.</p>
          )}
          {info.userForced && (
            <p className="mt-1 font-semibold" data-testid="recursive-forced">
              Marked done by you on {new Date(info.userForced.at).toLocaleString()} — not verified by Recursive mode.
            </p>
          )}
          <PostExitActions projectId={projectId} job={job} onChanged={onChanged} />
        </div>
      )}
      <CorrectionOffers projectId={projectId} job={job} onChanged={onChanged} />

      {awaiting ? (
        <ApprovalControl projectId={projectId} job={job} onChanged={onChanged} />
      ) : (
        <ul className="space-y-1" aria-label="Checklist">
          {info.items.map((it) => {
            const st = itemUiState(it, info)
            return (
              <li key={it.id} className="rounded-[var(--radius-control)] border border-line/60 px-2 py-1.5">
                <div className="flex items-start gap-2">
                  <StateBadge state={st} />
                  <CriterionMark id={it.criterionId} />
                  <span className="text-xs text-fg break-words min-w-0">
                    {it.text}
                    {it.kind === 'MANUAL' ? <span className="text-mute"> · manual</span> : null}
                  </span>
                </div>
                {it.evidence && st !== 'pending' && st !== 'proposed' && (
                  <details className="mt-1 text-[11px] text-mute" data-testid="checklist-evidence">
                    <summary className="cursor-pointer select-none">Evidence</summary>
                    <p className="whitespace-pre-wrap break-words mt-0.5">
                      <CriterionMark id={it.criterionId} />
                      {it.criterionId ? ' ' : null}
                      {it.evidence}
                    </p>
                  </details>
                )}
                {finished && st !== 'pass' && (
                  <ChecklistItemVerify
                    projectId={projectId}
                    jobId={job.id}
                    item={it}
                    onChanged={onChanged}
                  />
                )}
              </li>
            )
          })}
          {info.locked && <li className="text-[11px] text-mute px-1">Checklist locked for this job.</li>}
        </ul>
      )}

      <RoundBlocks projectId={projectId} job={job} />
      {info.notes.length > 0 && (
        <details className="text-[11px] text-mute">
          <summary className="cursor-pointer select-none">Notes ({info.notes.length})</summary>
          <ul className="mt-1 list-disc pl-4 space-y-0.5">
            {info.notes.map((n, i) => (
              <li key={i} className="break-words">
                {n}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function recursiveChipText(job: CursorJobRow): string {
  const info = job.recursive
  if (!info) return 'Starting…'
  if (info.awaitingApproval && !info.locked) return 'Awaiting approval'
  if (info.status === 'pass') return 'Done · all passed'
  if (info.status === 'needs_you') {
    const reason = info.reason ? info.reason.replace(/_/g, ' ') : 'needs you'
    return `Needs you · ${reason}`
  }
  if (info.roundsUsed <= 0) return `Starting · ${info.items.length} checks`
  const passed = info.items.filter((i) => i.verdict === 'pass').length
  const total = info.items.length
  const cross = info.roundsUsed > 1
  return `${cross ? 'Cross-check · ' : ''}Round ${info.roundsUsed}/${info.maxRounds} · ${passed}/${total}`
}

/**
 * Chat-side wrapper: finds the newest recursive job for this chat and shows the
 * status strip + checklist inline in the message scroll (not the composer).
 * Collapses to a compact profile chip; expands for details; click-outside collapses.
 * Stays visible after recursion finishes (does not disappear).
 */
export function RecursiveChatRun({
  projectId,
  chatId,
  launchedAt,
  onActiveChange,
}: {
  projectId: string
  chatId: string
  launchedAt: number
  onActiveChange?: (active: boolean) => void
}) {
  const [job, setJob] = useState<CursorJobRow | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [expanded, setExpanded] = useState(true)
  const rootRef = useRef<HTMLElement | null>(null)
  const userToggled = useRef(false)

  const load = useCallback(async () => {
    if (!projectId || !chatId) return
    try {
      const res = await api.cursorJobs(projectId)
      const mine = (res.jobs || [])
        .filter((j) => j.chatId === chatId && j.recursive)
        .sort((a, b) => b.startedAt - a.startedAt)[0]
      setJob((mine as CursorJobRow | undefined) ?? null)
    } catch {
      /* keep the last view */
    }
  }, [projectId, chatId])

  const launching = launchedAt > 0 && now - launchedAt < 15_000 && !(job && job.startedAt >= launchedAt - 2000)
  const active = isRecursiveActive(job) || launching
  const awaiting = !!job?.recursive?.awaitingApproval && !job.recursive.locked && job.recursive.status === 'running'
  const crossCheck =
    !!job?.recursive && (job.recursive.roundsUsed > 1 || (job.recursive.roundsUsed === 1 && job.recursive.status === 'running' && job.recursive.items.some((i) => i.verdict === 'fail')))

  useEffect(() => {
    onActiveChange?.(active)
  }, [active, onActiveChange])

  // Auto-expand while running/awaiting; collapse when finished — unless the user toggled manually.
  useEffect(() => {
    if (userToggled.current) return
    setExpanded(active || awaiting)
  }, [active, awaiting, job?.id])

  useEffect(() => {
    userToggled.current = false
    setExpanded(true)
  }, [launchedAt, chatId])

  useEffect(() => {
    void load()
  }, [load, launchedAt])
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => {
      setNow(Date.now())
      void load()
    }, 2500)
    return () => clearInterval(t)
  }, [active, load])

  // A correction offer can appear after the job ended (you typed a follow-up): poll slowly for ~30 min after it ended.
  const recentlyFinished = !!job && !active && Date.now() - (job.finishedAt ?? 0) < 30 * 60_000
  useEffect(() => {
    if (!recentlyFinished) return
    const t = setInterval(() => void load(), 6000)
    return () => clearInterval(t)
  }, [recentlyFinished, load])

  // Click outside → collapse (keep approval / form focus inside).
  useEffect(() => {
    if (!expanded || !job) return
    const onPointer = (ev: PointerEvent) => {
      const el = rootRef.current
      const t = ev.target
      if (!(t instanceof Node)) return
      if (el?.contains(t)) return
      userToggled.current = true
      setExpanded(false)
    }
    document.addEventListener('pointerdown', onPointer, true)
    return () => document.removeEventListener('pointerdown', onPointer, true)
  }, [expanded, job])

  if (!job && !launching) return null
  if (!job) {
    return (
      <div className="rounded-[var(--radius-control)] border border-accent/40 bg-accent/10 px-3 py-2 text-xs font-semibold text-accent" role="status">
        Recursive · Starting…
      </div>
    )
  }

  const info = job.recursive!
  const chip = recursiveChipText(job)
  const toneClass = crossCheck
    ? 'hb-chat-recursive-inline--cross'
    : info.status === 'pass'
      ? 'hb-chat-recursive-inline--pass'
      : info.status === 'needs_you'
        ? 'hb-chat-recursive-inline--needs'
        : ''

  if (!expanded) {
    return (
      <div ref={(n) => { rootRef.current = n }} className="mt-1">
        <button
          type="button"
          className={`hb-chat-recursive-profile ${crossCheck ? 'hb-chat-recursive-profile--cross' : ''}`}
          data-testid="recursive-chat-run"
          aria-expanded={false}
          title="Expand recursive run details"
          onClick={() => {
            userToggled.current = true
            setExpanded(true)
          }}
        >
          <span className={`hb-chat-recursive-chip-dot ${active ? 'is-live' : ''}`} aria-hidden />
          <span className="hb-chat-recursive-profile-label">Recursive</span>
          <span className="hb-chat-recursive-profile-meta truncate">{chip}</span>
          <span className="hb-chat-recursive-profile-chevron" aria-hidden>
            ▸
          </span>
        </button>
      </div>
    )
  }

  return (
    <section
      ref={(n) => { rootRef.current = n }}
      className={`hb-chat-recursive-inline hb-recursive-run hb-surface p-2.5 space-y-2 mb-2 shrink-0 overflow-y-auto overscroll-contain [-webkit-overflow-scrolling:touch] ${toneClass}`}
      data-testid="recursive-chat-run"
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="hb-chat-recursive-profile hb-chat-recursive-profile--embedded min-w-0"
          aria-expanded={true}
          title="Collapse recursive run details"
          onClick={() => {
            userToggled.current = true
            setExpanded(false)
          }}
        >
          <span className={`hb-chat-recursive-chip-dot ${active ? 'is-live' : ''}`} aria-hidden />
          <span className="hb-chat-recursive-profile-label">Recursive</span>
          <span className="hb-chat-recursive-profile-meta truncate">{chip}</span>
          <span className="hb-chat-recursive-profile-chevron open" aria-hidden>
            ▾
          </span>
        </button>
      </div>
      {isRecursiveActive(job) && <RecursiveStatusStrip projectId={projectId} job={job} onChanged={() => void load()} />}
      <RecursiveChecklistPanel projectId={projectId} job={job} onChanged={() => void load()} />
    </section>
  )
}
