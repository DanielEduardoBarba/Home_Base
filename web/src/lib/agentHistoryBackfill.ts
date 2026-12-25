/**
 * Agent chat history load UX. Older pages stay unloaded until the reader
 * asks; the bar is only for that in-flight page. ChatPanel does the I/O.
 */
import { HISTORY_PAGE_TIMEOUT_MS } from './botHistoryBackfill'

export { HISTORY_PAGE_TIMEOUT_MS }

/** The progress bar shows only while a requested older page is in flight. */
export function agentHistoryView(opts: {
  workspaceReady: boolean
  hasActive: boolean
  total: number | null | undefined
  loaded: number
  from: number
  error: string | null
  loadingOlder?: boolean
}): { showBar: boolean; showError: boolean } {
  const loading = opts.workspaceReady && opts.hasActive && !!opts.loadingOlder
  return { showBar: loading && !opts.error, showError: !!opts.error && opts.workspaceReady && opts.hasActive }
}
