import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatErrorTitle, queuedPhaseLabel, RECONNECTING_PHASE_LABEL } from './chatErrors'

const chatPanel = readFileSync(join(import.meta.dir, '../components/ChatPanel.tsx'), 'utf8')

describe('chat error titles come from the error source', () => {
  test('server label wins', () => {
    expect(chatErrorTitle({ label: 'Home Base error', source: 'homebase' })).toBe('Home Base error')
  })

  test('each source has its own title when no label is sent', () => {
    expect(chatErrorTitle({ source: 'homebase' })).toBe('Home Base error')
    expect(chatErrorTitle({ source: 'provider' })).toBe('Cursor/model provider error')
    expect(chatErrorTitle({ source: 'network' })).toBe('Network error')
    expect(chatErrorTitle({ source: 'timeout' })).toBe('Timeout')
  })

  test('an unattributed error is never called a Cursor error', () => {
    expect(chatErrorTitle({})).toBe('Agent error')
    expect(chatErrorTitle({ source: 'bogus', label: '   ' })).toBe('Agent error')
  })

  test('ChatPanel titles error notifications by source, not a fixed "Cursor error"', () => {
    expect(chatPanel).not.toContain("title: 'Cursor error'")
    expect(chatPanel).toContain('title: chatErrorTitle(msg)')
  })
})

describe('queued events', () => {
  test('a waiting prompt shows its position', () => {
    expect(queuedPhaseLabel(2)).toBe('queued (#2)')
    expect(queuedPhaseLabel('1')).toBe('queued (#1)')
  })

  test('end-of-run position 0 does not put the chat back into busy "queued (#?)"', () => {
    expect(queuedPhaseLabel(0)).toBeNull()
    expect(queuedPhaseLabel(undefined)).toBeNull()
    expect(chatPanel).not.toContain("`queued (#${msg.position || '?'})`")
  })
})

test('the reconnect notice names the hop that dropped', () => {
  expect(RECONNECTING_PHASE_LABEL).toContain('browser → Home Base')
  expect(chatPanel).toContain('RECONNECTING_PHASE_LABEL')
})
