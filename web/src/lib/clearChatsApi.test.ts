import { describe, expect, test } from 'bun:test'
import {
  CLEAR_ALL_WORD,
  canClear,
  legacyHint,
  confirmTypedOk,
  plural,
  resultMessage,
  scopeBody,
  scopeLabel,
  skipSummary,
  unregisteredNote,
  type ClearPreview,
  type ClearScope,
} from './clearChatsApi'

const ws: ClearScope = { scope: 'workspace', projectId: 'p1', includeWork: false, includeLegacy: true }
const all: ClearScope = { scope: 'all', includeWork: false, includeLegacy: true }
const pv = (n: number): ClearPreview => ({
  ok: true,
  confirmWord: CLEAR_ALL_WORD,
  scope: 'all',
  includeWork: false,
  includeLegacy: true,
  willClear: n,
  willSkip: 0,
  skippedByReason: {},
  untouched: 0,
  projects: [],
})

describe('clear chats helpers', () => {
  test('scopeBody always carries an explicit scope; projectId only for workspace', () => {
    expect(scopeBody(ws)).toEqual({ scope: 'workspace', projectId: 'p1', includeWork: false, includeLegacy: true })
    expect(scopeBody(all)).toEqual({ scope: 'all', includeWork: false, includeLegacy: true })
    expect('projectId' in scopeBody(all)).toBe(false)
  })

  test('work chats are a separate flag, off unless chosen', () => {
    expect(scopeBody(ws).includeWork).toBe(false)
    expect(scopeBody({ ...ws, includeWork: true }).includeWork).toBe(true)
  })

  test('canClear needs a preview with chats and a workspace for workspace scope', () => {
    expect(canClear(ws, null)).toBe(false)
    expect(canClear(ws, pv(0))).toBe(false)
    expect(canClear(ws, pv(3))).toBe(true)
    expect(canClear({ ...ws, projectId: undefined }, pv(3))).toBe(false)
    expect(canClear(all, pv(3))).toBe(true)
  })

  test('all scope needs the typed word; workspace scope does not', () => {
    expect(confirmTypedOk(all, '')).toBe(false)
    expect(confirmTypedOk(all, 'clear')).toBe(false)
    expect(confirmTypedOk(all, 'clear all')).toBe(true)
    expect(confirmTypedOk(all, ' CLEAR ALL ')).toBe(true)
    expect(confirmTypedOk(ws, '')).toBe(true)
  })

  test('labels name the scope', () => {
    expect(scopeLabel(all)).toContain('ALL workspaces')
    expect(scopeLabel(ws, 'Home Base')).toBe('Home Agent chats in Home Base')
    expect(scopeLabel({ ...ws, includeWork: true }, 'Home Base')).toContain('Work')
  })

  test('result message reports cleared and skipped with reasons', () => {
    expect(plural(1, 'chat')).toBe('1 chat')
    expect(plural(2, 'chat')).toBe('2 chats')
    expect(skipSummary({ running: 1, recursive_awaiting_approval: 2 })).toBe(
      '1 running now · 2 Recursive job awaiting approval',
    )
    expect(
      resultMessage({ ok: true, cleared: 4, skipped: 1, skippedByReason: { job_running: 1 }, untouched: 0, permanent: true }),
    ).toBe('Cleared 4 chats, skipped 1. Skipped: 1 has a running job.')
    expect(
      resultMessage({ ok: true, cleared: 1, skipped: 0, skippedByReason: {}, untouched: 0, permanent: true }),
    ).toBe('Cleared 1 chat, skipped 0.')
  })
})

describe('legacy count + unregistered note', () => {
  test('legacyHint shows the count when known', () => {
    expect(legacyHint(3)).toContain('3 older chats found')
    expect(legacyHint(1)).toContain('1 older chat found')
    expect(legacyHint(undefined)).not.toContain('found')
  })
  test('unregisteredNote only appears when there are unregistered workspaces', () => {
    expect(unregisteredNote(pv(2))).toBe('')
    const p = { ...pv(5), unregistered: { workspaces: 2, clear: 3, skipped: 0, untouched: 0 } }
    expect(unregisteredNote(p)).toContain('3 chats in 2 unregistered workspaces')
  })
})
