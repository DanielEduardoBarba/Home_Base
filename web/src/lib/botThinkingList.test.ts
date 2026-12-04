import { describe, expect, test } from 'bun:test'
import { botThinkingList } from './botThinkingList'
import type { BotChatParticipant, BotChatUtterance } from './botChatTypes'

const cast: BotChatParticipant[] = [
  { id: 'm', name: 'Manny', color: '#c00' },
  { id: 'd', name: 'DevCon1 Developer', color: '#0a0' },
  { id: 'q', name: 'DevCon1 QA Manager', color: '#00a' },
  { id: 'o', name: 'Operations Assurance', color: '#a0a' },
]

describe('botThinkingList', () => {
  test('idle / not streaming → empty', () => {
    expect(
      botThinkingList({
        streaming: false,
        phase: 'busy',
        utterances: [],
        participants: cast,
        group: true,
      }),
    ).toEqual([])
  })

  test('group busy before any bot text → all seatmates', () => {
    const human: BotChatUtterance = {
      id: 'u1',
      kind: 'human',
      text: 'hello team',
    }
    const list = botThinkingList({
      streaming: true,
      phase: 'busy',
      utterances: [human],
      participants: cast,
      group: true,
    })
    expect(list.map((p) => p.name)).toEqual(cast.map((p) => p.name))
  })

  test('still shows cast when phase briefly idle but streaming', () => {
    const list = botThinkingList({
      streaming: true,
      phase: 'idle',
      utterances: [{ id: 'u', kind: 'human', text: 'ping' }],
      participants: cast,
      group: true,
    })
    expect(list).toHaveLength(4)
  })

  test('drops seatmates who already spoke; keeps the rest', () => {
    const list = botThinkingList({
      streaming: true,
      phase: 'streaming',
      utterances: [
        { id: 'u', kind: 'human', text: 'go' },
        {
          id: 'a1',
          kind: 'bot',
          text: 'On it',
          botId: 'm',
          botName: 'Manny',
        },
      ],
      participants: cast,
      group: true,
    })
    expect(list.map((p) => p.id)).toEqual(['d', 'q', 'o'])
  })

  test('prior-turn speech does not hide the cast on a new send', () => {
    const list = botThinkingList({
      streaming: true,
      phase: 'busy',
      utterances: [
        { id: 'u0', kind: 'human', text: 'old' },
        { id: 'a0', kind: 'bot', text: 'Manny here', botId: 'm', botName: 'Manny' },
        { id: 'a1', kind: 'bot', text: 'Dev here', botId: 'd', botName: 'DevCon1 Developer' },
        { id: 'a2', kind: 'bot', text: 'QA here', botId: 'q', botName: 'DevCon1 QA Manager' },
        { id: 'a3', kind: 'bot', text: 'Ops here', botId: 'o', botName: 'Operations Assurance' },
        { id: 'u1', kind: 'human', text: 'new ask' },
      ],
      participants: cast,
      group: true,
    })
    expect(list.map((p) => p.id)).toEqual(['m', 'd', 'q', 'o'])
  })

  test('skips empty streaming card owner (inline thinking covers them)', () => {
    const list = botThinkingList({
      streaming: true,
      phase: 'streaming',
      utterances: [
        {
          id: 'a',
          kind: 'bot',
          text: '',
          streaming: true,
          botId: 'm',
          botName: 'Manny',
        },
      ],
      participants: cast,
      group: true,
    })
    expect(list.map((p) => p.id)).toEqual(['d', 'q', 'o'])
  })

  test('solo uses presence id', () => {
    const list = botThinkingList({
      streaming: true,
      phase: 'thinking',
      utterances: [],
      participants: cast,
      group: false,
      presenceId: 'q',
    })
    expect(list.map((p) => p.id)).toEqual(['q'])
  })
})
