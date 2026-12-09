'use client'

/**
 * 1.27 — draft card for a bot's send through a connector (email, chat, SMS,
 * posts…). Shows exactly what would go out; Approve sends that draft once,
 * Decline is final. Stacks and wraps at 390px.
 */
import { useState } from 'react'
import { approvalActionsLocked } from '../../lib/approvalResolved'
import type { PendingApproval } from '../../lib/chatTypes'
import {
  DRAFT_APPROVE_LABEL,
  DRAFT_DECLINE_LABEL,
  DRAFT_NOTE,
  draftExpiryLabel,
  draftTitle,
} from '../../lib/botDraftCard'

export function BotDraftCard({
  approval,
  onResolve,
  now,
}: {
  approval: PendingApproval
  onResolve: (id: string, allow: boolean) => void
  /** Test hook: fixed clock for the expiry label. */
  now?: number
}) {
  const draft = approval.draft
  const [busy, setBusy] = useState(false)
  if (!draft) return null
  const locked = approvalActionsLocked(approval)
  const decide = (allow: boolean) => {
    if (busy || locked) return
    setBusy(true)
    onResolve(approval.id, allow)
  }
  const expiry = draftExpiryLabel(draft, now)
  return (
    <div
      className="hb-botchat-card hb-botchat-card--draft"
      role="dialog"
      aria-label={draftTitle(draft)}
      data-testid="hb-draft-card"
    >
      <strong>{draftTitle(draft)}</strong>
      <dl className="hb-botchat-draft-fields">
        {draft.fields.map((f, i) => (
          <div key={`${f.label}-${i}`} className="hb-botchat-draft-field">
            <dt>{f.label}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>
      <p className="hb-botchat-card-hint">
        {DRAFT_NOTE}
        {expiry ? ` (${expiry})` : ''}
      </p>
      {approval.resolveError ? (
        <p className="hb-bots-error" role="alert">
          {approval.resolveError}
        </p>
      ) : null}
      <div className="hb-botchat-card-actions">
        <button
          type="button"
          className="hb-btn hb-btn-primary hb-btn-sm"
          disabled={busy || locked}
          onClick={() => decide(true)}
        >
          {busy ? 'Working…' : DRAFT_APPROVE_LABEL}
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-ghost hb-btn-sm"
          disabled={busy || locked}
          onClick={() => decide(false)}
        >
          {DRAFT_DECLINE_LABEL}
        </button>
      </div>
    </div>
  )
}
