import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'

const realFetch = globalThis.fetch

const historyItems = [
  {
    id: 'n3',
    ts: '2026-12-31T22:03:00.000Z',
    title: 'Ordinary on',
    body: 'stored after toggle',
    level: 'info',
    category: 'system',
    read: true,
    meta: {},
  },
  {
    id: 'n2',
    ts: '2026-12-31T22:02:00.000Z',
    title: 'Auth lockout',
    body: 'pin failed',
    level: 'error',
    category: 'security',
    read: true,
    meta: {},
  },
  {
    id: 'n1',
    ts: '2026-12-31T22:01:00.000Z',
    title: 'Ordinary off',
    body: 'still stored',
    level: 'info',
    category: 'system',
    read: true,
    meta: {},
  },
]

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
beforeEach(async () => {
  const { setSession } = await import('../lib/auth')
  setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
  const mockFetch = (async (url: string | URL) => {
    const parsed = new URL(String(url), 'http://hb.test')
    if (parsed.pathname !== '/api/notifications') {
      return new Response(JSON.stringify({}), { status: 404, headers: { 'content-type': 'application/json' } })
    }
    const history = parsed.searchParams.get('history') === 'true'
    const unreadOnly = parsed.searchParams.get('unreadOnly') === 'true'
    const items = history ? historyItems : unreadOnly ? [] : historyItems
    return new Response(
      JSON.stringify({ total: items.length, unread: 0, offset: 0, limit: 25, items }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch
  globalThis.fetch = mockFetch
  window.fetch = mockFetch
})
afterEach(() => cleanup())
afterAll(async () => {
  cleanup()
  await Bun.sleep(30)
  globalThis.fetch = realFetch
  if (typeof window !== 'undefined') window.fetch = realFetch
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister()
})

describe('in-app alert history', () => {
  test('History lists recorded alerts in order with title, body, and category', async () => {
    const { NotifyProvider, useNotify } = await import('../lib/NotifyContext')
    const { NotificationCenter } = await import('./NotificationCenter')

    function OpenHistory() {
      const { openInbox } = useNotify()
      return createElement(
        'button',
        { type: 'button', onClick: () => openInbox() },
        'Open alerts',
      )
    }

    const view = render(
      createElement(NotifyProvider, null, createElement(OpenHistory), createElement(NotificationCenter)),
    )
    fireEvent.click(view.getByRole('button', { name: 'Open alerts' }))
    fireEvent.click(await waitFor(() => view.getByRole('button', { name: 'History' })))
    const drawer = await waitFor(() => view.getByRole('dialog', { name: 'Alert history' }))
    const text = drawer.textContent || ''
    const onAt = text.indexOf('Ordinary on')
    const lockAt = text.indexOf('Auth lockout')
    const offAt = text.indexOf('Ordinary off')
    expect(onAt).toBeGreaterThanOrEqual(0)
    expect(lockAt).toBeGreaterThan(onAt)
    expect(offAt).toBeGreaterThan(lockAt)
    expect(text).toContain('stored after toggle')
    expect(text).toContain('pin failed')
    expect(text).toContain('still stored')
    expect(text).toContain('system')
    expect(text).toContain('security')
  })
})
