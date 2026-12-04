import { describe, expect, test } from 'bun:test'
import { applyMention, mentionOptions, mentionQueryAt } from './botMentions'

const bots = [
  { id: '1', name: 'Atlas', color: '#111', label: 'Lead' },
  { id: '2', name: 'Nova', color: '#222', label: 'Developer' },
  { id: '3', name: 'QA Manager', color: '#333' },
]

describe('bot mentions (composer)', () => {
  test('finds the @partial before the caret', () => {
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, query: '' })
    expect(mentionQueryAt('hey @No', 7)).toEqual({ start: 4, query: 'No' })
    expect(mentionQueryAt('ask @QA Man', 11)).toEqual({ start: 4, query: 'QA Man' })
    // The caret decides: text after it is ignored.
    expect(mentionQueryAt('hey @No more', 7)).toEqual({ start: 4, query: 'No' })
  })

  test('does not open for emails, finished mentions, or plain text', () => {
    expect(mentionQueryAt('mail ops@example', 16)).toBeNull()
    expect(mentionQueryAt('@Nova please look', 17)).toBeNull()
    expect(mentionQueryAt('no mention here', 15)).toBeNull()
  })

  test('filters by name or role, name-prefix first, with @everyone in rooms', () => {
    expect(mentionOptions('', bots, { everyone: true }).map((o) => o.label)).toEqual([
      'Atlas',
      'Nova',
      'QA Manager',
      'everyone',
    ])
    expect(mentionOptions('n', bots).map((o) => o.label)).toEqual(['Nova'])
    expect(mentionOptions('man', bots).map((o) => o.label)).toEqual(['QA Manager'])
    expect(mentionOptions('dev', bots).map((o) => o.label)).toEqual(['Nova'])
    expect(mentionOptions('eve', bots, { everyone: true }).map((o) => o.label)).toEqual([
      'everyone',
    ])
    // One-to-one chats never offer @everyone.
    expect(mentionOptions('', [bots[0]!], { everyone: true }).map((o) => o.label)).toEqual([
      'Atlas',
    ])
    expect(mentionOptions('zzz', bots)).toEqual([])
  })

  test('completing a mention replaces the partial and leaves one space', () => {
    expect(applyMention('hey @No', 7, 4, 'Nova')).toEqual({ text: 'hey @Nova ', caret: 10 })
    expect(applyMention('hey @No more', 7, 4, 'Nova')).toEqual({
      text: 'hey @Nova more',
      caret: 10,
    })
    expect(applyMention('@', 1, 0, 'QA Manager')).toEqual({ text: '@QA Manager ', caret: 12 })
  })
})
