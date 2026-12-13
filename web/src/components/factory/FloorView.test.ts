import { afterEach, describe, expect, mock, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FloorView,
  clickUsagePauseOverrideApprove,
} from './FloorView'
import type { FactoryFloorDetail } from '../../lib/factoryApi'
import { postFactoryDanGate } from '../../lib/factoryApi'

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
        detail: detail({ usageOverride: false }),
        instanceLocked: false,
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

  test('clicking Allow start over usage pause posts dan-gates/usage', async () => {
    const src = readFileSync(join(import.meta.dir, 'FloorView.tsx'), 'utf8')
    expect(src).toMatch(
      /onClick=\{\(\) => \{\s*void clickUsagePauseOverrideApprove\(floor\.id/,
    )

    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Date.now() / 1000 + 60, csrfToken: 'csrf-floor-usage' })

    const calls: Array<{ url: string; init?: RequestInit }> = []
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify({ ok: true, gate: 'usage', floorId: 'fl_test' }), {
        status: 200,
      })
    }) as typeof fetch

    const onReload = mock(() => undefined)
    const busy: boolean[] = []
    await clickUsagePauseOverrideApprove('fl_test', {
      onReload,
      setBusy: (v) => {
        busy.push(v)
      },
      post: postFactoryDanGate,
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('/api/factory/floors/fl_test/dan-gates/usage')
    expect(String(calls[0]!.init?.method || 'GET').toUpperCase()).toBe('POST')
    expect(onReload).toHaveBeenCalled()
    expect(busy).toEqual([true, false])
  })
})
