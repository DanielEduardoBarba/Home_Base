import { describe, expect, test } from 'bun:test'
import { isBotWorkspaceProject, workProjectsOnly } from './botProjects'

describe('botProjects', () => {
  test('detects hb-bot-* ids and BOT_WORKSPACES paths', () => {
    expect(isBotWorkspaceProject({ id: 'hb-bot-manny-copy' })).toBe(true)
    expect(isBotWorkspaceProject({ id: 'homebase', path: '/home/daniel/APP_PROJECTS/GENERAL/home_base' })).toBe(
      false,
    )
    expect(
      isBotWorkspaceProject({
        id: 'x',
        path: '/home/daniel/BOT_WORKSPACES/developer-copy',
      }),
    ).toBe(true)
  })

  test('workProjectsOnly strips seatmates', () => {
    const list = workProjectsOnly([
      { id: 'homebase', path: '/a/home_base' },
      { id: 'hb-bot-manny-copy', path: '/home/daniel/BOT_WORKSPACES/manny-copy' },
      { id: 'clocktrakr', path: '/a/clocktrakr' },
    ])
    expect(list.map((p) => p.id)).toEqual(['homebase', 'clocktrakr'])
  })
})
