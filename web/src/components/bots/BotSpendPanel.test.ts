import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BotSpendPanel } from './BotSpendPanel'
import { MIN_TOKEN_CAP, SPEND_CAP_BOUNDARY_NOTE, spendBodyFromDraft } from '../../lib/botSpendForm'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('BotSpendPanel boundary note', () => {
  test('states the real numbers: 50,000 minimum, ~17,000 per call, checked before every model call, turn cap exact', () => {
    const html = renderToStaticMarkup(createElement(BotSpendPanel, { botId: 'b1' }))
    expect(html).toContain('hb-bots-spend-boundary')
    expect(html).toContain('Before EVERY model call')
    expect(html).toContain('A turn cap is exact.')
    expect(html).toContain('at least 50,000 tokens')
    expect(html).toContain('about 17,000')
    expect(SPEND_CAP_BOUNDARY_NOTE).toContain('A turn cap is exact.')
  })
})

describe('token cap minimum in the form', () => {
  const draft = (maxTokens: string, maxTurns = '') => ({ period: 'day' as const, maxTokens, maxTurns })
  test('a new cap below 50,000 is refused with the turn-cap alternative; 50,000 and up pass', () => {
    const bad = spendBodyFromDraft(draft('20,000'))
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toMatch(/below 50,000.*turn cap/)
    expect(spendBodyFromDraft(draft(String(MIN_TOKEN_CAP))).ok).toBe(true)
    expect(spendBodyFromDraft(draft('120000')).ok).toBe(true)
    expect(spendBodyFromDraft(draft('', '5')).ok).toBe(true) // turn cap only
  })
  test('an existing sub-50,000 cap can be re-saved unchanged but not edited to another low value', () => {
    expect(spendBodyFromDraft(draft('30000'), 30000).ok).toBe(true)
    expect(spendBodyFromDraft(draft('25000'), 30000).ok).toBe(false)
  })
})

describe('warning for an existing low cap (mobile-safe)', () => {
  test('the panel renders the server warning as an alert and the CSS wraps it at 390px', () => {
    const src = readFileSync(join(import.meta.dir, 'BotSpendPanel.tsx'), 'utf8')
    expect(src).toContain('hb-bots-spend-warning')
    expect(src).toContain("role=\"alert\"")
    const css = readFileSync(join(import.meta.dir, '../../app/globals.css'), 'utf8')
    expect(css).toMatch(/\.hb-bots-spend-warning[^}]*overflow-wrap: anywhere/)
  })
})
