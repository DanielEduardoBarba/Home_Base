/**
 * Chat open window and scroll-up paging. The first paint stays at 50 messages;
 * older pages load only when the reader asks (scroll up or Load earlier).
 */

export const CHAT_PAGE_SIZE = 50
/** How close to the top counts as scrolling up for the next page. */
export const CHAT_SCROLL_LOAD_PX = 80

export function chatHasOlder(opts: {
  historyTotal?: number | null
  loaded: number
  historyFrom?: number
  historyDone?: boolean
}): boolean {
  if (opts.historyDone) return false
  if ((opts.historyFrom ?? 0) > 0) return true
  return typeof opts.historyTotal === 'number' && opts.loaded < opts.historyTotal
}

export function shouldLoadOlderOnScroll(opts: {
  scrollTop: number
  hasMore: boolean
  inFlight: boolean
  opening?: boolean
}): boolean {
  if (opts.opening || opts.inFlight || !opts.hasMore) return false
  return opts.scrollTop <= CHAT_SCROLL_LOAD_PX
}

export function historyFromLoaded(loaded: number, total?: number | null): number {
  if (typeof total !== 'number' || !Number.isFinite(total)) return 0
  return loaded >= total ? 0 : Math.max(0, total - loaded)
}
