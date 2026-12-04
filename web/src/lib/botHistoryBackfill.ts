/**
 * Pure state for Bots history backfill: done-aware totals, retries, then error.
 * Kept out of useBotChat so it can be unit-tested without a hook runner.
 */

export const HISTORY_PAGE_TIMEOUT_MS = 8_000
export const HISTORY_MAX_TRIES = 3
/** Backoff before try 0 / 1 / 2 (after a timed-out page). */
export const HISTORY_RETRY_BACKOFF_MS = [0, 1_000, 3_000] as const
export const HISTORY_LOAD_ERROR = "Couldn't load earlier messages"

export type BotHistoryProgress = {
  historyTotal: number
  historyFrom: number
  historyDone: boolean
}

/**
 * One counting rule for tab snapshots and history pages: when the server says
 * we are done (or the page is empty/repeated), the total is the client count.
 */
export function resolveBotHistoryProgress(opts: {
  loaded: number
  serverTotal?: number
  done?: boolean
  emptyOrRepeat?: boolean
}): BotHistoryProgress {
  const loaded = Math.max(0, opts.loaded)
  if (opts.done || opts.emptyOrRepeat) {
    return { historyTotal: loaded, historyFrom: 0, historyDone: true }
  }
  const total =
    typeof opts.serverTotal === 'number' && Number.isFinite(opts.serverTotal)
      ? Math.max(0, opts.serverTotal)
      : loaded
  const historyDone = loaded >= total
  return {
    historyTotal: total,
    historyFrom: historyDone ? 0 : Math.max(0, total - loaded),
    historyDone,
  }
}

export type BotHistoryBackfillState = {
  tries: number
  error: string | null
  inFlight: boolean
}

export function createHistoryBackfillState(): BotHistoryBackfillState {
  return { tries: 0, error: null, inFlight: false }
}

export function historyBackoffMs(tries: number): number {
  const i = Math.max(0, Math.min(tries, HISTORY_RETRY_BACKOFF_MS.length - 1))
  return HISTORY_RETRY_BACKOFF_MS[i] ?? 0
}

export function historyBackfillShouldRequest(
  state: BotHistoryBackfillState,
  opts: { ready: boolean; live: boolean; done: boolean },
): boolean {
  return opts.ready && opts.live && !opts.done && !state.error && !state.inFlight
}

export function historyBackfillBegin(state: BotHistoryBackfillState): BotHistoryBackfillState {
  return { ...state, inFlight: true }
}

export function historyBackfillPageArrived(
  state: BotHistoryBackfillState,
): BotHistoryBackfillState {
  return { ...state, inFlight: false, tries: 0, error: null }
}

export function historyBackfillTimedOut(state: BotHistoryBackfillState): BotHistoryBackfillState {
  const tries = state.tries + 1
  if (tries >= HISTORY_MAX_TRIES) {
    return { tries, inFlight: false, error: HISTORY_LOAD_ERROR }
  }
  return { tries, inFlight: false, error: null }
}

/** Drop mid-request: do not consume a try; reconnect will re-request. */
export function historyBackfillChannelLost(
  state: BotHistoryBackfillState,
): BotHistoryBackfillState {
  return { ...state, inFlight: false }
}

export function historyBackfillRequestFailed(
  state: BotHistoryBackfillState,
): BotHistoryBackfillState {
  return { ...state, inFlight: false, error: HISTORY_LOAD_ERROR }
}

export function historyBackfillRetryRequested(): BotHistoryBackfillState {
  return { tries: 0, inFlight: false, error: null }
}
