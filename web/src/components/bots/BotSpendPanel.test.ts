import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BotSpendPanel } from './BotSpendPanel'
import { SPEND_CAP_BOUNDARY_NOTE } from '../../lib/botSpendForm'

describe('BotSpendPanel boundary note', () => {
  test('states plainly that the cap is checked per pass: turn cap exact, token cap stops a running pass at the cap', () => {
    const html = renderToStaticMarkup(createElement(BotSpendPanel, { botId: 'b1' }))
    expect(html).toContain('hb-bots-spend-boundary')
    expect(html).toContain('checked before each pass')
    expect(html).toContain('A turn cap is exact.')
    expect(html).toContain('a token cap is exceeded by at most part of one model call')
    expect(html).toContain('tens of thousands of tokens')
    expect(SPEND_CAP_BOUNDARY_NOTE).toContain('A turn cap is exact.')
  })
})
