/** 1.27 — pure helpers for the connector-send draft card. */

import type { ApprovalDraft, PendingApproval } from './chatTypes'

export const DRAFT_KIND = 'connector_send'

export function isDraftApproval(ap: PendingApproval): boolean {
  return ap.kind === DRAFT_KIND && !!ap.draft
}

/** Parse the draft off a raw approval event / list payload (defensive: it is server JSON). */
export function parseApprovalDraft(raw: unknown): ApprovalDraft | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const fields = Array.isArray(r.fields)
    ? r.fields
        .map((f) => {
          const o = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>
          return { label: String(o.label ?? '').slice(0, 40), value: String(o.value ?? '') }
        })
        .filter((f) => f.label)
        .slice(0, 14)
    : []
  const str = (v: unknown) => (v ? String(v) : undefined)
  return {
    draftId: String(r.draftId ?? ''),
    botId: str(r.botId),
    botName: str(r.botName),
    connectorName: str(r.connectorName),
    toolName: str(r.toolName),
    fields,
    expiresAt: typeof r.expiresAt === 'number' ? r.expiresAt : undefined,
  }
}

export function draftTitle(d: ApprovalDraft): string {
  const via = d.connectorName ? ` via ${d.connectorName}` : ''
  return `${d.botName || 'A bot'} wants to send${via}`
}

/** "expires in 12 min" / "expired" — the card is final once it expires. */
export function draftExpiryLabel(d: ApprovalDraft, now = Date.now()): string {
  if (!d.expiresAt) return ''
  const ms = d.expiresAt - now
  if (ms <= 0) return 'expired'
  const min = Math.ceil(ms / 60_000)
  return min <= 1 ? 'expires in under a minute' : `expires in ${min} min`
}

export const DRAFT_APPROVE_LABEL = 'Approve & send'
export const DRAFT_DECLINE_LABEL = 'Decline'
export const DRAFT_NOTE =
  'Nothing has been sent. Approving sends exactly this, once. Declining or letting it expire is final.'
