import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FloorChat } from './FloorChat'
import type { FactoryTeamBot, FactoryWork } from '../../lib/factoryApi'
import { FLOOR_JOB_QUIET_MS } from '../../lib/factoryChat'

const team: FactoryTeamBot[] = [
  {
    id: 'b_fm',
    name: 'Floor Manager',
    role: 'floor_manager',
    projectId: 'p_fm',
    primaryChatId: 'c_fm',
  },
]

const html = (
  over: {
    team?: FactoryTeamBot[]
    paused?: boolean
    work?: FactoryWork
    workspaceProjectId?: string
    stage?: string
  } = {},
) =>
  renderToStaticMarkup(
    createElement(FloorChat, {
      floorId: 'fl_test',
      team: over.team ?? [],
      paused: over.paused ?? false,
      work: over.work,
      workspaceProjectId: over.workspaceProjectId,
      stage: over.stage ?? 'feasibility',
    }),
  )

describe('FloorChat', () => {
  test('shows the current-step tab and asks to start when no job has run', () => {
    const out = html({ work: { state: 'ready', stage: 'feasibility' } })
    expect(out).toContain('data-testid="floor-chat"')
    expect(out).toContain('data-testid="floor-chat-job"')
    expect(out).toContain('Current step')
    expect(out).toContain('Start the Floor')
    expect(out).toContain('data-testid="floor-chat-job-empty"')
  })

  test('sends Floor bot chat to the dedicated Floor bots view', () => {
    const out = html({ team })
    expect(out).toContain('data-testid="floor-chat-open-bots"')
    expect(out).toContain('Open Floor bots')
    expect(out).not.toContain('data-testid="floor-chat-bot-b_fm"')
  })

  test('a running step job is the default tab, not only the Floor Manager chat', () => {
    const out = html({
      team,
      work: {
        state: 'running',
        stage: 'feasibility',
        jobId: 'job_live',
        projectId: 'mono',
        chatId: 'chat_live',
      },
    })
    expect(out).toContain('data-testid="floor-chat-job"')
    expect(out).toContain('aria-selected="true"')
    expect(out).toContain('Job job_live')
    expect(out).toContain('Opening chat…')
    expect(out).not.toContain('data-testid="floor-bots-chat"')
  })

  test('paused notice says Floor bot messages wait', () => {
    const out = html({ team, paused: true })
    expect(out).toContain('data-testid="floor-chat-paused"')
    expect(out).toContain('Messages to Floor bots wait')
  })
})

describe('FloorChat quiet job warning', () => {
  const realFetch = globalThis.fetch
  let realSocket: typeof WebSocket

  class QuietSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSED = 3
    readyState = 0
    onopen: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null
    onclose: ((ev: unknown) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    send() {}
    close() {
      this.readyState = 3
    }
  }

  beforeAll(() => {
    GlobalRegistrator.register()
    realSocket = globalThis.WebSocket
    globalThis.WebSocket = QuietSocket as unknown as typeof WebSocket
  })

  afterEach(async () => {
    globalThis.fetch = realFetch
    cleanup()
    await new Promise((r) => setTimeout(r, 0))
  })

  afterAll(async () => {
    cleanup()
    await new Promise((r) => setTimeout(r, 0))
    globalThis.WebSocket = realSocket
    GlobalRegistrator.unregister()
  })

  const runningWork: FactoryWork = {
    state: 'running',
    stage: 'feasibility',
    jobId: 'job_live',
    projectId: 'mono',
    chatId: 'chat_live',
  }

  test('shows the last transcript time when a running job has gone quiet', async () => {
    const lastAt = Date.now() - FLOOR_JOB_QUIET_MS - 60_000
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url)
      if (href.includes('/cursor-jobs/job_live')) {
        return new Response(
          JSON.stringify({
            job: { id: 'job_live', chatId: 'chat_live', status: 'running', startedAt: lastAt - 1000 },
          }),
          { status: 200 },
        )
      }
      if (href.includes('/api/cursor/mono') && !href.includes('/chats')) {
        return new Response(
          JSON.stringify({
            configured: true,
            workspace: {
              tabs: [
                {
                  id: 'chat_live',
                  title: 'Step',
                  cwd: '',
                  updatedAt: lastAt - 5000,
                  messages: [{ role: 'assistant', at: lastAt }],
                },
              ],
              activeId: 'chat_live',
            },
          }),
          { status: 200 },
        )
      }
      if (href.includes('/api/projects')) {
        return new Response(JSON.stringify({ projects: [{ id: 'mono', name: 'MonoFone' }] }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const { getByTestId } = render(
      createElement(FloorChat, {
        floorId: 'fl_test',
        team,
        paused: false,
        work: runningWork,
        workspaceProjectId: 'mono',
        stage: 'feasibility',
      }),
    )

    await waitFor(() => {
      expect(getByTestId('floor-chat-job-quiet').textContent).toContain('gone quiet')
    })
    const text = getByTestId('floor-chat-job-quiet').textContent || ''
    expect(text).toContain(new Date(lastAt).toLocaleString())
    expect(text).not.toContain('unknown')
  })

  test('says last activity is unknown when a running job has no chat timestamp', async () => {
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url)
      if (href.includes('/cursor-jobs/job_live')) {
        return new Response(
          JSON.stringify({
            job: { id: 'job_live', chatId: 'chat_live', status: 'running', startedAt: Date.now() },
          }),
          { status: 200 },
        )
      }
      if (href.includes('/api/cursor/mono') && !href.includes('/chats')) {
        return new Response(
          JSON.stringify({
            configured: true,
            workspace: {
              tabs: [{ id: 'chat_live', title: 'Step', cwd: '', messages: [{ role: 'user' }] }],
              activeId: 'chat_live',
            },
          }),
          { status: 200 },
        )
      }
      if (href.includes('/api/projects')) {
        return new Response(JSON.stringify({ projects: [{ id: 'mono', name: 'MonoFone' }] }), {
          status: 200,
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const { getByTestId } = render(
      createElement(FloorChat, {
        floorId: 'fl_test',
        team,
        paused: false,
        work: runningWork,
        workspaceProjectId: 'mono',
        stage: 'feasibility',
      }),
    )

    await waitFor(() => {
      expect(getByTestId('floor-chat-job-quiet').textContent).toContain(
        'last activity time is unknown',
      )
    })
  })

  test('keeps the current-step chat when a job appears', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ projects: [] }), { status: 200 })) as typeof fetch

    const view = render(
      createElement(FloorChat, {
        floorId: 'fl_test',
        team,
        paused: false,
        work: { state: 'ready', stage: 'feasibility' },
        workspaceProjectId: 'mono',
        stage: 'feasibility',
      }),
    )
    expect(view.getByTestId('floor-chat-job').getAttribute('aria-selected')).toBe('true')

    view.rerender(
      createElement(FloorChat, {
        floorId: 'fl_test',
        team,
        paused: false,
        work: runningWork,
        workspaceProjectId: 'mono',
        stage: 'feasibility',
      }),
    )

    await waitFor(() => {
      expect(view.getByTestId('floor-chat-job').getAttribute('aria-selected')).toBe('true')
    })
  })
})
