import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

describe('self-deploy credential errors', () => {
  beforeAll(() => {
    GlobalRegistrator.register()
  })

  afterAll(() => {
    GlobalRegistrator.unregister()
  })

  test('wrong owner password does not clear the session', async () => {
    const { api } = await import('./api')
    const { hasSession, setSession } = await import('./auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: { code: 'bad_password', message: 'Invalid password' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    try {
      await expect(api.setSelfDeploy({ enabled: true, ownerPassword: 'wrong' })).rejects.toMatchObject({
        status: 403,
      })
      expect(hasSession()).toBe(true)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('a 401 bad_password re-auth also keeps the session', async () => {
    const { api } = await import('./api')
    const { hasSession, setSession } = await import('./auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: { code: 'bad_password', message: 'Incorrect password' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch
    try {
      await expect(api.setSelfDeploy({ enabled: true, ownerPassword: 'wrong' })).rejects.toMatchObject({
        status: 401,
      })
      expect(hasSession()).toBe(true)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
