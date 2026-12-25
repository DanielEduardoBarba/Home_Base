import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { FloorView } from './FloorView'
import { FloorSettingsMenu, stageModelsPatch } from './FloorSettingsMenu'
import { FloorSimpleSettings } from './FloorSimpleSettings'
import type { FactoryFloorDetail } from '../../lib/factoryApi'
import { SETTING_ROWS } from '../../lib/factoryProgress'
import { advancedSettingKeys, IDENTITY_READONLY_KEYS } from '../../lib/factorySimple'

function detail(over: Partial<FactoryFloorDetail> = {}): FactoryFloorDetail {
  return {
    floor: {
      id: 'fl_s',
      slug: 's',
      name: 'Simple Floor',
      idea: 'A todo app',
      wantToSee: 'A list I can tick off',
      isDevcon1: true,
      status: 'active',
      stage: 'feasibility',
      settings: {},
    },
    team: [],
    spend: { tokens: 0, turns: 0 },
    spendCap: null,
    blocked: false,
    usageStartGated: false,
    pendingGates: [],
    preset: 'balanced',
    progress: { percentVerified: 0, eta: { range: null, confidence: 'unknown' } },
    ...over,
  }
}

function props(d: FactoryFloorDetail, mode?: 'simple' | 'advanced') {
  return {
    detail: d,
    instanceLocked: false,
    reloadToken: 0,
    onBack: () => undefined,
    onArchive: () => undefined,
    onRestore: () => undefined,
    onAdd: async () => undefined,
    onReload: () => undefined,
    ...(mode ? { mode } : {}),
  }
}

const html = (d: FactoryFloorDetail, mode?: 'simple' | 'advanced') =>
  renderToStaticMarkup(createElement(FloorView, props(d, mode)))

describe('FloorView simple mode (default)', () => {
  test('shows status, built so far, what you asked for; hides the advanced sections', () => {
    const out = html(detail())
    expect(out).toContain('data-mode="simple"')
    expect(out).toContain('data-testid="floor-status"')
    expect(out).toContain('Working')
    expect(out).toContain('data-testid="floor-stage-track"')
    expect(out).toContain('<strong>Checking the idea</strong> · step 1 of 11')
    expect(out).toContain('Estimating after the first stage')
    expect(out).not.toContain('ETA unknown')
    expect(out).toContain('data-testid="floor-working-now"')
    expect(out).toContain('aria-live="polite"')
    expect(out).toContain('data-testid="floor-feed"')
    expect(out).toContain('data-testid="floor-chat"')
    expect(out).toContain('data-testid="floor-chat-job"')
    expect(out).toContain('data-testid="floor-built"')
    expect(out).toContain('A list I can tick off')
    expect(out).toContain('data-testid="floor-pause"')
    expect(out).toContain('data-testid="floor-more"')
    expect(out).not.toContain('data-testid="floor-ledger"')
    expect(out).not.toContain('data-testid="floor-percent"')
    expect(out.toLowerCase()).not.toContain('approve all')
  })

  test('advanced mode keeps every existing section', () => {
    const out = html(detail(), 'advanced')
    expect(out).toContain('data-mode="advanced"')
    expect(out).toContain('data-testid="floor-percent"')
    expect(out).toContain('data-testid="floor-eta"')
    expect(out).toContain('id="floor-activity"')
    expect(out).toContain('data-testid="floor-archive"')
    expect(out).toContain('data-testid="floor-chat"')
    expect(out).toContain('The ledger is the Floor')
  })

  test('paused: notice says paused, points to Resume, and Pause is gone', () => {
    const out = html(detail({ paused: true }))
    expect(out).toContain('data-testid="floor-paused-notice"')
    expect(out).toContain('This Floor is paused. Resume to continue.')
    expect(out).toContain('data-testid="floor-resume"')
    expect(out).not.toContain('data-testid="floor-pause"')
    expect(out).toContain('Paused')
  })

  test('archived floors show neither Pause nor Resume', () => {
    const d = detail()
    d.floor.status = 'archived'
    const out = html(d)
    expect(out).not.toContain('data-testid="floor-pause"')
    expect(out).not.toContain('data-testid="floor-resume"')
    expect(out).toContain('data-testid="floor-restore"')
  })

  test('Needs you lists each gate with its own button and the no-expiry note', () => {
    const out = html(
      detail({
        pendingGates: [
          { kind: 'dan_gate', gate: 'brief', stage: 'feasibility', asks: 'Approve the brief so the Floor can move past feasibility.', expiresAt: null, expiryNote: 'No expiry. It waits for you.' },
          { kind: 'usage', gate: 'usage', stage: 'feasibility', asks: 'Usage high', expiresAt: null, expiryNote: 'No expiry. It waits for you.' },
        ],
      }),
    )
    expect(out).toContain('data-testid="floor-needs-you"')
    expect(out).toContain('data-testid="floor-gate-brief"')
    expect(out).toContain('data-testid="floor-usage-override-approve"')
    expect(out).toContain('No expiry. It waits for you.')
    expect(out).toContain('Waiting for you (2)')
  })
})

describe('advanced settings menu', () => {
  test('every settings key has a control or read-only row', () => {
    const out = renderToStaticMarkup(
      createElement(FloorSettingsMenu, {
        open: true,
        presentation: 'popover',
        onClose: () => undefined,
        floorIsDevcon1: true,
        instanceLocked: false,
        settings: { stageWeights: { build: 3 }, environmentScope: ['test', 'staging'] },
        spendCap: null,
        spendTokens: 0,
        onPatch: async () => undefined,
      }),
    )
    const marker: Record<string, string> = {
      defaultModel: 'Default model',
      auditorRetries: 'Auditor retries',
      recursiveMaxRounds: 'Recursive rounds',
      maxTokensPerJob: 'data-testid="setting-maxTokensPerJob"',
      stageModels: 'data-testid="setting-stageModels"',
      codeQualityEnabled: 'data-testid="toggle-codeQualityEnabled"',
      environmentScope: 'data-testid="setting-environmentScope"',
      stageWeights: 'data-testid="setting-stageWeights"',
      phase5SpendCap: 'data-testid="setting-phase5Caps"',
      phase5RunCap: 'data-testid="setting-phase5Caps"',
    }
    for (const row of SETTING_ROWS) marker[row.key] = `data-testid="toggle-${row.key}"`
    for (const key of advancedSettingKeys()) {
      expect(marker[key]).toBeTruthy()
      expect(out).toContain(marker[key])
    }
    expect(IDENTITY_READONLY_KEYS.length).toBe(4)
    expect(out).toContain('What bots may do on their own')
    expect(out).toContain('Quality &amp; speed')
    expect(out).toContain('Floor identity')
    expect(out).toContain('test, staging')
    expect(out).toContain('data-testid="toggle-isDevcon1"')
  })

  test('simple body replaces the advanced sections', () => {
    const out = renderToStaticMarkup(
      createElement(FloorSettingsMenu, {
        open: true,
        presentation: 'popover',
        onClose: () => undefined,
        floorIsDevcon1: true,
        instanceLocked: false,
        settings: {},
        spendCap: null,
        spendTokens: 0,
        onPatch: async () => undefined,
        simpleBody: createElement('p', null, 'SIMPLE BODY'),
      }),
    )
    expect(out).toContain('SIMPLE BODY')
    expect(out).not.toContain('toggle-autoCreateBots')
  })

  test('stageModelsPatch sets and clears one stage, keeping the rest', () => {
    expect(stageModelsPatch({ build: 'm1' }, 'qa', 'm2')).toEqual({ build: 'm1', qa: 'm2' })
    expect(stageModelsPatch({ build: 'm1', qa: 'm2' }, 'qa', '')).toEqual({ build: 'm1' })
    expect(stageModelsPatch(undefined, 'build', '')).toEqual({})
    expect(stageModelsPatch({ build: 7 }, 'qa', 'm')).toEqual({ qa: 'm' })
  })
})

describe('DOM', () => {
  beforeAll(() => {
    GlobalRegistrator.register()
  })
  afterAll(() => {
    cleanup()
    GlobalRegistrator.unregister()
  })
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
    cleanup()
  })

  function stubFetch(reply: (href: string) => unknown) {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url)
      calls.push({
        url: href,
        method: String(init?.method || 'GET').toUpperCase(),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      return new Response(JSON.stringify(reply(href)), { status: 200 })
    }) as typeof fetch
    return calls
  }

  test('Pause posts /pause and reloads', async () => {
    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Date.now() / 1000 + 60, csrfToken: 'csrf-pause' })
    const calls = stubFetch((href) => (href.includes('/ledger') ? { entries: [] } : { paused: true }))
    let reloads = 0
    const { getByTestId } = render(
      createElement(FloorView, { ...props(detail(), 'simple'), onReload: () => void reloads++ }),
    )
    fireEvent.click(getByTestId('floor-pause'))
    await waitFor(() => expect(reloads).toBe(1))
    const call = calls.find((c) => c.url.endsWith('/api/factory/floors/fl_s/pause'))
    expect(call?.method).toBe('POST')
  })

  test('Resume posts /resume', async () => {
    const calls = stubFetch((href) => (href.includes('/ledger') ? { entries: [] } : { paused: false }))
    const { getAllByTestId } = render(createElement(FloorView, props(detail({ paused: true }), 'simple')))
    fireEvent.click(getAllByTestId('floor-resume')[0])
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/resume'))).toBe(true))
  })

  test('a Dan gate needs a confirm, then posts that one gate with source dan', async () => {
    const calls = stubFetch((href) => (href.includes('/ledger') ? { entries: [] } : { ok: true }))
    const { getByTestId, findByTestId } = render(
      createElement(
        FloorView,
        props(
          detail({
            pendingGates: [
              { kind: 'dan_gate', gate: 'brief', stage: 'feasibility', asks: 'Approve the brief.', expiresAt: null, expiryNote: 'No expiry.' },
            ],
          }),
          'simple',
        ),
      ),
    )
    fireEvent.click(getByTestId('floor-gate-brief'))
    expect(calls.some((c) => c.url.includes('/dan-gates/'))).toBe(false)
    fireEvent.click(await findByTestId('floor-gate-confirm'))
    await waitFor(() => expect(calls.some((c) => c.url.includes('/dan-gates/brief'))).toBe(true))
    const call = calls.find((c) => c.url.includes('/dan-gates/brief'))
    expect(call?.method).toBe('POST')
    expect(call?.body).toEqual({ source: 'dan' })
  })

  test('presets: apply sends only the preset and shows what changed', async () => {
    stubFetch((href) =>
      href.includes('/settings')
        ? {
            presets: [
              { name: 'careful', label: 'Careful', description: 'Slower', values: {} },
              { name: 'balanced', label: 'Balanced', description: 'Default', values: {} },
              { name: 'fast', label: 'Fast', description: 'Quick', values: {} },
            ],
          }
        : { models: [] },
    )
    const sent: unknown[] = []
    let applied = 0
    const { findByTestId, getByTestId } = render(
      createElement(FloorSimpleSettings, {
        floorId: 'fl_s',
        settings: { defaultModel: 'auto' },
        preset: 'balanced',
        onApplied: () => void applied++,
        onAdvanced: () => undefined,
        apply: async (_id, body) => {
          sent.push(body)
          return {
            floor: detail().floor,
            preset: 'careful',
            changes: [{ key: 'auditorEnabled', old: false, new: true }],
          }
        },
      }),
    )
    const careful = await findByTestId('floor-preset-careful')
    expect((getByTestId('floor-preset-apply') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(careful.querySelector('input')!)
    fireEvent.click(getByTestId('floor-preset-apply'))
    const changes = await findByTestId('floor-preset-changes')
    expect(sent).toEqual([{ preset: 'careful' }])
    expect(changes.textContent).toContain('Auditor: off → on')
    expect(applied).toBe(1)
  })
})
