'use client'

import { useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import type { FactoryProgressItem } from '../../lib/factoryApi'
import { buildSignoffBody } from '../../lib/factoryProgress'
import { FACTORY_STAGES } from '../../lib/factoryView'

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
    <AccessibleDialog open={open} onClose={onClose} title="QA / Ops sign-off" label="QA or Ops sign-off">
      <form
        className="space-y-3"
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
            .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Sign-off refused'))
            .finally(() => setBusy(false))
        }}
      >
        <p className="text-sm text-mute break-words">
          A bot cannot sign. Any authorized human session may record this sign-off until a reviewer login is
          chosen. A QA or Ops report is required.
        </p>
        <label className="block text-sm">
          Stage
          <select className="mt-1 w-full hb-input" value={stage} onChange={(e) => setStage(e.target.value)}>
            {FACTORY_STAGES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          Item
          <select className="mt-1 w-full hb-input" value={itemId} onChange={(e) => setItemId(e.target.value)}>
            <option value="">Stage sign-off</option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label} ({item.status})
              </option>
            ))}
          </select>
        </label>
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
            <option value="pass">pass</option>
            <option value="fail">fail</option>
            <option value="reopen">reopen</option>
          </select>
        </label>
        <label className="block text-sm">
          QA or Ops report
          <input
            className="mt-1 w-full hb-input"
            value={reportRef}
            onChange={(e) => setReportRef(e.target.value)}
            placeholder="reports/qa.txt"
            required
          />
        </label>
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
        {error ? <p className="text-sm text-red-600 break-words">{error}</p> : null}
        <button type="submit" className="hb-btn hb-btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Record sign-off'}
        </button>
      </form>
    </AccessibleDialog>
  )
}
