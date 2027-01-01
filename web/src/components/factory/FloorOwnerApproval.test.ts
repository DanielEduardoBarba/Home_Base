import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { FloorView } from './FloorView'
import { SpecReview } from './SpecReview'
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

const SPEC = '# Lamp spec\n\nBuild a desk lamp.\n\n[bad](javascript:alert(1))\n\n<script>alert(1)</script>\n'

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
  test('the Floor page opens spec review instead of approving unseen', () => {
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
        onReviewSpec: () => undefined,
      }),
    )
    expect(view.getByTestId('floor-owner-approval')).toBeTruthy()
    expect(view.getByTestId('floor-owner-approval-review')).toBeTruthy()
    expect(view.queryByTestId('floor-owner-approval-approve')).toBeNull()
    expect(view.queryByTestId('floor-gate-spec')).toBeNull()
  })
})

describe('Spec review screen', () => {
  test('renders the spec markdown and shows Approve and Reject only after it loads', async () => {
    let resolveFetch: ((value: Response) => void) | undefined
    globalThis.fetch = (async (url: string | URL) => {
      const href = String(url)
      if (href.includes('/api/factory/owner-approvals/oa_test_1') && !href.includes('/decide')) {
        return await new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as typeof fetch

    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })

    const view = render(
      createElement(SpecReview, {
        approvalId: 'oa_test_1',
        onBack: () => undefined,
      }),
    )
    expect(view.queryByTestId('floor-owner-approval-approve')).toBeNull()
    expect(view.queryByTestId('floor-owner-approval-reject')).toBeNull()
    expect(view.getByTestId('spec-review-loading')).toBeTruthy()

    resolveFetch?.(
      new Response(
        JSON.stringify({
          request: { id: 'oa_test_1', status: 'pending', floorId: 'fl_spec', stage: 'spec1' },
          stage: 'spec1',
          floorId: 'fl_spec',
          requester: 'operator',
          sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          specPath: 'docs/factory/spec.md',
          spec: SPEC,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    await waitFor(() => {
      expect(view.getByTestId('spec-review-markdown').textContent).toContain('Lamp spec')
    })
    expect(view.getByTestId('spec-review-markdown').textContent).toContain('Build a desk lamp.')
    expect(view.getByTestId('floor-owner-approval-approve')).toBeTruthy()
    expect(view.getByTestId('floor-owner-approval-reject')).toBeTruthy()
    expect(view.container.querySelector('script')).toBeNull()
    const bad = [...view.container.querySelectorAll('a')].some((a) =>
      String(a.getAttribute('href') || '')
        .toLowerCase()
        .startsWith('javascript:'),
    )
    expect(bad).toBe(false)
  })

  test('shows a warning when the spec SHA is only the current workspace HEAD', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          request: { id: 'oa_head', status: 'pending', floorId: 'fl_spec', stage: 'spec1' },
          stage: 'spec1',
          floorId: 'fl_spec',
          requester: 'floor',
          sha: 'cccccccccccccccccccccccccccccccccccccccc',
          shaSource: 'workspace_head',
          specPath: 'docs/factory/spec.md',
          spec: '# Current spec\n',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch

    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })

    const view = render(
      createElement(SpecReview, {
        approvalId: 'oa_head',
        onBack: () => undefined,
      }),
    )
    await waitFor(() => {
      expect(view.getByTestId('spec-review-unpinned').textContent).toContain('not a pinned spec-gate commit')
    })
    expect(view.getByTestId('spec-review-markdown').textContent).toContain('Current spec')
  })

  test('Approve and Reject stay hidden when the spec fails to load', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ detail: 'spec.md was not found at that commit' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })

    const view = render(
      createElement(SpecReview, {
        approvalId: 'oa_missing',
        onBack: () => undefined,
      }),
    )
    await waitFor(() => {
      expect(view.getByTestId('spec-review-error')).toBeTruthy()
    })
    expect(view.queryByTestId('floor-owner-approval-approve')).toBeNull()
    expect(view.queryByTestId('floor-owner-approval-reject')).toBeNull()
  })

  test('approving from the review screen posts the decision after the spec is visible', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = []
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const href = String(url)
      calls.push({
        url: href,
        method: init?.method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (href.includes('/decide')) {
        return new Response(
          JSON.stringify({ request: { id: 'oa_test_1', status: 'approved' }, advanced: false, idempotent: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          request: { id: 'oa_test_1', status: 'pending', floorId: 'fl_spec', stage: 'spec1' },
          stage: 'spec1',
          floorId: 'fl_spec',
          requester: 'floor',
          sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          specPath: 'docs/factory/spec.md',
          spec: '# Ready\n',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const { setSession } = await import('../../lib/auth')
    setSession({ expiresAt: Math.floor(Date.now() / 1000) + 3600, csrfToken: 'csrf-test' })

    const view = render(
      createElement(SpecReview, {
        approvalId: 'oa_test_1',
        onBack: () => undefined,
      }),
    )
    await waitFor(() => {
      expect(view.getByTestId('floor-owner-approval-approve')).toBeTruthy()
    })
    const note = view.getByTestId('floor-owner-approval-note') as HTMLTextAreaElement
    note.value = 'Looks good'
    fireEvent.change(note, { target: { value: 'Looks good' } })
    fireEvent.click(view.getByTestId('floor-owner-approval-approve'))
    await waitFor(() =>
      expect(calls.some((c) => c.url.includes('/api/factory/owner-approvals/oa_test_1/decide'))).toBe(true),
    )
    const approve = calls.find((c) => c.url.includes('/owner-approvals/oa_test_1/decide'))
    expect(approve?.method).toBe('POST')
    expect(approve?.body).toEqual({
      decision: 'approve',
      note: 'Looks good',
      sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    })
  })
})
