/**
 * 1.26.2 — empty Bots composer must start usable (~2–3 lines), not rows={1} tiny.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

const cssPath = join(import.meta.dir, '../app/globals.css')
const css = readFileSync(cssPath, 'utf8')

describe('hb-botchat-input composer height', () => {
  test('declares min-height and field-sizing like Agent chat', () => {
    const block = css.match(/\.hb-botchat-input\s*\{[^}]+\}/)
    expect(block).toBeTruthy()
    const body = block![0]
    expect(body).toMatch(/min-height:\s*2\.35rem/)
    expect(body).toMatch(/field-sizing:\s*content/)
    expect(body).toMatch(/max-height:\s*10\.5rem/)
  })
})
