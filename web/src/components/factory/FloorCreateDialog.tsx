'use client'

import { useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import { devcon1CreateFlag, devcon1SwitchLocked, filterFactoryTargets } from '../../lib/factoryView'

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
  }) => Promise<void>
}) {
  const [name, setName] = useState('')
  const [idea, setIdea] = useState('')
  const [devcon1, setDevcon1] = useState(true)
  const [targetId, setTargetId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = devcon1SwitchLocked(instanceLocked)
  const targets = filterFactoryTargets(projects)

  return (
    <AccessibleDialog open={open} onClose={onClose} title="New Floor" label="New Floor">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault()
          const flag = devcon1CreateFlag(locked, locked ? true : devcon1)
          const target = targets.find((p) => p.id === targetId)
          setBusy(true)
          setError('')
          void onCreate({
            name: name.trim(),
            idea: idea.trim(),
            ...flag,
            ...(target ? { workspaceProjectId: target.id, workspaceName: target.name } : {}),
          })
            .then(() => onClose())
            .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not create'))
            .finally(() => setBusy(false))
        }}
      >
        <label className="block text-sm">
          Name
          <input
            className="mt-1 w-full hb-input"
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
            value={idea}
            onChange={(e) => setIdea(e.target.value)}
            required
          />
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={locked ? true : devcon1}
            disabled={locked}
            onChange={(e) => {
              if (!locked) setDevcon1(e.target.checked)
            }}
          />
          DevCon1 Floor
          <span className="text-mute text-xs">
            {locked ? 'Locked on for this Home Base.' : 'On applies DevCon1 defaults. Off applies product defaults.'}
          </span>
        </label>
        {targets.length > 0 ? (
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
        {error ? <p className="text-sm text-red-600">{error}</p> : null}
        <button type="submit" className="hb-btn hb-btn-primary" disabled={busy} data-testid="factory-create-submit">
          {busy ? 'Creating…' : 'Create Floor'}
        </button>
      </form>
    </AccessibleDialog>
  )
}
