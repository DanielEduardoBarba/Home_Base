import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import type { Project } from '../../lib/types'
import { SpecApprovalReviewLink } from './SpecApprovalReviewLink'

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
afterEach(() => {
  cleanup()
  sockets.length = 0
})
afterAll(() => {
  cleanup()
  globalThis.WebSocket = realSocket
  globalThis.fetch = realFetch
  GlobalRegistrator.unregister()
})

async function openChat() {
  const auth = await import('../../lib/auth')
  const session = spyOn(auth, 'hasSession').mockReturnValue(true)
  const { ChatPanel } = await import('../ChatPanel')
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
  await act(async () => {
    socket.readyState = FakeSocket.OPEN
    socket.onopen?.({})
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'workspace',
        activeId: 'c1',
        tabs: [{ id: 'c1', title: 'Chat', messages: [], historyTotal: 0, historyFrom: 0 }],
      }),
    })
  })
  return { view, socket, session }
}

async function openBotChat() {
  const auth = await import('../../lib/auth')
  const session = spyOn(auth, 'hasSession').mockReturnValue(true)
  const { BotChatPanel } = await import('../bots/BotChatPanel')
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
  await act(async () => {
    socket.readyState = FakeSocket.OPEN
    socket.onopen?.({})
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'workspace',
        tabs: [{ id: 'c1', messages: [], historyTotal: 0, historyFrom: 0 }],
      }),
    })
  })
  return { view, socket, session }
}

async function pushApprovals(
  socket: FakeSocket,
  pendingApprovals: Array<Record<string, unknown>>,
  chat: 'agent' | 'bot',
) {
  await act(async () => {
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'workspace',
        ...(chat === 'agent' ? { activeId: 'c1' } : {}),
        tabs: [
          chat === 'agent'
            ? { id: 'c1', title: 'Chat', messages: [], historyTotal: 0, historyFrom: 0 }
            : { id: 'c1', messages: [], historyTotal: 0, historyFrom: 0 },
        ],
        pendingApprovals,
      }),
    })
  })
}

describe('spec approval card', () => {
  test('renders Review spec linking to the review route and no Approve or Reject', () => {
    const view = render(
      createElement(SpecApprovalReviewLink, { floorId: 'fl_spec', requestId: 'oa_test_1' }),
    )
    const link = view.getByTestId('spec-approval-review')
    expect(link.textContent).toBe('Review spec')
    expect(link.getAttribute('href')).toBe('/factory/fl_spec/review/oa_test_1')
    expect(view.queryByText('Approve')).toBeNull()
    expect(view.queryByText('Reject')).toBeNull()
    expect(view.queryByText('Allow')).toBeNull()
    expect(view.queryByText('Deny')).toBeNull()
  })

  test('a spec card missing requestId links Open from Floor view to the Floor page', () => {
    const view = render(createElement(SpecApprovalReviewLink, { floorId: 'fl_spec' }))
    const missing = view.getByTestId('spec-approval-review-missing')
    expect(missing.tagName).toBe('A')
    expect(missing.textContent).toBe('Open from Floor view')
    expect(missing.getAttribute('href')).toBe('/factory/fl_spec')
    expect(view.queryByTestId('spec-approval-review')).toBeNull()
  })

  test('a spec card missing floorId links Open from Floor view to the floors list', () => {
    const view = render(createElement(SpecApprovalReviewLink, { requestId: 'oa_test_1' }))
    const missing = view.getByTestId('spec-approval-review-missing')
    expect(missing.tagName).toBe('A')
    expect(missing.textContent).toBe('Open from Floor view')
    expect(missing.getAttribute('href')).toBe('/factory')
  })

  test('ChatPanel non-spec card shows Allow and Deny and Allow decides once', async () => {
    const { view, socket, session } = await openChat()
    await pushApprovals(
      socket,
      [{ id: 'ap-tool', kind: 'tool', tool: 'Shell', detail: 'ls', chatId: 'c1' }],
      'agent',
    )
    await waitFor(() => expect(view.getByText('Allow')).toBeTruthy())
    expect(view.getByText('Deny')).toBeTruthy()
    expect(view.queryByTestId('spec-approval-review')).toBeNull()
    await act(async () => {
      view.getByText('Allow').click()
    })
    const decides = socket.sent.filter((raw) => raw.includes('"type":"approve"') && raw.includes('ap-tool'))
    expect(decides).toHaveLength(1)
    expect(JSON.parse(decides[0]!).allow).toBe(true)
    session.mockRestore()
  })

  test('ChatPanel factory_spec_approve card shows only the Review spec link', async () => {
    const { view, socket, session } = await openChat()
    await pushApprovals(
      socket,
      [
        {
          id: 'ap-spec',
          kind: 'factory_spec_approve',
          tool: 'homebase_factory_spec_approval_request',
          detail: 'Spec approval',
          specFloor: 'fl_spec',
          requestId: 'oa_test_1',
        },
      ],
      'agent',
    )
    await waitFor(() => expect(view.getByTestId('spec-approval-review')).toBeTruthy())
    const link = view.getByTestId('spec-approval-review')
    expect(link.getAttribute('href')).toBe('/factory/fl_spec/review/oa_test_1')
    expect(view.queryByText('Allow')).toBeNull()
    expect(view.queryByText('Deny')).toBeNull()
    session.mockRestore()
  })

  test('ChatPanel spec card missing ids shows Open from Floor view', async () => {
    const { view, socket, session } = await openChat()
    await pushApprovals(
      socket,
      [
        {
          id: 'ap-spec-missing',
          kind: 'factory_spec_approve',
          tool: 'homebase_factory_spec_approval_request',
          detail: 'Spec approval',
        },
      ],
      'agent',
    )
    await waitFor(() => expect(view.getByText('Open from Floor view')).toBeTruthy())
    const missing = view.getByTestId('spec-approval-review-missing')
    expect(missing.tagName).toBe('A')
    expect(missing.getAttribute('href')).toBe('/factory')
    expect(view.queryByTestId('spec-approval-review')).toBeNull()
    expect(view.queryByText('Allow')).toBeNull()
    session.mockRestore()
  })

  test('ChatPanel spec card with floor but no requestId links to the Floor page', async () => {
    const { view, socket, session } = await openChat()
    await pushApprovals(
      socket,
      [
        {
          id: 'ap-spec-floor-only',
          kind: 'factory_spec_approve',
          tool: 'homebase_factory_spec_approval_request',
          detail: 'Spec approval',
          specFloor: 'fl_spec',
        },
      ],
      'agent',
    )
    await waitFor(() => expect(view.getByTestId('spec-approval-review-missing')).toBeTruthy())
    const missing = view.getByTestId('spec-approval-review-missing')
    expect(missing.tagName).toBe('A')
    expect(missing.getAttribute('href')).toBe('/factory/fl_spec')
    session.mockRestore()
  })

  test('BotChatPanel non-spec card shows Allow and Deny and Approve decides once', async () => {
    const { view, socket, session } = await openBotChat()
    await pushApprovals(
      socket,
      [{ id: 'bot-ap', kind: 'bot_permission', tool: 'Shell', detail: 'run tests', chatId: 'c1' }],
      'bot',
    )
    await waitFor(() => expect(view.getByText('Allow this action?')).toBeTruthy())
    expect(view.getByText('Deny')).toBeTruthy()
    expect(view.getByText('Approve')).toBeTruthy()
    await act(async () => {
      view.getByText('Approve').click()
    })
    const decides = socket.sent.filter((raw) => raw.includes('"type":"approve"') && raw.includes('bot-ap'))
    expect(decides).toHaveLength(1)
    expect(JSON.parse(decides[0]!).allow).toBe(true)
    session.mockRestore()
  })

  test('BotChatPanel factory_spec_approve card shows only the Review spec link', async () => {
    const { view, socket, session } = await openBotChat()
    await pushApprovals(
      socket,
      [
        {
          id: 'bot-spec',
          kind: 'factory_spec_approve',
          tool: 'homebase_factory_spec_approval_request',
          detail: 'Spec approval',
          specFloor: 'fl_spec',
          requestId: 'oa_test_1',
        },
      ],
      'bot',
    )
    await waitFor(() => expect(view.getByTestId('spec-approval-review')).toBeTruthy())
    expect(view.getByTestId('spec-approval-review').getAttribute('href')).toBe(
      '/factory/fl_spec/review/oa_test_1',
    )
    expect(view.queryByText('Approve')).toBeNull()
    expect(view.queryByText('Deny')).toBeNull()
    session.mockRestore()
  })

  test('BotChatPanel spec card missing ids shows Open from Floor view', async () => {
    const { view, socket, session } = await openBotChat()
    await pushApprovals(
      socket,
      [
        {
          id: 'bot-spec-missing',
          kind: 'factory_spec_approve',
          tool: 'homebase_factory_spec_approval_request',
          detail: 'Spec approval',
        },
      ],
      'bot',
    )
    await waitFor(() => expect(view.getByText('Open from Floor view')).toBeTruthy())
    const missing = view.getByTestId('spec-approval-review-missing')
    expect(missing.tagName).toBe('A')
    expect(missing.getAttribute('href')).toBe('/factory')
    expect(view.queryByText('Approve')).toBeNull()
    session.mockRestore()
  })
})
