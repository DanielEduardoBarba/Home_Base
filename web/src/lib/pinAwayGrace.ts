/**
 * App PIN away grace — client half. The server owns the deadline (it stamps
 * the hide time and latches the lock); the client only decides when it may
 * skip asking and must defer to the server's answer otherwise.
 */

export const DEFAULT_PIN_AWAY_GRACE_MS = 30_000
export const MAX_PIN_AWAY_GRACE_MS = 10 * 60_000
/** While visible + unlocked, tell the server we're present at most this often. */
export const PIN_PRESENT_HEARTBEAT_MS = 10_000

export const PIN_AWAY_GRACE_OPTIONS: { ms: number; label: string }[] = [
  { ms: 0, label: 'Immediately' },
  { ms: 10_000, label: '10 sec' },
  { ms: 30_000, label: '30 sec' },
  { ms: 60_000, label: '1 min' },
  { ms: 2 * 60_000, label: '2 min' },
  { ms: 5 * 60_000, label: '5 min' },
  { ms: 10 * 60_000, label: '10 min' },
]

export function normalizeAwayGraceMs(ms: unknown): number {
  return typeof ms === 'number' && Number.isInteger(ms) && ms >= 0 && ms <= MAX_PIN_AWAY_GRACE_MS
    ? ms
    : DEFAULT_PIN_AWAY_GRACE_MS
}

export function formatAwayGrace(ms: number): string {
  const hit = PIN_AWAY_GRACE_OPTIONS.find((o) => o.ms === ms)
  if (hit) return hit.label
  return ms < 60_000 ? `${Math.round(ms / 1000)} sec` : `${Math.round(ms / 60_000)} min`
}

export type PinReturnDecision = 'lock' | 'ask_server'

/**
 * Tab became visible again. 'lock' when idle or away time is already past its
 * limit (no need to ask); otherwise 'ask_server' — only the server's
 * present answer may keep the session open.
 */
export function pinReturnDecision(opts: {
  now: number
  hiddenAt: number | null
  lastActive: number
  idleMs: number
  awayGraceMs: number
}): PinReturnDecision {
  if (opts.now - opts.lastActive >= opts.idleMs) return 'lock'
  if (opts.hiddenAt != null && opts.now - opts.hiddenAt >= opts.awayGraceMs) return 'lock'
  return 'ask_server'
}

/**
 * Present call failed (offline / 5xx). 423 is handled by the hb-pin-lock event.
 * Fail closed when the away time alone already exceeds the grace.
 */
export function pinPresentFailureLocks(opts: {
  now: number
  hiddenAt: number | null
  awayGraceMs: number
}): boolean {
  return opts.hiddenAt != null && opts.now - opts.hiddenAt >= opts.awayGraceMs
}
