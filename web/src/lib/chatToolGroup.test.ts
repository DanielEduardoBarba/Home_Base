import { describe, expect, test } from 'bun:test'
import {
  groupChatMessages,
  isCollapsibleToolActivity,
  toolGroupSummary,
} from './chatToolGroup'
import type { ChatMsg } from './chatTypes'

function tool(partial: Partial<ChatMsg> & { id: string; name?: string; detail?: string }): ChatMsg {
  return {
    role: 'tool',
    at: Date.now(),
    text: '',
    tool: {
      name: partial.name || 'read',
      status: 'completed',
      detail: partial.detail,
    },
    ...partial,
  }
}

function file(partial: Partial<ChatMsg> & { id: string; path?: string }): ChatMsg {
  return {
    role: 'file',
    at: Date.now(),
    text: '',
    file: { path: partial.path || 'a.ts', action: 'write' },
    ...partial,
  }
}

describe('chatToolGroup', () => {
  test('collapses consecutive read/search/write into one group', () => {
    const msgs: ChatMsg[] = [
      { id: 'u1', role: 'user', text: 'go', at: 1 },
      tool({ id: 't1', name: 'read', detail: 'a.ts' }),
      tool({ id: 't2', name: 'grep', detail: 'foo' }),
      file({ id: 'f1', path: 'b.ts' }),
      { id: 'a1', role: 'assistant', text: 'done', at: 2 },
    ]
    const grouped = groupChatMessages(msgs)
    expect(grouped).toHaveLength(3)
    expect(grouped[0]!.kind).toBe('single')
    expect(grouped[1]!.kind).toBe('tool_group')
    if (grouped[1]!.kind === 'tool_group') {
      expect(grouped[1].messages).toHaveLength(3)
      const sum = toolGroupSummary(grouped[1].messages)
      expect(sum.title).toContain('3')
      expect(sum.counts).toMatch(/read|search|write/)
    }
    expect(grouped[2]!.kind).toBe('single')
  })

  test('leaves a lone tool as a single card', () => {
    const msgs = [tool({ id: 't1', name: 'read', detail: 'only.ts' })]
    const grouped = groupChatMessages(msgs)
    expect(grouped).toHaveLength(1)
    expect(grouped[0]!.kind).toBe('single')
  })

  test('does not collapse shell into file-activity groups', () => {
    const msgs = [
      tool({ id: 't1', name: 'read', detail: 'a.ts' }),
      tool({ id: 't2', name: 'shell', detail: 'ls' }),
      tool({ id: 't3', name: 'write', detail: 'b.ts' }),
    ]
    const grouped = groupChatMessages(msgs)
    expect(grouped.map((g) => g.kind)).toEqual(['single', 'single', 'single'])
    expect(isCollapsibleToolActivity(msgs[1]!)).toBe(false)
  })

  test('splits groups when a non-collapsible card interrupts', () => {
    const msgs = [
      tool({ id: 't1', name: 'read', detail: 'a.ts' }),
      tool({ id: 't2', name: 'read', detail: 'b.ts' }),
      { id: 'th', role: 'thinking', text: 'hmm', at: 1 },
      tool({ id: 't3', name: 'write', detail: 'c.ts' }),
      tool({ id: 't4', name: 'grep', detail: 'x' }),
    ]
    const grouped = groupChatMessages(msgs)
    expect(grouped.map((g) => g.kind)).toEqual([
      'tool_group',
      'single',
      'tool_group',
    ])
  })
})
