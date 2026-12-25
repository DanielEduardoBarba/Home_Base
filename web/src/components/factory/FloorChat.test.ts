import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FloorChat } from './FloorChat'
import type { FactoryTeamBot, FactoryWork } from '../../lib/factoryApi'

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

  test('lists Floor bots so Dan can open their chats', () => {
    const out = html({ team })
    expect(out).toContain('data-testid="floor-chat-bot-b_fm"')
    expect(out).toContain('Floor Manager')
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
    expect(out).not.toContain('data-testid="floor-chat-bot-panel"')
  })

  test('paused notice says Floor bot messages wait', () => {
    const out = html({ team, paused: true })
    expect(out).toContain('data-testid="floor-chat-paused"')
    expect(out).toContain('Messages to Floor bots wait')
  })
})
