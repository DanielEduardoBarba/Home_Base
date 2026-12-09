import type { PendingApproval } from './chatTypes'

/**
 * Shown when `approval-resolved` has `ok: false` and the server did not send
 * an error string (a second approve, or a decide after the card was already
 * expired off the pending list).
 */
export const APPROVAL_RESOLVE_REFUSAL =
  'This approval can no longer be approved or dismissed.'

export type ApprovalResolvedMessage = {
  id?: unknown
  ok?: unknown
  error?: unknown
}

function refusalText(msg: ApprovalResolvedMessage): string | null {
  const error = typeof msg.error === 'string' ? msg.error.trim() : ''
  if (msg.ok === false || error) return error || APPROVAL_RESOLVE_REFUSAL
  return null
}

/**
 * Apply one `approval-resolved` / `approval-ack` frame to the cards on screen.
 * A refusal keeps the card and returns the message to show on it. A successful
 * resolve (including a timeout, which has no `ok` and no error) removes the
 * card and returns no notice. `removed` is a card the click handler already
 * took off the list, so a refusal can put that same card back.
 * A refusal whose id is neither on screen nor in `removed` returns no notice:
 * that is a duplicate after a successful resolve already cleared it.
 */
export function applyApprovalResolved(
  pending: PendingApproval[],
  msg: ApprovalResolvedMessage,
  removed?: PendingApproval | null,
): { pending: PendingApproval[]; notice: string | null } {
  const id = String(msg.id ?? '')
  const notice = refusalText(msg)
  if (!notice) {
    if (!id) return { pending, notice: null }
    return { pending: pending.filter((p) => p.id !== id), notice: null }
  }
  const idx = id ? pending.findIndex((p) => p.id === id) : -1
  if (idx >= 0) {
    const next = pending.slice()
    next[idx] = { ...next[idx]!, resolveError: notice }
    return { pending: next, notice }
  }
  if (removed && removed.id && (!id || removed.id === id)) {
    return { pending: [...pending, { ...removed, resolveError: notice }], notice }
  }
  return { pending, notice: null }
}
