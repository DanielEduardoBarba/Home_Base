import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CLOUD_AGENTS_CSS,
  CLOUD_AGENTS_LIST_PX,
  cloudAgentStatusLabel,
  cloudAgentsFixtureHtml,
  cloudAgentsLayout,
} from './cloudAgentsLayout'

describe('cloud agents layout', () => {
  test('390 is a stack and 1280 is a split with a 380px list', () => {
    expect(cloudAgentsLayout(390)).toBe('stack')
    expect(cloudAgentsLayout(1279)).toBe('stack')
    expect(cloudAgentsLayout(1280)).toBe('split')
    expect(CLOUD_AGENTS_LIST_PX).toBe(380)
    expect(CLOUD_AGENTS_CSS.includes('width:380px')).toBe(true)
    expect(CLOUD_AGENTS_CSS.includes('min-width: 1280px') || CLOUD_AGENTS_CSS.includes('min-width:1280px')).toBe(true)
  })

  test('archived agents are labeled', () => {
    expect(cloudAgentStatusLabel('ARCHIVED')).toBe('Archived')
    const html = cloudAgentsFixtureHtml()
    expect(html.includes('Archived')).toBe(true)
    expect(html.includes('data-testid="ca-list"')).toBe(true)
    expect(html.includes('data-testid="ca-detail"')).toBe(true)
    expect(html.includes('data-testid="ca-log"')).toBe(true)
  })

  test('the home card is gated on the cursor provider', () => {
    const dash = readFileSync(join(import.meta.dir, 'HomeDashboard.tsx'), 'utf8')
    expect(dash.includes('showCloudAgents')).toBe(true)
    expect(dash.includes("=== 'cursor'")).toBe(true)
    expect(dash.includes('Cloud Agents')).toBe(true)
  })
})
