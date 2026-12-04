import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BotSpendPanel } from './BotSpendPanel'
import { SPEND_CAP_BOUNDARY_NOTE } from '../../lib/botSpendForm'

describe('BotSpendPanel boundary note', () => {
  test('states plainly that the cap is checked per pass: turn cap exact, token cap may overshoot by one running pass', () => {
    const html = renderToStaticMarkup(createElement(BotSpendPanel, { botId: 'b1' }))
    expect(html).toContain('hb-bots-spend-boundary')
    expect(html).toContain('checked before each pass')
    expect(html).toContain('A turn cap is exact.')
    expect(html).toContain('A token cap can be exceeded by up to one pass that is already running')
    expect(SPEND_CAP_BOUNDARY_NOTE).toContain('A turn cap is exact.')
  })
})
