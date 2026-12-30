import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'

const realFetch = globalThis.fetch
const BANNER = 'MCP debug access ON'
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
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (new URL(String(url), 'http://hb.test').pathname !== '/api/settings/mcp-debug-access') return reply({}, 404)
    const audit = []
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      if (body.enabled && body.ownerPassword !== 'right') {
        return reply({ detail: { code: 'bad_password', message: 'Invalid password' } }, 403)
      }
      enabled = body.enabled
      audit.push({ at: Date.now(), kind: 'toggle', actorId: 'homebase', actorLabel: 'owner', action: 'set', target: 't', result: 'ok', from: !enabled, to: enabled })
    }
    return reply({ enabled, changedAt: null, changedBy: null, audit })
  }) as typeof fetch
})
afterEach(() => cleanup())
afterAll(() => {
  cleanup()
  globalThis.fetch = realFetch
  GlobalRegistrator.unregister()
})

async function mount(child?: unknown) {
  const mod = await import('./McpDebugAccess')
  const inner = child ? createElement(mod.McpDebugAccessSettings) : createElement('p', null, 'app body')
  return { mod, view: render(createElement(mod.McpDebugAccessFrame, null, inner)) }
}

describe('MCP debug access UI', () => {
  test('banner shows on load while on and is hidden while off', async () => {
    enabled = true
    const { view } = await mount()
    await waitFor(() => expect(view.getByRole('status').textContent).toContain(BANNER))
    expect(view.queryByRole('button')).toBeNull()
    expect(view.getByText('app body')).toBeTruthy()
    cleanup()
    enabled = false
    const off = (await mount()).view
    await new Promise((r) => setTimeout(r, 20))
    expect(off.queryByText(BANNER)).toBeNull()
  })

  test('Settings control needs the password and updates the banner both ways', async () => {
    const { view } = await mount(true)
    const input = (await waitFor(() => view.getByLabelText('Home Base password'))) as HTMLInputElement
    const turnOn = view.getByRole('button', { name: 'Turn MCP debug access on' })
    expect(turnOn).toHaveProperty('disabled', true)
    const user = userEvent.setup({ document: input.ownerDocument })

    await user.type(input, 'wrong')
    fireEvent.click(turnOn)
    await waitFor(() => expect(view.getByRole('alert').textContent).toBe('Invalid password'))
    expect(view.queryByText(BANNER)).toBeNull()

    await user.type(input, 'right')
    fireEvent.click(turnOn)
    await waitFor(() => expect(view.getByText(BANNER)).toBeTruthy())
    expect(view.getByText(/homebase · off → on/)).toBeTruthy()

    fireEvent.click(view.getByRole('button', { name: 'Turn MCP debug access off' }))
    await waitFor(() => expect(view.queryByText(BANNER)).toBeNull())
    expect(posts.at(-1)).toEqual({ enabled: false })
  })

  test('banner wraps the signed-in app and the control sits in Settings', () => {
    expect(readFileSync(join(import.meta.dir, '../App.tsx'), 'utf8')).toMatch(/<McpDebugAccessFrame>\s*<AuthedApp \/>/)
    expect(readFileSync(join(import.meta.dir, 'SettingsTab.tsx'), 'utf8')).toContain('<McpDebugAccessSettings />')
  })
})
