import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatPrefsRestoreState, lastChatModel } from './chatModelRestore'

describe('lastChatModel', () => {
  test('prefers the tab model over older bubbles', () => {
    expect(
      lastChatModel({
        model: 'astra',
        messages: [{ role: 'user', model: 'auto' }],
      }),
    ).toBe('astra')
  })

  test('falls back to the last user prompt model', () => {
    expect(
      lastChatModel({
        messages: [
          { role: 'user', model: 'composer-2.5' },
          { role: 'assistant' },
          { role: 'user', model: 'astra' },
        ],
      }),
    ).toBe('astra')
  })

  test('returns empty when the chat has never recorded a model', () => {
    expect(lastChatModel({ messages: [{ role: 'user' }] })).toBe('')
    expect(lastChatModel(null)).toBe('')
  })
})

describe('chatPrefsRestoreState', () => {
  test('waits for tab.model after a partial HTTP hydrate', () => {
    const first = chatPrefsRestoreState('', 'chat-1', '')
    expect(first).toEqual({ skip: false, nextKey: 'chat-1:partial' })
    expect(chatPrefsRestoreState(first.nextKey, 'chat-1', '')).toEqual({
      skip: true,
      nextKey: 'chat-1:partial',
    })
    expect(chatPrefsRestoreState(first.nextKey, 'chat-1', 'astra')).toEqual({
      skip: false,
      nextKey: 'chat-1:full',
    })
  })

  test('does not clobber a restored chat on later workspace refreshes', () => {
    expect(chatPrefsRestoreState('chat-1:full', 'chat-1', 'auto')).toEqual({
      skip: true,
      nextKey: 'chat-1:full',
    })
  })

  test('restores again when switching chats', () => {
    expect(chatPrefsRestoreState('chat-1:full', 'chat-2', 'astra')).toEqual({
      skip: false,
      nextKey: 'chat-2:full',
    })
  })
})

describe('ChatPanel restores per-chat model after tabs load', () => {
  test('restore depends on tabs, not only activeId', () => {
    const src = readFileSync(join(import.meta.dir, '../components/ChatPanel.tsx'), 'utf8')
    expect(src).toContain('lastChatModel')
    expect(src).toContain('chatPrefsRestoreState')
    expect(src).toContain('}, [activeId, tabs])')
  })
})
