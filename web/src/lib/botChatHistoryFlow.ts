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
}): {
  show: boolean
  pct: number
  label: string
  backfilling: boolean
  error: boolean
} {
  const { workspaceReady, connState, historyTotal, historyLoaded, historyDone, historyError } =
    opts
  const opening = !workspaceReady
  const err = Boolean(historyError && workspaceReady && !opening)
  const total =
    typeof historyTotal === 'number' && Number.isFinite(historyTotal)
      ? Math.max(0, historyTotal)
      : null
  const loaded = Math.max(0, historyLoaded)
  const shownLoaded = total == null ? loaded : Math.min(loaded, total)
  // Treat loaded >= total, or an explicit done flag, as complete.
  const backfilling =
    workspaceReady &&
    !historyDone &&
    !err &&
    total != null &&
    total > 0 &&
    loaded < total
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
      : `Earlier messages · ${shownLoaded} of ${total}`
  return { show, pct, label, backfilling, error: err }
}
