import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SharedBrowser } from '../../hooks/useSharedBrowser'
import type { BotGroup, BotProfile, BotsSettings } from '../../lib/types'
import { BotDetailsPanel } from './BotDetailsPanel'

const bot = { id: 'b1', name: 'Atlas' } as BotProfile
const group = { id: 'g1', name: 'Squad', botIds: ['b1'] } as BotGroup
const settings: BotsSettings = {
  defaultModel: 'auto',
  collabLevel: 3,
  reasoningDepth: 4,
  levels: {
    collab: [{ level: 3, name: 'Team', hint: '' }],
    depth: [{ level: 4, name: 'Rigorous', hint: '' }],
    max: 5,
  },
}
const browser = { status: { running: false }, frameUrl: null, busy: false, error: '' } as unknown as SharedBrowser

function render(onOpenSettings?: () => void): string {
  return renderToStaticMarkup(
    createElement(BotDetailsPanel, {
      group,
      bots: [bot],
      activity: { bots: {}, groups: {} },
      primaryBotId: null,
      settings,
      browser,
      onWatchBrowser: () => {},
      onOpenProfile: () => {},
      onOpenSettings,
      onClose: () => {},
    }),
  )
}

describe('BotDetailsPanel settings card', () => {
  test('shows the current levels with a Change button that stays on the Bots page', () => {
    const html = render(() => {})
    expect(html).toContain('Team <em>3/5</em>')
    expect(html).toContain('Rigorous <em>4/5</em>')
    expect(html).toContain('>Change</button>')
    expect(html).not.toContain('Change in Settings')
  })

  test('without a handler the card is read-only', () => {
    expect(render()).not.toContain('>Change</button>')
  })
})
