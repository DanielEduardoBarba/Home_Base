/** 1.26 — per-bot spending cap form helpers (pure, tested). */
export type SpendPeriod = 'day' | 'week' | 'month'
export type BotSpendCap = { period: SpendPeriod; maxTokens?: number; maxTurns?: number; updatedAt?: number }
export type BotSpendUsage = { window: string; tokens: number; turns: number }
export type BotSpendState = { cap: BotSpendCap | null; usage: BotSpendUsage; over: boolean; reason: string }
export type SpendDraft = { period: SpendPeriod; maxTokens: string; maxTurns: string }

export function draftFromCap(cap: BotSpendCap | null): SpendDraft {
  return {
    period: cap?.period || 'day',
    maxTokens: cap?.maxTokens ? String(cap.maxTokens) : '',
    maxTurns: cap?.maxTurns ? String(cap.maxTurns) : '',
  }
}

/** Validates a draft into the PUT body; blank fields mean "no cap of that kind". */
export function spendBodyFromDraft(
  d: SpendDraft,
): { ok: true; body: { period: SpendPeriod; maxTokens: number | null; maxTurns: number | null } } | { ok: false; error: string } {
  const parse = (raw: string, label: string): number | null | string => {
    const s = raw.replace(/[,_\s]/g, '')
    if (!s) return null
    if (!/^\d+$/.test(s) || Number(s) <= 0) return `${label} must be a positive whole number`
    return Number(s)
  }
  const t = parse(d.maxTokens, 'Token cap')
  if (typeof t === 'string') return { ok: false, error: t }
  const r = parse(d.maxTurns, 'Turn cap')
  if (typeof r === 'string') return { ok: false, error: r }
  return { ok: true, body: { period: d.period, maxTokens: t, maxTurns: r } }
}

export function spendSummary(s: BotSpendState | null): string {
  if (!s) return ''
  const per = s.cap?.period || 'day'
  const parts = [`${s.usage.turns} turn${s.usage.turns === 1 ? '' : 's'}`]
  if (s.usage.tokens) parts.push(`${s.usage.tokens.toLocaleString('en-US')} tokens`)
  const used = `Used this ${per}: ${parts.join(', ')}.`
  if (!s.cap) return `${used} No cap set.`
  return s.over ? `${used} Paused at its cap (${s.reason}).` : used
}

/** Same wording as the server's SPEND_CAP_BOUNDARY_NOTE. */
export const SPEND_CAP_BOUNDARY_NOTE =
  'The cap is checked before each pass (each run, double-check, worker, reviewer). A turn cap is exact. Token caps are counted per model call: a pass does not start when less than about one model call is left (a single call can be tens of thousands of tokens, mostly the prompt), and a running pass is stopped as soon as the cap is reached or its next call would pass it — so a token cap is exceeded by at most part of one model call.'
