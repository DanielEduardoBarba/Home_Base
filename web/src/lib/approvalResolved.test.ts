import { describe, expect, test } from 'bun:test'
import {
  APPROVAL_RESOLVE_REFUSAL,
  applyApprovalResolved,
} from './approvalResolved'
import type { PendingApproval } from './chatTypes'

const EXPIRY = 'This approval has expired and can no longer be approved or dismissed'

function card(id: string): PendingApproval {
  return {
    id,
    kind: 'shell',
    tool: 'Shell',
    detail: id,
    command: id,
  }
}

describe('approval-resolved display', () => {
  test('a refused resolve with an error keeps the card and shows that error', () => {
    const onScreen = applyApprovalResolved([card('a'), card('b')], {
      id: 'a',
      ok: false,
      error: EXPIRY,
    })
    expect(onScreen.notice).toBe(EXPIRY)
    expect(onScreen.pending.map((p) => p.id)).toEqual(['a', 'b'])
    expect(onScreen.pending[0]?.resolveError).toBe(EXPIRY)
    expect(onScreen.pending[1]?.resolveError).toBeUndefined()

    // The click handler drops the card before the frame arrives. Put it back.
    const restored = applyApprovalResolved([], { id: 'a', ok: false, error: EXPIRY }, card('a'))
    expect(restored.notice).toBe(EXPIRY)
    expect(restored.pending).toEqual([{ ...card('a'), resolveError: EXPIRY }])
  })

  test('a successful resolve removes the card and shows no error', () => {
    const applied = applyApprovalResolved([card('a'), card('b')], { id: 'a', ok: true })
    expect(applied.notice).toBeNull()
    expect(applied.pending.map((p) => p.id)).toEqual(['b'])

    const alreadyGone = applyApprovalResolved([], { id: 'a', ok: true }, card('a'))
    expect(alreadyGone.notice).toBeNull()
    expect(alreadyGone.pending).toEqual([])

    const timedOut = applyApprovalResolved([card('a')], { id: 'a' })
    expect(timedOut.notice).toBeNull()
    expect(timedOut.pending).toEqual([])
  })

  test('ok:false with no error keeps the card and shows the fallback refusal', () => {
    for (const error of [null, undefined, '']) {
      const onScreen = applyApprovalResolved([card('a')], { id: 'a', ok: false, error })
      expect(onScreen.notice).toBe(APPROVAL_RESOLVE_REFUSAL)
      expect(onScreen.pending).toEqual([{ ...card('a'), resolveError: APPROVAL_RESOLVE_REFUSAL }])

      const restored = applyApprovalResolved([], { id: 'a', ok: false, error }, card('a'))
      expect(restored.notice).toBe(APPROVAL_RESOLVE_REFUSAL)
      expect(restored.pending[0]?.resolveError).toBe(APPROVAL_RESOLVE_REFUSAL)
    }

    // A later ok:false after success already cleared the card stays quiet.
    const duplicate = applyApprovalResolved([], { id: 'a', ok: false, error: null })
    expect(duplicate.notice).toBeNull()
    expect(duplicate.pending).toEqual([])
  })
})
