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
/** Same sentence the server returns when approve/dismiss arrives after expiresAt. */
export function isApprovalExpiryNotice(text: string | null | undefined): boolean {
  return typeof text === 'string' && text.includes('has expired and can no longer be approved or dismissed')
}

/** Approve/Deny on a restored card are final once the server said it expired. */
export function approvalActionsLocked(card: { resolveError?: string } | null | undefined): boolean {
  return isApprovalExpiryNotice(card?.resolveError)
}

/**
 * How long the expiry toast and the chat error line stay up before they clear.
 * The card itself keeps `resolveError`; these extra lines do not.
 */
export const APPROVAL_EXPIRY_NOTICE_MS = 4500

/**
 * A workspace snapshot must not turn a card the screen already knows is expired
 * back into a normal pending card, and must not show a card whose deadline has passed.
 */
export function applyServerPendingApprovals(
  prev: PendingApproval[],
  incoming: PendingApproval[],
  now = Date.now(),
): PendingApproval[] {
  const expiredIds = new Set(
    prev.filter((p) => p.id && isApprovalExpiryNotice(p.resolveError)).map((p) => p.id),
  )
  return incoming.filter((p) => {
    if (p.id && expiredIds.has(p.id)) return false
    if (typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt) && p.expiresAt <= now) return false
    return true
  })
}

/**
 * Arm (or cancel) the clear for an expiry notice. A later tick clears only that
 * same text, so a newer error is left alone. A non-expiry notice cancels any
 * pending clear and stays until something else replaces it.
 */
export function armApprovalNoticeClear(
  notice: string | null,
  clear: (update: (current: string) => string) => void,
  slot: { id: number | null },
  setTimer: (fn: () => void, ms: number) => number,
  cancelTimer: (id: number) => void,
): void {
  if (slot.id != null) {
    cancelTimer(slot.id)
    slot.id = null
  }
  if (!notice || !isApprovalExpiryNotice(notice)) return
  slot.id = setTimer(() => {
    slot.id = null
    clear((current) => (current === notice ? '' : current))
  }, APPROVAL_EXPIRY_NOTICE_MS)
}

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
