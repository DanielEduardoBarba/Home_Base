import { afterEach, describe, expect, test } from 'bun:test'
import { createFactoryFloor, fetchFloors } from './factoryApi'

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('factoryApi', () => {
  test('lists floors and creates with a CSRF header and no host', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      const path = String(url)
      if (path.endsWith('/api/factory/floors') && init?.method === 'POST') {
        return new Response(JSON.stringify({ floor: { id: 'fl_1', name: 'N' }, manager: null }), { status: 200 })
      }
      return new Response(JSON.stringify({ floors: [] }), { status: 200 })
    }) as typeof fetch

    const { setSession } = await import('./auth')
    setSession({ expiresAt: Date.now() / 1000 + 60, csrfToken: 'csrf-test' })

    await fetchFloors(false)
    expect(calls[0]!.url).toBe('/api/factory/floors')
    expect(calls[0]!.url).not.toMatch(/localhost|127\.0\.0\.1/)

    await createFactoryFloor({ name: 'N', idea: 'I', isDevcon1: true })
    const headers = calls[1]!.init?.headers as Record<string, string>
    expect(headers['X-CSRF-Token']).toBe('csrf-test')
    expect(String(calls[1]!.url)).toBe('/api/factory/floors')
  })
})