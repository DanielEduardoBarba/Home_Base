/**
 * Agent-style history load labels for Bots / groups — separate from ChatPanel
 * so bot chats can show the same progress UX without importing Agent chrome.
 */

export function isBotHistoryStub(id: string): boolean {
  return id === 'hb-wire-trim' || id === 'hb-history-trim' || /-r\d+$/.test(id)
}

export function countableBotMessages<T extends { id?: string }>(messages: T[]): T[] {
  return messages.filter((m) => m.id && !isBotHistoryStub(m.id))
}

export function botHistoryLoadState(opts: {
  workspaceReady: boolean
  connState: string
  historyTotal: number | null
  historyLoaded: number
}): {
  show: boolean
  pct: number
  label: string
  backfilling: boolean
} {
  const { workspaceReady, connState, historyTotal, historyLoaded } = opts
  const opening = !workspaceReady
  const total =
    typeof historyTotal === 'number' && Number.isFinite(historyTotal)
      ? Math.max(0, historyTotal)
      : null
  // Treat loaded >= total as complete (off-by-one / stub filters on remote).
  const backfilling =
    workspaceReady && total != null && total > 0 && historyLoaded < total
  const show = opening || backfilling
  const pct = opening
    ? connState === 'live'
      ? 22
      : connState === 'reconnecting'
        ? 14
        : 8
    : !total
      ? 100
      : Math.max(4, Math.min(100, Math.round((historyLoaded / total) * 100)))
  const label = opening
    ? connState === 'live'
      ? 'Opening chat'
      : connState === 'reconnecting'
        ? 'Reconnecting'
        : 'Connecting'
    : `Earlier messages · ${historyLoaded} of ${total}`
  return { show, pct, label, backfilling }
}
