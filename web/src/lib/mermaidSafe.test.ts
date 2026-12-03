import { describe, expect, test } from 'bun:test'
import { isMermaidLang, svgToDataUri, MERMAID_MAX_CHARS, renderMermaidToDataUri } from './mermaidSafe'

describe('mermaidSafe', () => {
  test('detects mermaid fences only', () => {
    expect(isMermaidLang('language-mermaid')).toBe(true)
    expect(isMermaidLang('language-Mermaid')).toBe(true)
    expect(isMermaidLang('language-js')).toBe(false)
    expect(isMermaidLang('language-mermaidx')).toBe(false)
    expect(isMermaidLang(undefined)).toBe(false)
  })
  test('data uri round-trips unicode and big svg', () => {
    const svg = '<svg>' + 'é→'.repeat(20000) + '</svg>'
    const uri = svgToDataUri(svg)
    expect(uri.startsWith('data:image/svg+xml;base64,')).toBe(true)
    const back = new TextDecoder().decode(Uint8Array.from(atob(uri.split(',')[1]), (c) => c.charCodeAt(0)))
    expect(back).toBe(svg)
  })
  test('oversized diagram is rejected before loading mermaid', async () => {
    await expect(renderMermaidToDataUri('graph TD\n' + 'A-->B\n'.repeat(MERMAID_MAX_CHARS))).rejects.toThrow('too large')
  })
})
