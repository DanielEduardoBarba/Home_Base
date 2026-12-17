import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, render, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createElement } from 'react'
import { UsageBillingPanel } from './UsageBillingPanel'

let domFetch: typeof fetch

beforeAll(() => {
  GlobalRegistrator.register()
  domFetch = globalThis.fetch
})

afterAll(async () => {
  cleanup()
  // Let React's scheduler drain while happy-dom window still exists.
  await new Promise((r) => setTimeout(r, 0))
  GlobalRegistrator.unregister()
})

const realFetch = globalThis.fetch
const NativeResponse = globalThis.Response

afterEach(() => {
  globalThis.fetch = realFetch
  cleanup()
})

function mockApis(pause: Record<string, unknown>, cursorPercent: number | null = 10) {
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url)
    if (u.includes('/api/factory/usage-pause')) {
      return new Response(JSON.stringify(pause), { status: 200 })
    }
    if (u.includes('/api/usage')) {
      return new Response(
        JSON.stringify({
          spending: {
            ok: true,
            planName: 'Ultra',
            price: '$200/mo',
            cursorModels: { label: 'Cursor Models', percent: cursorPercent, width: cursorPercent ?? 0 },
            otherModels: { label: 'Other', percent: 1, width: 1 },
          },
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as typeof fetch
}

describe('UsageBillingPanel spending meters', () => {
  test('a missing reading is unknown, not an empty allowance', async () => {
    mockApis({ status: 'ok', percent: 55 }, null)
    const { findByText, queryByText } = render(createElement(UsageBillingPanel))
    expect(await findByText('Unknown')).toBeTruthy()
    expect(queryByText('0% used')).toBeNull()
    expect(queryByText('1% used')).toBeTruthy()
  })

  test('an actual zero is still reported', async () => {
    mockApis({ status: 'ok', percent: 55 }, 0)
    const { findByText, queryByText } = render(createElement(UsageBillingPanel))
    expect(await findByText('0% used')).toBeTruthy()
    expect(queryByText('Unknown')).toBeNull()
  })

  test('not_authenticated shows a clear sign-in message, not the raw code', async () => {
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/api/factory/usage-pause')) {
        return new Response(JSON.stringify({ status: 'ok', percent: 40 }), { status: 200 })
      }
      if (u.includes('/api/usage')) {
        return new Response(
          JSON.stringify({
            spending: {
              ok: false,
              error: 'not_authenticated',
              planName: null,
              cursorModels: { label: 'Cursor Models', percent: null, width: 0 },
              otherModels: { label: 'Other', percent: null, width: 0 },
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const { findByTestId, findByText, queryByText } = render(createElement(UsageBillingPanel))
    const alert = await findByTestId('usage-spending-error')
    expect(alert.textContent || '').not.toBe('not_authenticated')
    expect((alert.textContent || '').toLowerCase()).toContain('sign in')
    expect(await findByText('Sign in to Cursor')).toBeTruthy()
    expect(queryByText('not_authenticated')).toBeNull()
  })
})

describe('UsageBillingPanel usage pause', () => {
  test('corrupt pause API shows UNKNOWN and file unreadable note, never 40', async () => {
    mockApis({
      status: 'UNKNOWN',
      note: 'file unreadable',
      default: 40,
    })
    const { getByTestId, queryByTestId, findByTestId } = render(
      createElement(UsageBillingPanel),
    )
    expect(await findByTestId('usage-pause-unknown')).toBeTruthy()
    expect(getByTestId('usage-pause-status').textContent).toBe('UNKNOWN')
    expect(getByTestId('usage-pause-note').textContent).toBe('file unreadable')
    const percent = queryByTestId('usage-pause-percent') as HTMLInputElement | null
    expect(percent).toBeTruthy()
    expect(percent?.value).not.toBe('40')
    expect(queryByTestId('usage-pause-save')).toBeTruthy()
  })

  test('UNKNOWN keeps the pause input and Save; Save sends the percent and updates the UI', async () => {
    const requests: Array<{ url: string; method: string; body: string | null }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method || 'GET').toUpperCase()
      const body = init?.body == null ? null : String(init.body)
      requests.push({ url, method, body })
      if (url.includes('/api/factory/usage-pause') && method === 'PUT') {
        const parsed = JSON.parse(body || '{}') as { percent?: number }
        return new Response(
          JSON.stringify({ status: 'ok', percent: parsed.percent, default: 40 }),
          { status: 200 },
        )
      }
      if (url.includes('/api/factory/usage-pause')) {
        return new Response(
          JSON.stringify({ status: 'UNKNOWN', note: 'file unreadable', default: 40 }),
          { status: 200 },
        )
      }
      if (url.includes('/api/usage')) {
        return new Response(
          JSON.stringify({
            spending: {
              ok: true,
              planName: 'Ultra',
              price: '$200/mo',
              cursorModels: { label: 'Cursor Models', percent: 10, width: 10 },
              otherModels: { label: 'Other', percent: 1, width: 1 },
            },
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const { findByTestId, getByTestId, queryByTestId, getByText } = render(
      createElement(UsageBillingPanel),
    )
    expect(await findByTestId('usage-pause-status')).toBeTruthy()
    const input = (await findByTestId('usage-pause-percent')) as HTMLInputElement
    const save = await findByTestId('usage-pause-save')
    const user = userEvent.setup({ document: input.ownerDocument })
    await user.type(input, '62')
    await waitFor(() => {
      expect(input.value).toBe('62')
    })
    await user.click(save)
    const put = requests.find(
      (row) => row.method === 'PUT' && row.url.includes('/api/factory/usage-pause'),
    )
    expect(put).toBeTruthy()
    expect(JSON.parse(put?.body || 'null')).toEqual({ percent: 62 })
    await waitFor(() => {
      expect(getByText('Saved · pause at 62%')).toBeTruthy()
    })
    expect((getByTestId('usage-pause-percent') as HTMLInputElement).value).toBe('62')
    expect(queryByTestId('usage-pause-status')).toBeNull()
    expect(getByTestId('usage-pause-save')).toBeTruthy()
  })

  test('valid pause file shows its percent', async () => {
    mockApis({ status: 'ok', percent: 55, default: 40 })
    const { findByTestId } = render(createElement(UsageBillingPanel))
    const input = (await findByTestId('usage-pause-percent')) as HTMLInputElement
    await waitFor(() => {
      expect(input.value).toBe('55')
    })
  })

  function jsonResponse(body: unknown, status = 200) {
    return new NativeResponse(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }

  function startPauseServer(putStatus: number) {
    return Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/api/usage') {
          return jsonResponse({
            spending: {
              ok: true,
              planName: 'Ultra',
              price: '$200/mo',
              cursorModels: { label: 'Cursor Models', percent: 10, width: 10 },
              otherModels: { label: 'Other', percent: 1, width: 1 },
            },
          })
        }
        if (url.pathname === '/api/factory/usage-pause' && req.method === 'PUT') {
          if (putStatus >= 400) {
            return jsonResponse({ detail: 'pause file could not be saved' }, putStatus)
          }
          const parsed = (await req.json()) as { percent?: number }
          return jsonResponse({ status: 'ok', percent: parsed.percent, default: 40 })
        }
        if (url.pathname === '/api/factory/usage-pause') {
          return jsonResponse({ status: 'UNKNOWN', note: 'file unreadable', default: 40 })
        }
        return jsonResponse({ detail: 'not found' }, 404)
      },
    })
  }

  function useServerFetch(origin: string) {
    const base = origin.endsWith('/') ? origin : `${origin}/`
    window.location.href = base
    globalThis.fetch = domFetch
  }

  async function typePause(input: HTMLInputElement, value: string) {
    const user = userEvent.setup({ document: input.ownerDocument })
    await user.type(input, value)
    await waitFor(() => {
      expect(input.value).toBe(value)
    })
    return user
  }

  test('Save shows a PUT 500 and keeps the typed percent', async () => {
    const server = startPauseServer(500)
    try {
      useServerFetch(`http://127.0.0.1:${server.port}`)
      const { findByTestId, getByText, queryByText, getByTestId } = render(
        createElement(UsageBillingPanel),
      )
      const input = (await findByTestId('usage-pause-percent')) as HTMLInputElement
      await waitFor(() => {
        expect(document.body.textContent || '').toContain('Ultra')
        expect(input.value).toBe('')
      })
      const user = await typePause(input, '73')
      await user.click(await findByTestId('usage-pause-save'))
      await waitFor(() => {
        expect(getByText('pause file could not be saved')).toBeTruthy()
      })
      expect(queryByText(/Saved ·/)).toBeNull()
      expect((getByTestId('usage-pause-percent') as HTMLInputElement).value).toBe('73')
      expect((getByTestId('usage-pause-save') as HTMLButtonElement).disabled).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test('Save shows a network reject and keeps the typed percent', async () => {
    const server = startPauseServer(200)
    try {
      useServerFetch(`http://127.0.0.1:${server.port}`)
      const { findByTestId, getByTestId, queryByText } = render(createElement(UsageBillingPanel))
      const input = (await findByTestId('usage-pause-percent')) as HTMLInputElement
      await waitFor(() => {
        expect(document.body.textContent || '').toContain('Ultra')
        expect(input.value).toBe('')
      })
      const user = await typePause(input, '73')
      server.stop(true)
      await user.click(await findByTestId('usage-pause-save'))
      await waitFor(() => {
        const shown = document.body.textContent || ''
        expect(shown).toMatch(/ECONNREFUSED/)
        expect(shown).not.toMatch(/Saved ·/)
      })
      expect(queryByText(/Saved ·/)).toBeNull()
      expect((getByTestId('usage-pause-percent') as HTMLInputElement).value).toBe('73')
      expect((getByTestId('usage-pause-save') as HTMLButtonElement).disabled).toBe(false)
    } finally {
      server.stop(true)
    }
  })
})
