import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement } from 'react'

const realFetch = globalThis.fetch

describe('SelfDeploySettings password errors', () => {
  beforeAll(() => {
    GlobalRegistrator.register()
  })

  afterEach(() => {
    cleanup()
  })

  afterAll(() => {
    cleanup()
    globalThis.fetch = realFetch
    GlobalRegistrator.unregister()
  })

  test('wrong password shows Incorrect password and clears the field', async () => {
    const { setSession, hasSession } = await import('../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url), 'http://hb.test').pathname
      if (path === '/api/self-deploy' && (init?.method || 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ enabled: false, privilegeInstalled: false, attempts: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ detail: { code: 'bad_password', message: 'Invalid password' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const { SelfDeploySettings } = await import('./SelfDeploySettings')
    const view = render(createElement(SelfDeploySettings))
    await waitFor(() => view.getByRole('button', { name: 'Enter password to turn self-deploy on' }))
    view.getByRole('button', { name: 'Enter password to turn self-deploy on' }).click()
    const button = await waitFor(() => view.getByRole('button', { name: 'Turn self-deploy on' }))
    expect(button).toHaveProperty('disabled', true)
    const input = view.container.querySelector('input[type="password"]') as HTMLInputElement
    const user = userEvent.setup({ document: input.ownerDocument })
    await user.type(input, 'wrong-password')
    expect(button).toHaveProperty('disabled', false)
    fireEvent.click(button)
    await waitFor(() => expect(view.getByText('Incorrect password')).toBeTruthy())
    expect(input.value).toBe('')
    expect(hasSession()).toBe(true)
  })

  test('a protection failure shows the server message and keeps the session', async () => {
    const { setSession, hasSession } = await import('../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url), 'http://hb.test').pathname
      if (path === '/api/self-deploy' && (init?.method || 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ enabled: false, privilegeInstalled: false, attempts: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({ detail: 'Enabling self-deploy refused: Home Base is not running as root' }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const { SelfDeploySettings } = await import('./SelfDeploySettings')
    const view = render(createElement(SelfDeploySettings))
    await waitFor(() => view.getByRole('button', { name: 'Enter password to turn self-deploy on' }))
    view.getByRole('button', { name: 'Enter password to turn self-deploy on' }).click()
    const button = await waitFor(() => view.getByRole('button', { name: 'Turn self-deploy on' }))
    const input = view.container.querySelector('input[type="password"]') as HTMLInputElement
    const user = userEvent.setup({ document: input.ownerDocument })
    await user.type(input, 'correct-password')
    fireEvent.click(button)
    await waitFor(() =>
      expect(view.getByText(/Enabling self-deploy refused: Home Base is not running as root/)).toBeTruthy(),
    )
    expect(hasSession()).toBe(true)
  })
})
