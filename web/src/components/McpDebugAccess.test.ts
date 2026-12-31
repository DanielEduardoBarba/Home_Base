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
let pinRequired = false
let posts: Array<Record<string, unknown>> = []

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

beforeAll(() => GlobalRegistrator.register())
beforeEach(async () => {
  enabled = false
  pinRequired = false
  posts = []
  const { setSession } = await import('../lib/auth')
  setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    if (new URL(String(url), 'http://hb.test').pathname !== '/api/settings/mcp-debug-access') return reply({}, 404)
    const audit: Array<Record<string, unknown>> = []
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      posts.push(body)
      if (body.enabled) {
        const ok = pinRequired ? body.ownerPin === '2468' && body.ownerPassword == null : body.ownerPassword === 'right' && body.ownerPin == null
        if (!ok) {
          return reply({ detail: { code: pinRequired ? 'bad_pin' : 'bad_password', message: pinRequired ? 'Incorrect PIN' : 'Invalid password' } }, 403)
        }
      }
      enabled = Boolean(body.enabled)
      audit.push({ at: Date.now(), kind: 'toggle', actorId: 'homebase', actorLabel: 'owner', action: 'set', target: 't', result: 'ok', from: !enabled, to: enabled })
    }
    return reply({ enabled, pinRequired, changedAt: null, changedBy: null, audit })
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

async function mount(child?: unknown) {
  const mod = await import('./McpDebugAccess')
  const inner = child ? createElement(mod.McpDebugAccessSettings) : createElement('p', null, 'app body')
  return { mod, view: render(createElement(mod.McpDebugAccessFrame, null, inner)) }
}

function passwordFields(root: ParentNode) {
  return [...root.querySelectorAll('input')].filter((el) => (el as HTMLInputElement).type === 'password')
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

  test('PIN set: enable opens a modal asking for Owner PIN and no password field', async () => {
    pinRequired = true
    const { view } = await mount(true)
    const toggle = await waitFor(() => view.getByRole('switch', { name: 'MCP debug access' }))
    expect(passwordFields(view.container)).toHaveLength(0)
    fireEvent.click(toggle)
    const dialog = await waitFor(() => view.getByRole('dialog'))
    expect(dialog.textContent).toMatch(/Owner PIN/)
    expect(view.getByLabelText('Owner PIN')).toBeTruthy()
    expect(view.queryByLabelText('Owner password')).toBeNull()
    expect(view.queryByLabelText('Home Base password')).toBeNull()
    expect(passwordFields(dialog).every((el) => (el as HTMLInputElement).getAttribute('aria-label') === 'Owner PIN')).toBe(true)

    const user = userEvent.setup({ document: dialog.ownerDocument })
    await user.type(view.getByLabelText('Owner PIN'), '2468')
    fireEvent.click(view.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(view.getByText(BANNER)).toBeTruthy())
    expect(posts.at(-1)).toEqual({ enabled: true, ownerPin: '2468' })
    expect(view.getByRole('switch', { name: 'MCP debug access' }).getAttribute('aria-checked')).toBe('true')
  })

  test('no PIN: enable opens the same modal asking for the owner password', async () => {
    pinRequired = false
    const { view } = await mount(true)
    const toggle = await waitFor(() => view.getByRole('switch', { name: 'MCP debug access' }))
    expect(passwordFields(view.container)).toHaveLength(0)
    expect(view.queryByLabelText('Home Base password')).toBeNull()
    fireEvent.click(toggle)
    await waitFor(() => view.getByRole('dialog'))
    expect(view.getByLabelText('Owner password')).toBeTruthy()
    expect(view.queryByLabelText('Owner PIN')).toBeNull()

    const user = userEvent.setup({ document: view.getByRole('dialog').ownerDocument })
    await user.type(view.getByLabelText('Owner password'), 'right')
    fireEvent.click(view.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(view.getByText(BANNER)).toBeTruthy())
    expect(posts.at(-1)).toEqual({ enabled: true, ownerPassword: 'right' })
  })

  test('wrong PIN or password keeps the toggle off, shows the error, and clears the field', async () => {
    pinRequired = true
    const { view } = await mount(true)
    fireEvent.click(await waitFor(() => view.getByRole('switch', { name: 'MCP debug access' })))
    const pin = (await waitFor(() => view.getByLabelText('Owner PIN'))) as HTMLInputElement
    const user = userEvent.setup({ document: pin.ownerDocument })
    await user.type(pin, '0000')
    fireEvent.click(view.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(view.getByRole('alert').textContent).toBe('Incorrect PIN'))
    expect(pin.value).toBe('')
    expect(view.queryByText(BANNER)).toBeNull()
    expect(view.getByRole('switch', { name: 'MCP debug access' }).getAttribute('aria-checked')).toBe('false')
    expect(view.queryByLabelText('Owner password')).toBeNull()
    expect(view.getByLabelText('Owner PIN')).toBeTruthy()
    cleanup()

    pinRequired = false
    const again = (await mount(true)).view
    fireEvent.click(await waitFor(() => again.getByRole('switch', { name: 'MCP debug access' })))
    const password = (await waitFor(() => again.getByLabelText('Owner password'))) as HTMLInputElement
    const user2 = userEvent.setup({ document: password.ownerDocument })
    await user2.type(password, 'wrong')
    fireEvent.click(again.getByRole('button', { name: 'Turn on' }))
    await waitFor(() => expect(again.getByRole('alert').textContent).toBe('Invalid password'))
    expect(password.value).toBe('')
    expect(again.queryByText(BANNER)).toBeNull()
  })

  test('cancel or close sends no request and leaves the toggle off', async () => {
    const { view } = await mount(true)
    fireEvent.click(await waitFor(() => view.getByRole('switch', { name: 'MCP debug access' })))
    await waitFor(() => view.getByRole('dialog'))
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull())
    expect(posts).toEqual([])
    expect(view.getByRole('switch', { name: 'MCP debug access' }).getAttribute('aria-checked')).toBe('false')

    fireEvent.click(view.getByRole('switch', { name: 'MCP debug access' }))
    await waitFor(() => view.getByRole('dialog'))
    fireEvent.keyDown(view.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull())
    expect(posts).toEqual([])
  })

  test('turning the toggle off needs no secret and updates the banner', async () => {
    enabled = true
    const { view } = await mount(true)
    const toggle = await waitFor(() => {
      const el = view.getByRole('switch', { name: 'MCP debug access' })
      expect(el.getAttribute('aria-checked')).toBe('true')
      expect((el as HTMLButtonElement).disabled).toBe(false)
      return el
    })
    await waitFor(() => expect(view.getByText(BANNER)).toBeTruthy())
    const user = userEvent.setup({ document: toggle.ownerDocument })
    await user.click(toggle)
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
    expect(posts.at(-1)).toEqual({ enabled: false })
    expect(view.queryByRole('dialog')).toBeNull()
    expect(view.queryByText(BANNER)).toBeNull()
  })

  test('banner wraps the signed-in app and the control sits in Settings', () => {
    expect(readFileSync(join(import.meta.dir, '../App.tsx'), 'utf8')).toMatch(/<McpDebugAccessFrame>\s*<AuthedApp \/>/)
    expect(readFileSync(join(import.meta.dir, 'SettingsTab.tsx'), 'utf8')).toContain('<McpDebugAccessSettings />')
  })
})
