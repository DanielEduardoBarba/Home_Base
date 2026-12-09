import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BotDraftCard } from '../components/bots/BotDraftCard'
import { BotMcpAuthCard } from '../components/bots/BotMcpAuthCard'
import {
  APPROVAL_EXPIRY_NOTICE_MS,
  APPROVAL_RESOLVE_REFUSAL,
  applyApprovalResolved,
  applyServerPendingApprovals,
  approvalActionsLocked,
  armApprovalNoticeClear,
  isApprovalExpiryNotice,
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

  test('a workspace snapshot does not bring an expired card back as a normal pending card', () => {
    const expired = { ...card('a'), resolveError: EXPIRY, expiresAt: 5_000 }
    const clean = { ...card('a'), expiresAt: 9_000 }
    const kept = applyServerPendingApprovals([expired, card('b')], [clean, card('c')], 1_000)
    expect(kept.map((p) => p.id)).toEqual(['c'])

    // Home and back mounts with an empty previous list. A past deadline still does not show.
    const fresh = applyServerPendingApprovals([], [{ ...card('a'), expiresAt: 500 }, card('b')], 1_000)
    expect(fresh.map((p) => p.id)).toEqual(['b'])

    const live = applyServerPendingApprovals([], [{ ...card('a'), expiresAt: 5_000 }], 1_000)
    expect(live.map((p) => p.id)).toEqual(['a'])
  })

  test('restored expiry locks Approve/Deny, and the extra notice clears itself', () => {
    expect(isApprovalExpiryNotice(EXPIRY)).toBe(true)
    expect(isApprovalExpiryNotice(APPROVAL_RESOLVE_REFUSAL)).toBe(false)
    expect(approvalActionsLocked({ resolveError: EXPIRY })).toBe(true)
    expect(approvalActionsLocked(card('a'))).toBe(false)

    const slot: { id: number | null } = { id: null }
    let error = ''
    let armed: (() => void) | null = null
    let armedMs = 0
    const setError = (update: (current: string) => string) => {
      error = update(error)
    }
    armApprovalNoticeClear(
      EXPIRY,
      setError,
      slot,
      (fn, ms) => {
        armed = fn
        armedMs = ms
        return 7
      },
      () => {},
    )
    error = EXPIRY
    expect(armedMs).toBe(APPROVAL_EXPIRY_NOTICE_MS)
    expect(slot.id).toBe(7)
    error = 'a newer error'
    armed!()
    expect(error).toBe('a newer error')

    error = EXPIRY
    armed!()
    expect(error).toBe('')

    armed = null
    armApprovalNoticeClear(APPROVAL_RESOLVE_REFUSAL, setError, slot, (fn, ms) => {
      armed = fn
      armedMs = ms
      return 8
    }, () => {})
    expect(armed).toBeNull()
  })

  test('restored draft and connect cards render Approve/Deny disabled after expiry', () => {
    const draft = renderToStaticMarkup(
      createElement(BotDraftCard, {
        approval: {
          id: 'd',
          kind: 'connector_send',
          tool: 'mail:send_email',
          detail: 'x',
          resolveError: EXPIRY,
          draft: {
            draftId: 'cd',
            botName: 'Mailer',
            fields: [{ label: 'To', value: 'a@b.c' }],
          },
        },
        onResolve: () => {},
      }),
    )
    expect(draft).toContain(EXPIRY)
    expect(draft.match(/disabled=""/g)?.length).toBe(2)

    const connect = renderToStaticMarkup(
      createElement(BotMcpAuthCard, {
        approval: {
          id: 'm',
          kind: 'mcp_auth',
          tool: 'mcp_auth:github',
          detail: 'Connect',
          resolveError: EXPIRY,
          connector: { connectorName: 'GitHub', botId: 'bot-1' },
        },
        botId: 'bot-1',
        onResolve: () => {},
      }),
    )
    expect(connect).toContain(EXPIRY)
    expect(connect.match(/disabled=""/g)?.length).toBeGreaterThanOrEqual(2)
  })

  test('chat and bots approval buttons lock, and both error surfaces arm a clear', () => {
    const root = join(import.meta.dir, '..')
    const chat = readFileSync(join(root, 'components/ChatPanel.tsx'), 'utf8')
    const bots = readFileSync(join(root, 'components/bots/BotChatPanel.tsx'), 'utf8')
    const hook = readFileSync(join(root, 'hooks/useBotChat.ts'), 'utf8')
    expect(chat).toContain('disabled={approvalActionsLocked(ap)}')
    expect(chat).toContain('armApprovalNoticeClear')
    expect(chat).toContain('applyServerPendingApprovals')
    expect(bots).toContain('disabled={approvalActionsLocked(ap)}')
    expect(hook).toContain('armApprovalNoticeClear')
    expect(hook).toContain('applyServerPendingApprovals')
  })
})
