import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// 1.26 (11): the Workers view must stay usable at 390px.
describe('Workers view mobile layout', () => {
  const css = readFileSync(join(import.meta.dir, '..', 'app', 'globals.css'), 'utf8')
  const panel = readFileSync(join(import.meta.dir, '..', 'components', 'bots', 'BotWorkersPanel.tsx'), 'utf8')
  test('rows stack and taps are 44px under 480px', () => {
    const block = css.slice(css.indexOf('Workers view on phones'))
    expect(block).toContain('@media (max-width: 480px)')
    expect(block).toContain('.hb-bots-workers .hb-bots-worker-row { flex-direction: column')
    expect(block).toContain('min-height: 44px')
  })
  test('panel uses the mobile classes and offers status + stop', () => {
    expect(panel).toContain('hb-bots-worker-row')
    expect(panel).toContain('hb-bots-worker-actions')
    expect(panel).toContain('workerStatusLabel(w)')
    expect(panel).toContain('Stop')
  })
})
