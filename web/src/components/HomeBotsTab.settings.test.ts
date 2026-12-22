import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'

const realFetch = globalThis.fetch

const ROSTER = {
  sections: [],
  bots: [],
  groups: [],
  root: '/tmp/bots',
  defaultModel: 'auto',
  primaryBotId: null,
  hiddenCount: 0,
}
const SETTINGS = { defaultModel: 'auto', collabLevel: 3, reasoningDepth: 3 }

describe('Bots settings dialog on the Bots page', () => {
  beforeAll(() => {
    GlobalRegistrator.register()
    globalThis.fetch = (async (url: string | URL) => {
      const path = new URL(String(url), 'http://hb.test').pathname
      const body =
        path === '/api/bots'
          ? ROSTER
          : path === '/api/bots/settings'
            ? SETTINGS
            : path === '/api/bots/activity'
              ? { bots: {}, groups: {} }
              : {}
      return new Response(JSON.stringify(body), { status: 200 })
    }) as typeof fetch
  })

  afterAll(() => {
    cleanup()
    globalThis.fetch = realFetch
    GlobalRegistrator.unregister()
  })

  test('opens in place with focus inside, and Escape closes it', async () => {
    const { HomeBotsTab } = await import('./HomeBotsTab')
    const { NotifyProvider } = await import('../lib/NotifyContext')
    const view = render(
      createElement(
        NotifyProvider,
        null,
        createElement(HomeBotsTab, { projects: [], onSelect: () => {}, onHome: () => {} }),
      ),
    )
    fireEvent.click(view.getByRole('button', { name: 'Bots settings' }))
    const dialog = await waitFor(() => view.getByRole('dialog', { name: 'Bots settings' }))
    await waitFor(() => expect(view.getByTestId('bots-settings')).toBeTruthy())
    expect(dialog.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull())
  })
})
