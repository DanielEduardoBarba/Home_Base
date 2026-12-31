import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { FloorView } from './FloorView'
import type { FactoryFloorDetail } from '../../lib/factoryApi'

function detail(): FactoryFloorDetail {
  return {
    floor: {
      id: 'fl_spec',
      slug: 'spec',
      name: 'Spec Floor',
      idea: 'idea',
      isDevcon1: true,
      status: 'active',
      stage: 'spec1',
      settings: {},
      workspaceProjectId: 'demo',
    },
    team: [],
    spend: { tokens: 0, turns: 0 },
    spendCap: null,
    usageOverride: false,
    blocked: false,
    pendingGates: [
      {
        kind: 'dan_gate',
        gate: 'spec',
        stage: 'spec1',
        asks: 'Approve the spec so the Floor can move past the first spec stage.',
        expiresAt: null,
        expiryNote: 'No expiry.',
      },
    ],
    ownerApproval: {
      id: 'oa_test_1',
      floorId: 'fl_spec',
      projectId: 'demo',
      stage: 'spec1',
      gate: 'spec',
      status: 'pending',
      createdAt: 1,
    },
    work: { state: 'waiting_you', stage: 'spec1' },
    progress: { percentVerified: 0, eta: { range: null, confidence: 'unknown' } },
  }
}

const realFetch = globalThis.fetch

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterEach(() => {
  cleanup()
  globalThis.fetch = realFetch
})
afterAll(async () => {
  cleanup()
  await Bun.sleep(30)
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister()
})

describe('Floor owner spec approval', () => {
  test('the Floor page shows the pending request and posts approve or reject with a note', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = []
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url)
      calls.push({
        url: href,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (href.includes('/ledger')) {
        return new Response(JSON.stringify({ entries: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ request: { id: 'oa_test_1', status: 'approved' }, advanced: false, idempotent: false }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })

    const view = render(
      createElement(FloorView, {
        detail: detail(),
        instanceLocked: false,
        reloadToken: 0,
        onBack: () => undefined,
        onArchive: () => undefined,
        onRestore: () => undefined,
        onAdd: async () => undefined,
        onReload: () => undefined,
      }),
    )
    expect(view.getByTestId('floor-owner-approval')).toBeTruthy()
    expect(view.queryByTestId('floor-gate-spec')).toBeNull()
    const note = view.getByTestId('floor-owner-approval-note') as HTMLTextAreaElement
    note.value = 'Looks good'
    fireEvent.change(note, { target: { value: 'Looks good' } })
    fireEvent.click(view.getByTestId('floor-owner-approval-approve'))
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes('/api/factory/owner-approvals/oa_test_1/decide'))).toBe(true),
    )
    const approve = calls.find((c) => c.url.includes('/owner-approvals/oa_test_1/decide'))
    expect(approve?.method).toBe('POST')
    expect(approve?.body).toEqual({ decision: 'approve', note: 'Looks good' })
  })
})
