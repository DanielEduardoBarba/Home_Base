/**
 * 1.26 — Agent chat (ChatPanel) history backfill decisions. Mirrors the Bots
 * fix: a dropped/timed-out page is retried twice with backoff, then the bar is
 * replaced by "Couldn't load earlier messages" + Retry instead of sticking at
 * "N of M". Pure so it can be unit-tested; ChatPanel only does the I/O.
 */
import {
  HISTORY_PAGE_TIMEOUT_MS,
  historyBackoffMs,
  type BotHistoryBackfillState,
} from './botHistoryBackfill'

export { HISTORY_PAGE_TIMEOUT_MS }

export type AgentHistoryStep =
  | { kind: 'idle' }
  /** Socket dropped mid-request: free the slot without spending a try. */
  | { kind: 'channel-lost' }
  | { kind: 'request'; key: string; delayMs: number }

export function agentHistoryStep(opts: {
  chatId: string
  total: number | null | undefined
  loaded: number
  oldestId: string | null | undefined
  /** Key of the page currently in flight ('' when none). */
  flight: string
  socketOpen: boolean
  state: BotHistoryBackfillState
}): AgentHistoryStep {
  if (opts.flight && !opts.socketOpen) return { kind: 'channel-lost' }
  if (opts.state.error) return { kind: 'idle' }
  if (opts.total == null || opts.loaded >= opts.total) return { kind: 'idle' }
  if (!opts.oldestId || !opts.socketOpen) return { kind: 'idle' }
  const key = `${opts.chatId}:${opts.oldestId}`
  if (opts.flight === key || opts.state.inFlight) return { kind: 'idle' }
  return { kind: 'request', key, delayMs: historyBackoffMs(opts.state.tries) }
}

/** The progress bar shows only while backfilling and not in the error state. */
export function agentHistoryView(opts: {
  workspaceReady: boolean
  hasActive: boolean
  total: number | null | undefined
  loaded: number
  from: number
  error: string | null
}): { showBar: boolean; showError: boolean } {
  const backfilling =
    opts.workspaceReady &&
    opts.hasActive &&
    typeof opts.total === 'number' &&
    opts.total > opts.loaded &&
    opts.from > 0
  return { showBar: backfilling && !opts.error, showError: backfilling && !!opts.error }
}
