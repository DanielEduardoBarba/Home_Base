import { describe, expect, test } from 'bun:test'
import type { ChatMsg } from './chatTypes'
import { projectBotChatMessages, splitGroupBotUtterances } from './projectBotChatMessages'

const bots = [
  { id: '1', name: 'Atlas', color: '#2F6FED' },
  { id: '2', name: 'Nova', color: '#0D9488' },
]

function msg(partial: Partial<ChatMsg> & { id: string; role: ChatMsg['role'] }): ChatMsg {
  return { at: 1, ...partial }
}

describe('projectBotChatMessages', () => {
  test('keeps human + assistant, hides tool/thinking/file/todo/mode_prompt', () => {
    const projected = projectBotChatMessages([
      msg({ id: 'u1', role: 'user', text: 'hi' }),
      msg({ id: 'th', role: 'thinking', text: 'hmm', streaming: true }),
      msg({
        id: 't1',
        role: 'tool',
        text: '',
        tool: { name: 'Shell', status: 'done' },
      }),
      msg({ id: 'f1', role: 'file', file: { path: 'a.ts', action: 'edit' } }),
      msg({ id: 'td', role: 'todo', todos: [{ content: 'x', status: 'pending' }] }),
      msg({
        id: 'mp',
        role: 'mode_prompt',
        modePrompt: { to: 'ask', status: 'pending' },
      }),
      msg({ id: 'a1', role: 'assistant', text: 'hello back' }),
    ])
    expect(projected.map((p) => p.kind)).toEqual(['human', 'bot'])
    expect(projected[0]!.text).toBe('hi')
    expect(projected[1]!.text).toBe('hello back')
  })

  test('splits group **Name:** blocks into one card per bot', () => {
    const parts = splitGroupBotUtterances(
      msg({
        id: 'g1',
        role: 'assistant',
        text: '**Atlas:** ship it\n\n**Nova:** LGTM',
      }),
      bots,
    )
    expect(parts).toHaveLength(2)
    expect(parts[0]!.botName).toBe('Atlas')
    expect(parts[0]!.text).toBe('ship it')
    expect(parts[0]!.color).toBe('#2F6FED')
    expect(parts[1]!.botName).toBe('Nova')
    expect(parts[1]!.text).toBe('LGTM')
  })

  test('group projection uses participants', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'u', role: 'user', text: 'go' }),
        msg({
          id: 'a',
          role: 'assistant',
          text: '**Atlas:** one\n**Nova:** two',
        }),
      ],
      { participants: bots, group: true },
    )
    expect(projected).toHaveLength(3)
    expect(projected[1]!.botId).toBe('1')
    expect(projected[2]!.botId).toBe('2')
  })

  test('group progress without a header stays with the last speaker', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'a', role: 'assistant', text: '**Atlas:**\n\n**Nova:** on it' }),
        msg({ id: 'b', role: 'assistant', text: 'Tracing the build failure.' }),
      ],
      { participants: bots, group: true },
    )
    expect(projected).toHaveLength(2)
    expect(projected[0]!.botName).toBe('Nova')
    expect(projected[1]!.botName).toBe('Nova')
    expect(projected[1]!.text).toBe('Tracing the build failure.')
  })
})
