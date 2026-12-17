import { describe, expect, test } from 'bun:test'
import { formatUsageSpendingError, usagePlanUnavailableLabel } from './usageSpendingError'

describe('formatUsageSpendingError', () => {
  test('replaces raw not_authenticated with an actionable sign-in message', () => {
    const msg = formatUsageSpendingError('not_authenticated')
    expect(msg).not.toBe('not_authenticated')
    expect(msg.toLowerCase()).toContain('sign in')
    expect(msg.toLowerCase()).toContain('cursor')
  })

  test('maps Not authenticated / 401 variants', () => {
    expect(formatUsageSpendingError('Not authenticated').toLowerCase()).toContain('sign in')
    expect(formatUsageSpendingError('HTTP 401').toLowerCase()).toContain('sign in')
    expect(formatUsageSpendingError('unauthorized').toLowerCase()).toContain('sign in')
  })

  test('passes through unrelated errors', () => {
    expect(formatUsageSpendingError('Could not load Spending.')).toBe('Could not load Spending.')
  })

  test('plan card title becomes Sign in to Cursor on auth failures', () => {
    expect(usagePlanUnavailableLabel('not_authenticated')).toBe('Sign in to Cursor')
    expect(usagePlanUnavailableLabel('network down')).toBe('Plan unavailable')
  })
})
