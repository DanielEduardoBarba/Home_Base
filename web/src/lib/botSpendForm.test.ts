import { describe, expect, test } from 'bun:test'
import { draftFromCap, spendBodyFromDraft, spendSummary } from './botSpendForm'

describe('botSpendForm', () => {
  test('draft round-trip and validation', () => {
    expect(draftFromCap(null)).toEqual({ period: 'day', maxTokens: '', maxTurns: '' })
    expect(draftFromCap({ period: 'week', maxTurns: 20 })).toEqual({ period: 'week', maxTokens: '', maxTurns: '20' })
    expect(spendBodyFromDraft({ period: 'month', maxTokens: '1,000,000', maxTurns: '' })).toEqual({
      ok: true,
      body: { period: 'month', maxTokens: 1000000, maxTurns: null },
    })
    expect(spendBodyFromDraft({ period: 'day', maxTokens: '-5', maxTurns: '' })).toEqual({
      ok: false,
      error: 'Token cap must be a positive whole number',
    })
    expect(spendBodyFromDraft({ period: 'day', maxTokens: '', maxTurns: '1.5' }).ok).toBe(false)
  })
  test('summary', () => {
    const usage = { window: '2026-12-04', tokens: 2000, turns: 3 }
    expect(spendSummary({ cap: null, usage, over: false, reason: '' })).toBe(
      'Used this day: 3 turns, 2,000 tokens. No cap set.',
    )
    const unknown = spendSummary({
      cap: null,
      usage: { window: '2026-12-04', tokens: 0, turns: 1, tokensKnown: false },
      over: false,
      reason: '',
    })
    expect(unknown).toBe('Used this day: 1 turn, tokens unknown. No cap set.')
    expect(unknown).not.toContain('$0')
    expect(unknown).not.toMatch(/\b0 tokens\b/)
    expect(
      spendSummary({ cap: { period: 'day', maxTokens: 1500 }, usage, over: true, reason: '2,000 of 1,500 tokens this day' }),
    ).toContain('Paused at its cap (2,000 of 1,500 tokens this day)')
  })
})
