import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'

const realFetch = globalThis.fetch
let realSocket: typeof WebSocket
const sockets: FakeSocket[] = []

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 3
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  constructor() {
    sockets.push(this)
  }
  sent: string[] = []
  send(data: string) {
    this.sent.push(String(data))
  }
  close() {
    this.readyState = 3
  }
}

describe('typing in a long Bots chat', () => {
  beforeAll(() => {
    GlobalRegistrator.register()
    realSocket = globalThis.WebSocket
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ticket: 't', token: 't' }), { status: 200 })) as unknown as typeof fetch
    localStorage.setItem('hb-token', 'test')
  })

  afterAll(() => {
    cleanup()
    globalThis.WebSocket = realSocket
    globalThis.fetch = realFetch
    GlobalRegistrator.unregister()
  })

  test('a keystroke does not rebuild the message history', async () => {
    const auth = await import('../../lib/auth')
    const session = spyOn(auth, 'hasSession').mockReturnValue(true)
    const { BotChatPanel } = await import('./BotChatPanel')
    const view = render(
      createElement(BotChatPanel, {
        projectId: 'p1',
        chatId: 'c1',
        participants: [{ id: 'b1', name: 'Manny', color: '#123456' }],
        group: false,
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
          tabs: [{ id: 'c1', messages, historyTotal: 120, historyFrom: 70 }],
        }),
      })
    })
    await waitFor(() => expect(view.getByText('message 119')).toBeTruthy())
    expect(view.queryByText('message 0')).toBeNull()
    expect(socket.sent.some((raw) => raw.includes('"type":"history"'))).toBe(false)

    // Every rendered message row formats its time, so this counts rows rebuilt.
    const clock = spyOn(Date.prototype, 'toLocaleTimeString')
    const box = view.getByLabelText('Message Manny') as HTMLTextAreaElement
    for (const value of ['h', 'he', 'hel', 'hell', 'hello']) {
      // Call React's handler directly: DOM input events depend on which test file
      // loaded react-dom first.
      const key = Object.keys(box).find((k) => k.startsWith('__reactProps'))!
      const props = (box as unknown as Record<string, { onChange: (e: unknown) => void }>)[key]!
      act(() => props.onChange({ target: { value, selectionStart: value.length } }))
    }
    expect(box.value).toBe('hello')
    expect(localStorage.getItem('hb-chat-draft:p1:c1')).toBeNull()
    expect(clock).not.toHaveBeenCalled()
    const props = (box as unknown as Record<string, { onBlur?: () => void }>)[
      Object.keys(box).find((k) => k.startsWith('__reactProps'))!
    ]!
    act(() => props.onBlur?.())
    expect(localStorage.getItem('hb-chat-draft:p1:c1')).toBe('hello')
    clock.mockRestore()
    session.mockRestore()
    cleanup()
  })

  test('older bot messages load only when asked, 50 at a time', async () => {
    const auth = await import('../../lib/auth')
    const session = spyOn(auth, 'hasSession').mockReturnValue(true)
    const { BotChatPanel } = await import('./BotChatPanel')
    const view = render(
      createElement(BotChatPanel, {
        projectId: 'p1',
        chatId: 'c1',
        participants: [{ id: 'b1', name: 'Manny', color: '#123456' }],
        group: false,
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
          tabs: [{ id: 'c1', messages, historyTotal: 120, historyFrom: 70 }],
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
