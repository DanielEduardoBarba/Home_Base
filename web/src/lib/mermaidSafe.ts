// Safe Mermaid rendering for agent chat. Diagram text comes from AI output, so
// it is treated as untrusted: strict security level (no scripts, no click
// handlers, sanitized labels), and the SVG is shown through an <img> data URI
// so no markup from the diagram is ever inserted into the page DOM.

export const MERMAID_MAX_CHARS = 20000
export const MERMAID_MAX_LINES = 120

export type MermaidResult = { uri: string; width: number; height: number }

/** Replace HTML that makes label SVG invalid XML (<br>, <hr>, &nbsp;) with plain spaces. */
export function normalizeMermaid(code: string): string {
  return code
    .replace(/<\s*(br|hr)\s*\/?\s*>/gi, ' ')
    .replace(/&nbsp;/gi, ' ')
}

/** Natural size from the SVG viewBox, so the image is shown at readable scale. */
export function parseSvgSize(svg: string): { width: number; height: number } {
  const m = /viewBox="\s*[-\d.]+[ ,]+[-\d.]+[ ,]+([\d.]+)[ ,]+([\d.]+)\s*"/.exec(svg)
  const width = m ? Math.round(parseFloat(m[1])) : 0
  const height = m ? Math.round(parseFloat(m[2])) : 0
  return { width: width > 0 ? width : 600, height: height > 0 ? height : 400 }
}

function lineCount(code: string): number {
  return code.split('\n').filter((l) => l.trim()).length
}

export function isMermaidLang(className?: string): boolean {
  return /(^|\s)language-mermaid(\s|$)/i.test(className || '')
}

export function svgToDataUri(svg: string): string {
  const bytes = new TextEncoder().encode(svg)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return `data:image/svg+xml;base64,${btoa(bin)}`
}

let counter = 0
let initialized: Promise<typeof import('mermaid').default> | null = null

function loadMermaid() {
  if (!initialized) {
    initialized = import('mermaid').then((m) => {
      m.default.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'default',
        flowchart: { htmlLabels: false },
        maxTextSize: MERMAID_MAX_CHARS,
      })
      return m.default
    })
  }
  return initialized
}

const cache = new Map<string, MermaidResult>()
const CACHE_MAX = 50

export function getCachedMermaid(code: string): MermaidResult | undefined {
  return cache.get(code)
}

/** Returns the rendered diagram, or throws if invalid, too large, or the SVG is not valid XML. */
export async function renderMermaid(raw: string): Promise<MermaidResult> {
  const hit = cache.get(raw)
  if (hit) return hit
  if (raw.length > MERMAID_MAX_CHARS) throw new Error('diagram too large')
  if (lineCount(raw) > MERMAID_MAX_LINES) throw new Error('diagram too large')
  const code = normalizeMermaid(raw)
  const mermaid = await loadMermaid()
  await mermaid.parse(code) // throws on syntax errors
  const { svg } = await mermaid.render(`hb-mermaid-${++counter}`, code)
  // An <img> silently breaks on invalid XML; check first so we can fall back to code.
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  if (doc.getElementsByTagName('parsererror').length) throw new Error('invalid svg')
  const result = { uri: svgToDataUri(svg), ...parseSvgSize(svg) }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string)
  cache.set(raw, result)
  return result
}
