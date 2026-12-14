/**
 * Chat `error` events carry `source` + `label` from the server
 * (server/src/agent_errors.ts). Titles come from those fields so a Home Base
 * failure is never shown as a Cursor error.
 */

export type ChatErrorSource = 'homebase' | 'provider' | 'network' | 'timeout'

const SOURCE_LABELS: Record<ChatErrorSource, string> = {
  homebase: 'Home Base error',
  provider: 'Cursor/model provider error',
  network: 'Network error',
  timeout: 'Timeout',
}

/** Title for an error toast/notification: the server's label, else one derived from `source`. */
export function chatErrorTitle(msg: { label?: unknown; source?: unknown }): string {
  const label = typeof msg.label === 'string' ? msg.label.trim() : ''
  if (label) return label
  const source = String(msg.source || '') as ChatErrorSource
  return SOURCE_LABELS[source] || 'Agent error'
}

/** Phase label for a `queued` event; null when nothing is waiting (end-of-run position 0). */
export function queuedPhaseLabel(position: unknown): string | null {
  const n = Number(position) || 0
  return n > 0 ? `queued (#${n})` : null
}

/** Shown while the browser → Home Base socket is down mid-run. */
export const RECONNECTING_PHASE_LABEL =
  'connection lost (browser → Home Base) — reconnecting; the run continues on the server'
