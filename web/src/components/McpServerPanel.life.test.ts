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
    if (path !== '/api/mcp-server') return reply({}, 404)
    return reply({
      enabled: true,
      features: {},
      featureMeta: [],
      endpointPath: '/mcp',
      url: null,
      version: '1.29.83',
      tokenCount: 1,
      tokens: [
        {
          id: 'tok_fake_life',
          prefix: 'hb_mcp_at_fake…',
          label: 'qa-verifier',
          createdAt: Date.now(),
          kind: 'connector',
          accessExpiresAt: Math.floor(Date.now() / 1000) + 1800,
          secondsRemaining: 1800,
          nearExpiry: true,
        },
      ],
      catalog: { allowed: [], disabled: [], humanOnly: [], features: {} },
      clientConfigs: { cursorMcpJson: '{}', genericUrl: '/mcp' },
      grokGuide: '',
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

describe('MCP token remaining life in Settings', () => {
  test('lists remaining life for a connector and never shows a token secret', async () => {
    const { McpServerPanel } = await import('./McpServerPanel')
    const view = render(createElement(McpServerPanel))
    await waitFor(() => expect(view.getByText('qa-verifier')).toBeTruthy())
    expect(view.getByText(/remaining/i).textContent || '').toMatch(/30m remaining|Near expiry/)
    expect(view.container.textContent || '').not.toMatch(/hb_mcp_at_[A-Za-z0-9_-]{20,}/)
  })
})
