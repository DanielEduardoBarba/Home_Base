import { describe, expect, test } from 'bun:test'
import { isMermaidLang, svgToDataUri, MERMAID_MAX_CHARS, MERMAID_MAX_LINES, normalizeMermaid, parseSvgSize, renderMermaid } from './mermaidSafe'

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
    await expect(renderMermaid('graph TD\n' + 'A-->B\n'.repeat(MERMAID_MAX_CHARS))).rejects.toThrow('too large')
  })
  test('too many lines rejected before loading mermaid', async () => {
    await expect(renderMermaid('graph TD\n' + 'A-->B\n'.repeat(MERMAID_MAX_LINES + 1))).rejects.toThrow('too large')
  })
  test('normalizeMermaid strips br/hr/nbsp', () => {
    expect(normalizeMermaid('A[x<br/>y<br>z<BR />w&nbsp;v<hr>q]')).toBe('A[x y z w v q]')
  })
  test('parseSvgSize reads viewBox with fallback', () => {
    expect(parseSvgSize('<svg viewBox="0 0 439.5 1601.2">')).toEqual({ width: 440, height: 1601 })
    expect(parseSvgSize('<svg>')).toEqual({ width: 600, height: 400 })
  })
})
