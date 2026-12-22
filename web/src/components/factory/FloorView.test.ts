import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FloorView } from './FloorView'
import type { FactoryFloorDetail } from '../../lib/factoryApi'

function detail(over: Partial<FactoryFloorDetail> = {}): FactoryFloorDetail {
  return {
    floor: {
      id: 'fl_test',
      slug: 'test',
      name: 'Test Floor',
      idea: 'idea',
      isDevcon1: true,
      status: 'active',
      stage: 'feasibility',
      settings: {},
    },
    team: [],
    spend: { tokens: 0, turns: 0 },
    spendCap: null,
    usageOverride: false,
    blocked: false,
    progress: {
      percentVerified: 0,
      eta: { range: null, confidence: 'unknown' },
    },
    ...over,
  }
}

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  cleanup()
})

describe('FloorView usage by source', () => {
  test('renders by-source token breakdown from jobUsage', () => {
    const html = renderToStaticMarkup(
      createElement(FloorView, {
        detail: detail({
          jobUsage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 100,
            complete: true,
            bySource: { cursor: 60, grok: 30, other: 5, unknown: 5 },
            bySourceDisplay: { cursor: 60, grok: 30, other: 5, unknown: 5 },
            jobs: [],
            overCap: [],
          },
        }),
        instanceLocked: false,
        mode: 'advanced',
        reloadToken: 0,
        onBack: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        onAdd: async () => undefined,
        onReload: () => undefined,
      }),
    )
    expect(html).toContain('data-testid="floor-job-usage-by-source"')
    expect(html).toContain('Job tokens 100')
    expect(html).toContain('by source cursor 60 / grok 30 / other 5 / unknown 5')
  })

  test('pending producer sources show no data source yet instead of silent 0', () => {
    const html = renderToStaticMarkup(
      createElement(FloorView, {
        detail: detail({
          jobUsage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 20,
            complete: true,
            bySource: { cursor: 20, grok: 0, other: 0, unknown: 0 },
            bySourceDisplay: {
              cursor: 20,
              grok: 'no data source yet',
              other: 'no data source yet',
              unknown: 0,
            },
            jobs: [],
            overCap: [],
          },
        }),
        instanceLocked: false,
        mode: 'advanced',
        reloadToken: 0,
        onBack: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        onAdd: async () => undefined,
        onReload: () => undefined,
      }),
    )
    expect(html).toContain('by source cursor 20')
    expect(html).toContain('grok no data source yet')
    expect(html).toContain('other no data source yet')
    expect(html).toContain('unknown 0')
    expect(html).not.toContain('grok 0')
    expect(html).not.toContain('other 0')
  })
})

describe('FloorView usage pause override', () => {
  test('shows Allow start over usage pause when override is off', () => {
    const html = renderToStaticMarkup(
      createElement(FloorView, {
        detail: detail({ usageOverride: false, usageStartGated: true }),
        instanceLocked: false,
        mode: 'advanced',
        reloadToken: 0,
        onBack: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        onAdd: async () => undefined,
        onReload: () => undefined,
      }),
    )
    expect(html).toContain('Allow start over usage pause')
    expect(html).toContain('data-testid="floor-usage-override-approve"')
    expect(html).not.toContain('Usage pause override on')
  })

  test('shows override-on label when usageOverride is true', () => {
    const html = renderToStaticMarkup(
      createElement(FloorView, {
        detail: detail({ usageOverride: true }),
        instanceLocked: false,
        mode: 'advanced',
        reloadToken: 0,
        onBack: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        onAdd: async () => undefined,
        onReload: () => undefined,
      }),
    )
    expect(html).toContain('Usage pause override on')
    expect(html).toContain('data-testid="floor-usage-override"')
    expect(html).not.toContain('Allow start over usage pause')
  })

  test('override button absent when start is not gated', () => {
    const html = renderToStaticMarkup(
      createElement(FloorView, {
        detail: detail({ usageOverride: false, usageStartGated: false }),
        instanceLocked: false,
        mode: 'advanced',
        reloadToken: 0,
        onBack: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        onAdd: async () => undefined,
        onReload: () => undefined,
      }),
    )
    expect(html).not.toContain('Allow start over usage pause')
    expect(html).not.toContain('data-testid="floor-usage-override-approve"')
  })

  describe('DOM click', () => {
    beforeAll(() => {
      GlobalRegistrator.register()
    })

    afterAll(() => {
      cleanup()
      GlobalRegistrator.unregister()
    })

    test('clicking Allow start over usage pause posts dan-gates/usage with source dan', async () => {
      const { setSession } = await import('../../lib/auth')
      setSession({ expiresAt: Date.now() / 1000 + 60, csrfToken: 'csrf-floor-usage' })

      const calls: Array<{ url: string; init?: RequestInit }> = []
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const href = String(url)
        calls.push({ url: href, init })
        if (href.includes('/ledger')) {
          return new Response(JSON.stringify({ entries: [] }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true, gate: 'usage', floorId: 'fl_test' }), {
          status: 200,
        })
      }) as typeof fetch

      const onReload = mock(() => undefined)
      const { getByTestId } = render(
        createElement(FloorView, {
          detail: detail({ usageOverride: false, usageStartGated: true }),
          instanceLocked: false,
          mode: 'advanced',
          reloadToken: 0,
          onBack: () => undefined,
          onArchive: () => undefined,
          onRestore: () => undefined,
          onAdd: async () => undefined,
          onReload,
        }),
      )

      fireEvent.click(getByTestId('floor-usage-override-approve'))

      await waitFor(() => {
        expect(calls.length).toBeGreaterThanOrEqual(1)
      })

      const gateCall = calls.find((c) => c.url.includes('/dan-gates/usage'))
      expect(gateCall).toBeTruthy()
      expect(String(gateCall!.init?.method || 'GET').toUpperCase()).toBe('POST')
      const body = JSON.parse(String(gateCall!.init?.body || '{}')) as { source?: string }
      expect(body.source).toBe('dan')
      expect(onReload).toHaveBeenCalled()
      cleanup()
      // Let React's scheduler drain while happy-dom window still exists.
      await new Promise((r) => setTimeout(r, 0))
    })
  })
})
