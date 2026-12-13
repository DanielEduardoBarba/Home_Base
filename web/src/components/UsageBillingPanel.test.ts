import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { act, createElement } from 'react'
import { UsageBillingPanel } from './UsageBillingPanel'

beforeAll(() => {
  GlobalRegistrator.register()
})

afterAll(async () => {
  cleanup()
  // Let React's scheduler drain while happy-dom window still exists.
  await new Promise((r) => setTimeout(r, 0))
  GlobalRegistrator.unregister()
})

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  cleanup()
})

function mockApis(pause: Record<string, unknown>) {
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
            cursorModels: { label: 'Cursor Models', percent: 10, width: 10 },
            otherModels: { label: 'Other', percent: 1, width: 1 },
          },
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as typeof fetch
}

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
    // React decides input-event support when react-dom loads, which is before
    // this file's happy-dom register(). Call the panel's own onChange, then click Save.
    const propsKey = Object.keys(input).find((key) => key.startsWith('__reactProps'))
    const onChange = propsKey
      ? (input as unknown as Record<string, { onChange?: (event: { target: { value: string } }) => void }>)[
          propsKey
        ]?.onChange
      : undefined
    expect(typeof onChange).toBe('function')
    await act(async () => {
      onChange?.({ target: { value: '62' } })
    })
    await waitFor(() => {
      expect(input.value).toBe('62')
    })
    await act(async () => {
      fireEvent.click(save)
    })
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
})
