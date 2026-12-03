// Safe Mermaid rendering for agent chat. Diagram text comes from AI output, so
// it is treated as untrusted: strict security level (no scripts, no click
// handlers, sanitized labels), and the SVG is shown through an <img> data URI
// so no markup from the diagram is ever inserted into the page DOM.

export const MERMAID_MAX_CHARS = 20000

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

/** Returns an SVG data URI, or throws if the diagram is invalid or too large. */
export async function renderMermaidToDataUri(code: string): Promise<string> {
  if (code.length > MERMAID_MAX_CHARS) throw new Error('diagram too large')
  const mermaid = await loadMermaid()
  await mermaid.parse(code) // throws on syntax errors
  const { svg } = await mermaid.render(`hb-mermaid-${++counter}`, code)
  return svgToDataUri(svg)
}
