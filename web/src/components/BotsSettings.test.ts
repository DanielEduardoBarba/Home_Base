import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BotsSettings, VERIFY_FROM_DEPTH3_LABEL } from './BotsSettings'

describe('BotsSettings verify-from-depth-3', () => {
  test('the opt-in checkbox renders with a plain cost note', () => {
    const html = renderToStaticMarkup(createElement(BotsSettings))
    expect(html).toContain('hb-bots-verify3')
    expect(html).toContain('Double-check finished work from depth 3 up')
    expect(VERIFY_FROM_DEPTH3_LABEL).toContain('uses more AI')
  })
})
