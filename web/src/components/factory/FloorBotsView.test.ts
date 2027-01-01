import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { FloorBotsView } from './FloorBotsView'
import type { FactoryTeamBot } from '../../lib/factoryApi'

const team: FactoryTeamBot[] = [
  {
    id: 'b_fm',
    name: 'Floor Manager',
    role: 'floor_manager',
    projectId: 'p_fm',
    primaryChatId: 'c_fm',
    color: '#2563eb',
  },
  {
    id: 'b_dev',
    name: 'Dev',
    role: 'developer',
    projectId: 'p_dev',
    primaryChatId: 'c_dev',
    color: '#16a34a',
  },
]

function mockMatchMedia(narrow: boolean) {
  window.matchMedia = ((query: string) =>
    ({
      matches: narrow && query.includes('max-width'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
      onchange: null,
    }) as MediaQueryList) as typeof window.matchMedia
}

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterEach(() => {
  cleanup()
})
afterAll(async () => {
  cleanup()
  await Bun.sleep(30)
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister()
})

describe('Floor bots view', () => {
  test('lists Floor bots and selecting a bot opens that bot chat', async () => {
    mockMatchMedia(false)
    let selected = ''
    const view = render(
      createElement(FloorBotsView, {
        floorId: 'fl_test',
        floorName: 'Test Floor',
        team,
        selectedBotId: selected,
        paused: false,
        onBack: () => undefined,
        onSelectBot: (id: string) => {
          selected = id
          view.rerender(
            createElement(FloorBotsView, {
              floorId: 'fl_test',
              floorName: 'Test Floor',
              team,
              selectedBotId: id,
              paused: false,
              onBack: () => undefined,
              onSelectBot: (next: string) => {
                selected = next
              },
            }),
          )
        },
      }),
    )
    expect(view.getByTestId('floor-bots-view')).toBeTruthy()
    expect(view.getByTestId('floor-bots-list')).toBeTruthy()
    expect(view.getByTestId('floor-bots-row-b_fm').textContent).toContain('Floor Manager')
    fireEvent.click(view.getByTestId('floor-bots-row-b_dev'))
    expect(selected).toBe('b_dev')
    await waitFor(() => {
      expect(view.getByTestId('floor-bots-chat')).toBeTruthy()
    })
  })

  test('narrow layout uses a dropdown to pick a bot', () => {
    mockMatchMedia(true)
    const view = render(
      createElement(FloorBotsView, {
        floorId: 'fl_test',
        floorName: 'Test Floor',
        team,
        selectedBotId: '',
        paused: false,
        onBack: () => undefined,
        onSelectBot: () => undefined,
      }),
    )
    const dropdown = view.getByTestId('floor-bots-dropdown') as HTMLSelectElement
    expect(dropdown).toBeTruthy()
    expect(view.queryByTestId('floor-bots-list')).toBeNull()
    expect([...dropdown.options].some((opt) => opt.value === 'b_fm')).toBe(true)
  })
})
