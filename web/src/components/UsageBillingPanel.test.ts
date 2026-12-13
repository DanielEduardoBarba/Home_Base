import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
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
    expect(queryByTestId('usage-pause-percent')).toBeNull()
    expect(queryByTestId('usage-pause-save')).toBeNull()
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
