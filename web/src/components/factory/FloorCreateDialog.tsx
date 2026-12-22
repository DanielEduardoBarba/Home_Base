'use client'

import { useEffect, useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import { api } from '../../lib/api'
import {
  defaultsBlurb,
  devcon1CreateFlag,
  devcon1SwitchLocked,
  floorTargetOptions,
  type FloorTargetRow,
  spendCapFromInput,
} from '../../lib/factoryView'
import { useFactoryMode } from '../../lib/factorySimple'

export const WANT_TO_SEE_MAX = 2000

export function FloorCreateDialog({
  open,
  instanceLocked,
  projects,
  onClose,
  onCreate,
}: {
  open: boolean
  instanceLocked: boolean
  projects: Array<{ id: string; name: string }>
  onClose: () => void
  onCreate: (body: {
    name: string
    idea: string
    isDevcon1?: boolean
    workspaceProjectId?: string
    workspaceName?: string
    spendCap?: { value: number }
    wantToSee?: string
  }) => Promise<void>
}) {
  const [mode] = useFactoryMode()
  const [name, setName] = useState('')
  const [idea, setIdea] = useState('')
  const [wantToSee, setWantToSee] = useState('')
  const [devcon1, setDevcon1] = useState(true)
  const [spendCap, setSpendCap] = useState('')
  const [targetId, setTargetId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [targetLoad, setTargetLoad] = useState<{
    ready: boolean
    projects: FloorTargetRow[] | null
  }>({
    ready: false,
    projects: null,
  })
  const locked = devcon1SwitchLocked(instanceLocked)
  const { ready: targetsReady, rows: targets } = floorTargetOptions(projects, targetLoad)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setTargetLoad({ ready: false, projects: null })
    void api
      .projects()
      .then((res) => {
        if (cancelled) return
        const rows = (res.projects || []).map((p) => ({ id: p.id, name: p.name }))
        setTargetLoad({ ready: true, projects: rows })
      })
      .catch(() => {
        if (!cancelled) setTargetLoad({ ready: true, projects: null })
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const flagOn = locked ? true : devcon1
  return (
    <AccessibleDialog
      open={open}
      onClose={onClose}
      title="New Floor"
      label="New Floor"
      panelClassName="w-full max-w-md hb-surface hb-floor-dialog"
    >
      <form
        className="hb-floor-dialog-form"
        onSubmit={(e) => {
          e.preventDefault()
          const cap = spendCapFromInput(spendCap)
          if (!cap.ok) {
            setError(cap.error)
            return
          }
          const flag = devcon1CreateFlag(locked, flagOn)
          const target = targets.find((p) => p.id === targetId)
          setBusy(true)
          setError('')
          void onCreate({
            name: name.trim(),
            idea: idea.trim(),
            ...(wantToSee.trim() ? { wantToSee: wantToSee.trim() } : {}),
            ...flag,
            ...(cap.spendCap ? { spendCap: cap.spendCap } : {}),
            ...(target ? { workspaceProjectId: target.id, workspaceName: target.name } : {}),
          })
            .then(() => onClose())
            .catch((err: unknown) =>
              setError(err instanceof Error ? err.message : 'Could not create'),
            )
            .finally(() => setBusy(false))
        }}
      >
        <label className="block text-sm">
          Name
          <input
            className="mt-1 w-full hb-input"
            placeholder="Product name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
            maxLength={64}
          />
        </label>
        <label className="block text-sm">
          Idea
          <textarea
            className="mt-1 w-full hb-input min-h-20"
            placeholder="What should the team build?"
            value={idea}
            onChange={(e) => setIdea(e.target.value)}
            required
          />
        </label>
        <label className="block text-sm">
          What I want to see
          <textarea
            className="mt-1 w-full hb-input min-h-16"
            placeholder="Optional. What should be on screen when it's done?"
            value={wantToSee}
            onChange={(e) => setWantToSee(e.target.value)}
            maxLength={WANT_TO_SEE_MAX}
            data-testid="factory-create-want"
          />
        </label>
        <details
          className="hb-disclosure"
          open={mode === 'advanced'}
          data-testid="factory-create-more"
        >
          <summary className="text-sm">More options</summary>
        <div className="hb-floor-policy">
          <label className="hb-factory-check">
            <input
              type="checkbox"
              checked={flagOn}
              disabled={locked}
              onChange={(e) => {
                if (!locked) setDevcon1(e.target.checked)
              }}
            />
            DevCon1 Floor
          </label>
          <p className="mt-1 text-xs text-mute break-words">{defaultsBlurb(flagOn, locked)}</p>
        </div>
        <div className="text-sm">
          <label className="block">
            Spend cap
            <input
              className="mt-1 w-full hb-input"
              inputMode="decimal"
              value={spendCap}
              onChange={(e) => setSpendCap(e.target.value)}
              placeholder="Optional"
              aria-describedby="factory-spend-cap-hint"
            />
          </label>
          <p id="factory-spend-cap-hint" className="mt-1 text-xs text-mute">
            Display only. Leave blank for no cap. Crossing a shown figure does not block the Floor.
          </p>
        </div>
        {!targetsReady ? (
          <p className="text-sm text-mute" role="status">
            Loading workspaces…
          </p>
        ) : targets.length > 0 ? (
          <label className="block text-sm">
            Target workspace
            <select
              className="mt-1 w-full hb-input"
              value={targetId}
              onChange={(e) => setTargetId(e.target.value)}
            >
              <option value="">None</option>
              {targets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        </details>
        {error ? (
          <p className="text-sm text-danger break-words" role="alert">
            {error}
          </p>
        ) : null}
        <div className="hb-floor-dialog-actions">
          <button type="button" className="hb-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="hb-btn hb-btn-primary"
            disabled={busy}
            data-testid="factory-create-submit"
          >
            {busy ? 'Creating…' : 'Create Floor'}
          </button>
        </div>
      </form>
    </AccessibleDialog>
  )
}
