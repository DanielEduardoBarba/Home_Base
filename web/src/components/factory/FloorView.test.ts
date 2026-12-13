import { describe, expect, test } from 'bun:test'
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
})
