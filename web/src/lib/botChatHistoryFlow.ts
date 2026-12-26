/**
 * Agent-style history load labels for Bots / groups — separate from ChatPanel
 * so bot chats can show the same progress UX without importing Agent chrome.
 */

export function botHistoryLoadState(opts: {
  workspaceReady: boolean
  connState: string
  historyTotal: number | null
  historyLoaded: number
  historyDone?: boolean
  historyError?: string | null
  /** True only while a user-requested older page is in flight. */
  loadingOlder?: boolean
}): {
  show: boolean
  pct: number
  label: string
  backfilling: boolean
  error: boolean
} {
  const {
    workspaceReady,
    connState,
    historyTotal,
    historyLoaded,
    historyError,
    loadingOlder,
  } = opts
  const opening = !workspaceReady
  const err = Boolean(historyError && workspaceReady && !opening)
  const total =
    typeof historyTotal === 'number' && Number.isFinite(historyTotal)
      ? Math.max(0, historyTotal)
      : null
  const loaded = Math.max(0, historyLoaded)
  const shownLoaded = total == null ? loaded : Math.min(loaded, total)
  // Older pages stay off-screen until the reader scrolls up. The bar is only
  // for that in-flight page, never an automatic backfill of the whole chat.
  const backfilling = workspaceReady && !err && !!loadingOlder
  const show = opening || backfilling
  const pct = opening
    ? connState === 'live'
      ? 22
      : connState === 'reconnecting'
        ? 14
        : 8
    : !total
      ? 100
      : Math.max(4, Math.min(100, Math.round((shownLoaded / total) * 100)))
  const label = err
    ? historyError || "Couldn't load earlier messages"
    : opening
      ? connState === 'live'
        ? 'Opening chat'
        : connState === 'reconnecting'
          ? 'Reconnecting'
          : 'Connecting'
      : 'Loading earlier messages'
  return { show, pct, label, backfilling, error: err }
}
