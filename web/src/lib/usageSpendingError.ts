/**
 * Map raw Spending/auth errors (including Cursor's `not_authenticated`) to
 * copy the Usage page can show without dumping machine codes.
 */
export function formatUsageSpendingError(error: string | null | undefined): string {
  const raw = String(error || '').trim()
  const key = raw.toLowerCase().replace(/[\s-]+/g, '_')
  if (
    !raw ||
    key === 'not_authenticated' ||
    key === 'unauthenticated' ||
    key === 'unauthorized' ||
    /\b401\b/.test(raw)
  ) {
    return 'Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage.'
  }
  if (/plan unavailable/i.test(raw)) {
    return 'Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage.'
  }
  return raw
}

/** Short plan-card title when Spending could not load. */
export function usagePlanUnavailableLabel(error: string | null | undefined): string {
  const formatted = formatUsageSpendingError(error)
  if (/session expired|sign in/i.test(formatted)) return 'Sign in to Cursor'
  return 'Plan unavailable'
}
