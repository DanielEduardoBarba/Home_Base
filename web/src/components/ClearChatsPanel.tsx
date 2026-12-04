'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import {
  CLEAR_ALL_WORD,
  canClear,
  keepChatIdsFromUi,
  legacyHint,
  confirmTypedOk,
  plural,
  previewClearChats,
  resultMessage,
  runClearChats,
  scopeLabel,
  skippedSentence,
  unregisteredNote,
  type ClearPreview,
  type ClearScope,
} from '../lib/clearChatsApi'
import type { Project } from '../lib/types'
import { AccessibleDialog } from './AccessibleDialog'

function Toggle({
  checked,
  onChange,
  title,
  hint,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  title: string
  hint: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="hb-clear-option"
    >
      <span className="min-w-0 flex-1 text-left">
        <span className="block text-sm font-semibold">{title}</span>
        <span className="block text-xs text-mute mt-0.5 leading-snug">{hint}</span>
      </span>
      <span className={`hb-switch shrink-0 ${checked ? 'hb-switch--on' : ''}`} aria-hidden>
        <span className="hb-switch-knob" />
      </span>
    </button>
  )
}

/**
 * Settings → Clear chats. Scoped, permanent bulk delete of chat tabs only
 * (never files, projects, settings or jobs). Live count preview, a confirm step that
 * names the scope + count, and a typed word for "all workspaces".
 */
export function ClearChatsPanel() {
  const [projects, setProjects] = useState<Project[]>([])
  const [scope, setScope] = useState<'workspace' | 'all'>('workspace')
  const [projectId, setProjectId] = useState('')
  const [includeWork, setIncludeWork] = useState(false)
  const [includeLegacy, setIncludeLegacy] = useState(true)
  const [preview, setPreview] = useState<ClearPreview | null>(null)
  const [previewErr, setPreviewErr] = useState('')
  const [loading, setLoading] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState('')
  const [resultErr, setResultErr] = useState(false)
  const seq = useRef(0)

  useEffect(() => {
    let live = true
    void api
      .projects()
      .then((r) => {
        if (!live) return
        setProjects(r.projects || [])
        setProjectId((cur) => cur || r.projects?.[0]?.id || '')
      })
      .catch((e) => {
        if (live) setPreviewErr(e instanceof Error ? e.message : String(e))
      })
    return () => {
      live = false
    }
  }, [])

  const clearScope: ClearScope = useMemo(
    () => ({
      scope,
      projectId: scope === 'workspace' ? projectId : undefined,
      includeWork,
      includeLegacy,
    }),
    [scope, projectId, includeWork, includeLegacy],
  )

  const refresh = useCallback(async () => {
    if (clearScope.scope === 'workspace' && !clearScope.projectId) {
      setPreview(null)
      return
    }
    const mine = ++seq.current
    setLoading(true)
    setPreviewErr('')
    try {
      const p = await previewClearChats({ ...clearScope, keepChatIds: keepChatIdsFromUi() })
      if (mine === seq.current) setPreview(p)
    } catch (e) {
      if (mine === seq.current) {
        setPreview(null)
        setPreviewErr(e instanceof Error ? e.message : String(e))
      }
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [clearScope])

  // Preview is read-only, so it is safe to refresh whenever the scope changes.
  useEffect(() => {
    void refresh()
  }, [refresh])

  const projectName = projects.find((p) => p.id === projectId)?.name
  const count = preview?.willClear ?? 0
  const skipText = preview ? skippedSentence(preview.willSkip, preview.skippedByReason) : ''
  const label = scopeLabel(clearScope, projectName)

  function closeConfirm() {
    // Cancel: nothing is sent.
    setConfirmOpen(false)
    setTyped('')
  }

  async function doClear() {
    if (!preview || busy) return
    if (!confirmTypedOk(clearScope, typed)) return
    setBusy(true)
    setResult('')
    setResultErr(false)
    try {
      const r = await runClearChats(
        { ...clearScope, keepChatIds: keepChatIdsFromUi() },
        preview.willClear,
        typed.trim(),
      )
      setResult(resultMessage(r))
      setConfirmOpen(false)
      setTyped('')
    } catch (e) {
      setResultErr(true)
      setResult(e instanceof Error ? e.message : String(e))
      setConfirmOpen(false)
      setTyped('')
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  return (
    <div className="hb-clear space-y-3.5">
      <section className="hb-clear-card space-y-3">
        <details className="hb-clear-banner">
          <summary className="text-sm font-semibold cursor-pointer">Permanent — no undo</summary>
          <p className="text-xs mt-1.5 leading-snug" role="note">
            Cleared chats cannot be restored — there is no undo or export. Only chats are removed; files,
            projects, settings and jobs are never touched. Includes chats started by Bots; Bots&apos; memory
            is kept. The chat open in this window, chats active in the last 15 minutes, and chats that
            are running or tied to a running or Recursive job are skipped.
          </p>
        </details>

        <fieldset className="space-y-2">
          <legend className="hb-clear-legend">What to clear</legend>
          <div className="hb-clear-seg" role="radiogroup" aria-label="Scope">
            <button
              type="button"
              role="radio"
              aria-checked={scope === 'workspace'}
              className={`hb-clear-seg-btn ${scope === 'workspace' ? 'hb-clear-seg-btn--on' : ''}`}
              onClick={() => setScope('workspace')}
            >
              One workspace
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={scope === 'all'}
              className={`hb-clear-seg-btn ${scope === 'all' ? 'hb-clear-seg-btn--on' : ''}`}
              onClick={() => setScope('all')}
            >
              All workspaces
            </button>
          </div>
          {scope === 'workspace' && (
            <label className="block space-y-1">
              <span className="text-xs text-mute">Workspace</span>
              <select
                className="hb-select hb-clear-select"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                aria-label="Workspace"
              >
                {projects.length === 0 && <option value="">No workspaces</option>}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {scope === 'all' && (
            <p className="text-xs text-mute leading-snug">
              Applies to every workspace. You will need to type {CLEAR_ALL_WORD} to confirm.
            </p>
          )}
        </fieldset>

        <div className="space-y-2">
          <Toggle
            checked={includeLegacy}
            onChange={setIncludeLegacy}
            title="Include older chats"
            hint={legacyHint(preview?.legacyCount)}
          />
          <Toggle
            checked={includeWork}
            onChange={setIncludeWork}
            title="Also clear project work chats"
            hint="Chats from the Work chat dock and MCP jobs. Off by default."
          />
        </div>

        <div className="hb-clear-preview" aria-live="polite">
          {loading && !preview ? (
            <span className="text-mute text-sm">Counting…</span>
          ) : previewErr ? (
            <span className="text-danger text-sm">{previewErr}</span>
          ) : preview ? (
            <>
              <div className="hb-clear-count">
                <span className="hb-clear-count-num">{preview.willClear}</span>
                <span className="text-sm">{preview.willClear === 1 ? 'chat' : 'chats'} will be cleared</span>
              </div>
              <p className="text-xs text-mute leading-snug">
                {preview.willSkip > 0 ? `${skipText}. ` : 'Nothing will be skipped. '}
                {preview.untouched > 0
                  ? `${plural(preview.untouched, 'chat')} outside this selection stay as they are. `
                  : ''}
                {unregisteredNote(preview)}
              </p>
            </>
          ) : (
            <span className="text-mute text-sm">Pick a workspace to see a count.</span>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="hb-btn hb-btn-ghost hb-clear-btn"
            onClick={() => void refresh()}
            disabled={loading}
          >
            Recount
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-danger hb-clear-btn hb-clear-danger flex-1"
            disabled={!canClear(clearScope, preview) || loading || busy}
            onClick={() => {
              setTyped('')
              setConfirmOpen(true)
            }}
          >
            {count > 0 ? `Clear ${plural(count, 'chat')}…` : 'Nothing to clear'}
          </button>
        </div>

        {result && (
          <p
            className={`text-sm leading-snug rounded-lg px-3 py-2 ${
              resultErr ? 'hb-clear-result-err' : 'hb-clear-result-ok'
            }`}
            role="status"
          >
            {result}
          </p>
        )}
      </section>

      {confirmOpen && preview && (
        <AccessibleDialog
          open
          onClose={closeConfirm}
          confirm
          title={`Clear ${plural(preview.willClear, 'chat')}?`}
          panelClassName="w-full max-w-sm hb-clear-dialog p-4 space-y-3 shadow-xl max-h-[85dvh] overflow-y-auto overscroll-contain"
        >
          <p className="text-sm leading-snug">
            This permanently deletes <strong>{plural(preview.willClear, 'chat')}</strong>:{' '}
            {label}.
          </p>
          {preview.willSkip > 0 && (
            <p className="text-xs text-mute leading-snug">{skipText}.</p>
          )}
          {unregisteredNote(preview) && (
            <p className="text-xs text-mute leading-snug">{unregisteredNote(preview)}</p>
          )}
          <p className="text-xs text-danger leading-snug">There is no undo.</p>
          {scope === 'all' && (
            <label className="block space-y-1">
              <span className="text-xs text-mute">Type {CLEAR_ALL_WORD} to confirm</span>
              <input
                className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 text-sm font-mono uppercase hb-clear-input"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                data-dialog-initial
              />
            </label>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              className="hb-btn hb-btn-ghost flex-1 hb-clear-btn"
              data-dialog-cancel
              onClick={closeConfirm}
              disabled={busy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-danger flex-1 hb-clear-btn hb-clear-danger"
              disabled={busy || !confirmTypedOk(clearScope, typed)}
              onClick={() => void doClear()}
            >
              {busy ? 'Clearing…' : `Clear ${plural(preview.willClear, 'chat')}`}
            </button>
          </div>
        </AccessibleDialog>
      )}
    </div>
  )
}
