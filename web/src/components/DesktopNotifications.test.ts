import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'

const realFetch = globalThis.fetch
let enabled = false
let posts: Array<Record<string, unknown>> = []

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeAll(() => GlobalRegistrator.register())
beforeEach(async () => {
  enabled = false
  posts = []
  const { setSession } = await import('../lib/auth')
  setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    if (new URL(String(url), 'http://hb.test').pathname !== '/api/settings/desktop-notifications') return reply({}, 404)
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      posts.push(body)
      enabled = body.enabled === true
    }
    return reply({ enabled, changedAt: null, changedBy: null })
  }) as typeof fetch
  globalThis.fetch = mockFetch
  window.fetch = mockFetch
})
afterEach(() => cleanup())
afterAll(() => {
  cleanup()
  globalThis.fetch = realFetch
  window.fetch = realFetch
  GlobalRegistrator.unregister()
})

describe('Desktop notifications Settings toggle', () => {
  test('defaults off and the owner can turn host desktop notifications on', async () => {
    const { DesktopNotificationsSettings } = await import('./DesktopNotifications')
    const view = render(createElement(DesktopNotificationsSettings))
    const toggle = await waitFor(() => view.getByRole('switch', { name: 'Desktop notifications' }))
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
    expect(posts.at(-1)).toEqual({ enabled: true })
  })

  test('the control sits in Settings → Notifications', () => {
    expect(readFileSync(join(import.meta.dir, 'SettingsTab.tsx'), 'utf8')).toContain('<DesktopNotificationsSettings />')
  })
})
