/** 1.26 — per-bot spending cap form helpers (pure, tested). */
export type SpendPeriod = 'day' | 'week' | 'month'
export type BotSpendCap = { period: SpendPeriod; maxTokens?: number; maxTurns?: number; updatedAt?: number }
export type BotSpendUsage = { window: string; tokens: number; turns: number; tokensKnown?: boolean }
export type BotSpendState = { cap: BotSpendCap | null; usage: BotSpendUsage; over: boolean; reason: string; warning?: string; capLabel?: string }

/** Smallest token cap a NEW cap may have (a model call is ~17,000 tokens, mostly context). */
export const MIN_TOKEN_CAP = 50_000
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
  /** The token cap already saved, if any: re-saving it unchanged is allowed even below the minimum. */
  existingMaxTokens?: number | null,
): { ok: true; body: { period: SpendPeriod; maxTokens: number | null; maxTurns: number | null } } | { ok: false; error: string } {
  const parse = (raw: string, label: string): number | null | string => {
    const s = raw.replace(/[,_\s]/g, '')
    if (!s) return null
    if (!/^\d+$/.test(s) || Number(s) <= 0) return `${label} must be a positive whole number`
    return Number(s)
  }
  const t = parse(d.maxTokens, 'Token cap')
  if (typeof t === 'string') return { ok: false, error: t }
  if (typeof t === 'number' && t < MIN_TOKEN_CAP && t !== existingMaxTokens) {
    return {
      ok: false,
      error: `A token cap below ${MIN_TOKEN_CAP.toLocaleString('en-US')} can't be held: one model call is about 17,000 tokens, mostly the bot's own context. Use a turn cap instead (it is exact), or set at least 50,000 tokens.`,
    }
  }
  const r = parse(d.maxTurns, 'Turn cap')
  if (typeof r === 'string') return { ok: false, error: r }
  return { ok: true, body: { period: d.period, maxTokens: t, maxTurns: r } }
}

export function spendSummary(s: BotSpendState | null): string {
  if (!s) return ''
  const per = s.cap?.period || 'day'
  const parts = [`${s.usage.turns} turn${s.usage.turns === 1 ? '' : 's'}`]
  // SDK 1.3.x never emits model-call-completed. Missing usage is unknown, never 0 or $0.
  if (s.usage.tokensKnown === false) parts.push('tokens unknown')
  else if (s.usage.tokens) parts.push(`${s.usage.tokens.toLocaleString('en-US')} tokens`)
  const used = `Used this ${per}: ${parts.join(', ')}.`
  if (!s.cap) return `${used} No cap set.`
  return s.over ? `${used} Paused at its cap (${s.reason}).` : used
}

/** Token caps below this let a bot do very little. */
export const USEFUL_TOKEN_CAP = 200_000
/** Same wording as the server's SPEND_CAP_LABEL. */
export const SPEND_CAP_LABEL =
  "A 50,000-token cap allows only about 2 model calls: roughly one short answer, not a multi-tool task. For a tight limit use a turn cap (it is exact); a token cap that lets a bot finish real work needs about 200,000 or more."

/** The label for a token cap typed in the form (empty when it is big enough for real work). */
export function spendCapLabelFor(raw: string): string {
  const n = Number(String(raw).replace(/[,_\s]/g, ''))
  return Number.isFinite(n) && n > 0 && n < USEFUL_TOKEN_CAP ? SPEND_CAP_LABEL : ''
}

/** Same wording as the server's SPEND_CAP_BOUNDARY_NOTE. */
export const SPEND_CAP_BOUNDARY_NOTE =
  SPEND_CAP_LABEL + " " +
  "A turn cap is exact. A token cap needs at least 50,000 tokens (a model call is about 17,000, mostly the bot's context); smaller caps already set stay as set and show a warning, and new ones are refused — use a turn cap instead. Before EVERY model call Home Base checks that what is left covers that call's estimated size (the bot's recent calls, or about 20,000 until it has any) and stops the run if not; a call that is streaming is also stopped once its output reaches the cap. A call already in flight is not cut inside its prompt, so a cap is passed only when a call is bigger than estimated (about 10% or less at 50,000 and up)."
