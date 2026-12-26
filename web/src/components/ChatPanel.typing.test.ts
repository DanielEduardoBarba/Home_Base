import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import type { Project } from '../lib/types'

const realFetch = globalThis.fetch
let realSocket: typeof WebSocket
const sockets: FakeSocket[] = []

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  readyState = 0
  sent: string[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor() {
    sockets.push(this)
  }
  send(data: string) {
    this.sent.push(String(data))
  }
  close() {
    this.readyState = 3
  }
}

const project: Project = {
  id: 'p1',
  name: 'Demo',
  path: '/tmp/demo',
  ports: [],
  actions: [],
  exists: true,
}

describe('typing in a long Agents chat', () => {
  beforeAll(() => {
    GlobalRegistrator.register()
    realSocket = globalThis.WebSocket
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/models')) return new Response(JSON.stringify({ models: [] }), { status: 200 })
      if (url.includes('/chats')) {
        return new Response(JSON.stringify({ tabs: [], activeId: 'c1' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ticket: 't', token: 't' }), { status: 200 })
    }) as unknown as typeof fetch
    localStorage.setItem('hb-token', 'test')
  })

  afterAll(() => {
    cleanup()
    globalThis.WebSocket = realSocket
    globalThis.fetch = realFetch
    GlobalRegistrator.unregister()
  })

  test('a keystroke does not rebuild the message history or write the draft', async () => {
    const auth = await import('../lib/auth')
    const session = spyOn(auth, 'hasSession').mockReturnValue(true)
    const { ChatPanel } = await import('./ChatPanel')
    const view = render(
      createElement(ChatPanel, {
        projects: [project],
        selectedId: 'p1',
        onSelect: () => undefined,
        variant: 'agent',
        agentChatId: 'c1',
      }),
    )
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0))
    const socket = sockets[sockets.length - 1]!
    const messages = Array.from({ length: 120 }, (_, i) => ({
      id: `m${i}`,
      role: 'user',
      text: `message ${i}`,
      at: 1_700_000_000_000 + i,
    }))
    await act(async () => {
      socket.readyState = FakeSocket.OPEN
      socket.onopen?.({})
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'workspace',
          activeId: 'c1',
          tabs: [{ id: 'c1', title: 'Chat', messages: messages.slice(-50), historyTotal: 120, historyFrom: 70 }],
        }),
      })
    })
    await waitFor(() => expect(view.getByText('message 119')).toBeTruthy())
    expect(view.queryByText('message 0')).toBeNull()
    expect(socket.sent.some((raw) => raw.includes('"type":"history"'))).toBe(false)

    const grouping = spyOn(await import('../lib/chatToolGroup'), 'groupChatMessages')
    const row = view.getByText('message 119')
    const writes = spyOn(Storage.prototype, 'setItem')
    const box = view.getByLabelText('Message') as HTMLTextAreaElement
    for (const value of ['h', 'he', 'hel', 'hell', 'hello']) {
      const key = Object.keys(box).find((k) => k.startsWith('__reactProps'))!
      const props = (box as unknown as Record<string, { onChange: (e: unknown) => void }>)[key]!
      act(() => props.onChange({ target: { value, selectionStart: value.length } }))
    }
    expect(box.value).toBe('hello')
    expect(view.getByText('message 119')).toBe(row)
    expect(grouping).not.toHaveBeenCalled()
    expect(writes.mock.calls.some((call) => String(call[0]).includes('hb-chat-draft'))).toBe(false)
    const key = Object.keys(box).find((k) => k.startsWith('__reactProps'))!
    const props = (box as unknown as Record<string, { onBlur?: () => void }>)[key]!
    act(() => props.onBlur?.())
    expect(localStorage.getItem('hb-chat-draft:p1:c1')).toBe('hello')
    grouping.mockRestore()
    writes.mockRestore()
    session.mockRestore()
    cleanup()
  })

  test('older messages load only when asked, 50 at a time', async () => {
    const auth = await import('../lib/auth')
    const session = spyOn(auth, 'hasSession').mockReturnValue(true)
    const { ChatPanel } = await import('./ChatPanel')
    const view = render(
      createElement(ChatPanel, {
        projects: [project],
        selectedId: 'p1',
        onSelect: () => undefined,
        variant: 'agent',
        agentChatId: 'c1',
      }),
    )
    await waitFor(() => expect(sockets.length).toBeGreaterThan(0))
    const socket = sockets[sockets.length - 1]!
    const messages = Array.from({ length: 50 }, (_, i) => ({
      id: `m${i + 70}`,
      role: 'user',
      text: `message ${i + 70}`,
      at: 1_700_000_000_000 + i,
    }))
    await act(async () => {
      socket.readyState = FakeSocket.OPEN
      socket.onopen?.({})
      socket.onmessage?.({
        data: JSON.stringify({
          type: 'workspace',
          activeId: 'c1',
          tabs: [{ id: 'c1', title: 'Chat', messages, historyTotal: 120, historyFrom: 70 }],
        }),
      })
    })
    await waitFor(() => expect(view.getByText('Load earlier messages')).toBeTruthy())
    expect(socket.sent.some((raw) => raw.includes('"type":"history"'))).toBe(false)
    await act(async () => {
      view.getByText('Load earlier messages').click()
    })
    const historySend = socket.sent.find((raw) => raw.includes('"type":"history"'))
    expect(historySend).toBeTruthy()
    expect(JSON.parse(historySend!).limit).toBe(50)
    session.mockRestore()
  })
})
