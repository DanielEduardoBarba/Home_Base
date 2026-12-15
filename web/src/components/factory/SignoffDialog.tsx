'use client'

import { useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import type { FactoryProgressItem } from '../../lib/factoryApi'
import { buildSignoffBody } from '../../lib/factoryProgress'
import { FACTORY_STAGES, stageCountLabel, stageTitle } from '../../lib/factoryView'

export function SignoffDialog({
  open,
  items,
  onClose,
  onSubmit,
}: {
  open: boolean
  items: FactoryProgressItem[]
  onClose: () => void
  onSubmit: (body: Record<string, unknown>) => Promise<void>
}) {
  const [stage, setStage] = useState<string>(FACTORY_STAGES[0])
  const [itemId, setItemId] = useState('')
  const [role, setRole] = useState<'qa' | 'ops'>('qa')
  const [verdict, setVerdict] = useState<'pass' | 'fail' | 'reopen'>('pass')
  const [reportRef, setReportRef] = useState('')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  return (
    <AccessibleDialog
      open={open}
      onClose={onClose}
      title="QA / Ops sign-off"
      label="QA or Ops sign-off"
      panelClassName="w-full max-w-md hb-surface hb-floor-dialog"
    >
      <form
        className="hb-floor-dialog-form"
        onSubmit={(e) => {
          e.preventDefault()
          const built = buildSignoffBody({ stage, itemId, role, verdict, reportRef, reason })
          if (!built.ok) {
            setError(built.error)
            return
          }
          setError('')
          setBusy(true)
          void onSubmit(built.body)
            .then(() => onClose())
            .catch((err: unknown) =>
              setError(err instanceof Error ? err.message : 'Sign-off refused'),
            )
            .finally(() => setBusy(false))
        }}
      >
        <p className="hb-floor-policy text-sm">
          <strong>A bot cannot sign.</strong> Any authorized human session may record this sign-off
          until a reviewer login is chosen. A QA or Ops report is required.
        </p>
        <label className="block text-sm">
          Stage
          <select
            className="mt-1 w-full hb-input"
            value={stage}
            onChange={(e) => setStage(e.target.value)}
          >
            {FACTORY_STAGES.map((s) => (
              <option key={s} value={s}>
                {stageTitle(s)} · {stageCountLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          Item
          <select
            className="mt-1 w-full hb-input"
            value={itemId}
            onChange={(e) => {
              const next = e.target.value
              setItemId(next)
              const item = items.find((row) => row.id === next)
              if (item) setStage(item.stage)
            }}
          >
            <option value="">Whole stage (pass only)</option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label} · {stageTitle(item.stage)} · {item.status}
              </option>
            ))}
          </select>
        </label>
        <div className="hb-field-pair">
          <label className="block text-sm">
            Role
            <select
              className="mt-1 w-full hb-input"
              value={role}
              onChange={(e) => setRole(e.target.value === 'ops' ? 'ops' : 'qa')}
            >
              <option value="qa">QA</option>
              <option value="ops">Ops</option>
            </select>
          </label>
          <label className="block text-sm">
            Verdict
            <select
              className="mt-1 w-full hb-input"
              value={verdict}
              onChange={(e) => {
                const next = e.target.value
                setVerdict(next === 'fail' || next === 'reopen' ? next : 'pass')
              }}
            >
              <option value="pass">Pass</option>
              <option value="fail">Fail</option>
              <option value="reopen">Reopen</option>
            </select>
          </label>
        </div>
        <label className="block text-sm">
          QA or Ops report
          <input
            className="mt-1 w-full hb-input"
            value={reportRef}
            onChange={(e) => setReportRef(e.target.value)}
            placeholder="reports/qa.txt"
            required
          />
          <span className="mt-1 block text-xs text-mute">
            A path or URL for the QA or Ops report. The sign-off is refused without one.
          </span>
        </label>
        {verdict !== 'pass' && !itemId ? (
          <p className="text-sm text-mute break-words">
            Fail and reopen apply to one criterion. Add a criterion on the Floor, then pick it here.
          </p>
        ) : null}
        {verdict === 'fail' || verdict === 'reopen' ? (
          <label className="block text-sm">
            Reason
            <textarea
              className="mt-1 w-full hb-input min-h-16"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              required
            />
          </label>
        ) : null}
        {error ? (
          <p className="text-sm text-danger break-words" role="alert">
            {error}
          </p>
        ) : null}
        <div className="hb-floor-dialog-actions">
          <button type="button" className="hb-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="hb-btn hb-btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Record sign-off'}
          </button>
        </div>
      </form>
    </AccessibleDialog>
  )
}
