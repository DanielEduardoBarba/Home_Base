import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'

const realFetch = globalThis.fetch

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeAll(() => GlobalRegistrator.register())
beforeEach(async () => {
  const { setSession } = await import('../lib/auth')
  setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
  const mockFetch = (async (url: string | URL) => {
    const path = new URL(String(url), 'http://hb.test').pathname
    if (path !== '/api/projects/demo/cursor-jobs') return reply({}, 404)
    return reply({
      jobs: [
        {
          id: 'aabbccddeeff',
          projectId: 'demo',
          chatId: 'chat-1',
          status: 'running',
          prompt: 'quiet job',
          startedAt: Date.now() - 20 * 60_000,
          lastActivityAt: Date.now() - 16 * 60_000,
          idleSeconds: 960,
          idleWarning: true,
          progressState: 'idle_warning',
        },
      ],
    })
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

describe('Cursor job idle warning in Work', () => {
  test('shows last activity and idle warning for a quiet running job', async () => {
    const { CursorJobsPanel } = await import('./CursorJobsPanel')
    const view = render(createElement(CursorJobsPanel, { projectId: 'demo' }))
    await waitFor(() => expect(view.getByText(/Idle warning/)).toBeTruthy())
    expect(view.getByText(/idle 960s/)).toBeTruthy()
  })
})
