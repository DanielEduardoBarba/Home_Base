'use client'

/**
 * 1.26 — per-bot spending cap. Tokens are counted when the SDK reports them;
 * turns (one per started run) always. At the cap new runs don't start and the
 * chat shows a notice; Resume clears this window's usage.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import {
  draftFromCap,
  spendBodyFromDraft,
  spendSummary,
  SPEND_CAP_BOUNDARY_NOTE,
  spendCapLabelFor,
  type BotSpendState,
  type SpendDraft,
  type SpendPeriod,
} from '../../lib/botSpendForm'

export function BotSpendPanel({ botId }: { botId: string }) {
  const [state, setState] = useState<BotSpendState | null>(null)
  const [draft, setDraft] = useState<SpendDraft>(draftFromCap(null))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const apply = (s: BotSpendState) => {
    setState(s)
    setDraft(draftFromCap(s.cap))
  }

  const load = useCallback(async () => {
    try {
      apply(await api.botSpendGet(botId))
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [botId])

  useEffect(() => {
    void load()
  }, [load])

  const save = async () => {
    const v = spendBodyFromDraft(draft, state?.cap?.maxTokens ?? null)
    if (!v.ok) {
      setError(v.error)
      return
    }
    setBusy(true)
    try {
      apply(await api.botSpendSet(botId, v.body))
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const resume = async () => {
    setBusy(true)
    try {
      apply(await api.botSpendResume(botId))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="hb-bots-connectors hb-bots-spend">
      <h4 className="hb-bots-spend-title">Spending cap</h4>
      <p className="hb-bots-empty-hint">
        Tokens are counted when the model reports them; turns (one per run) are always counted. At the cap, new
        work for this bot doesn&apos;t start and its chat shows a notice. Leave both blank for no cap.
      </p>
      <p className="hb-bots-empty-hint hb-bots-spend-boundary">{SPEND_CAP_BOUNDARY_NOTE}</p>
      {state?.warning ? (
        <p className="hb-bots-spend-warning" role="alert">
          {state.warning}
        </p>
      ) : null}
      {state ? <p className={state.over ? 'hb-bots-spend-over' : ''}>{spendSummary(state)}</p> : null}
      <div className="hb-bots-spend-row">
        <label>
          Per
          <select
            value={draft.period}
            onChange={(e) => setDraft({ ...draft, period: e.target.value as SpendPeriod })}
            disabled={busy}
          >
            <option value="day">day</option>
            <option value="week">week</option>
            <option value="month">month</option>
          </select>
        </label>
        <label>
          Max tokens
          <input
            inputMode="numeric"
            value={draft.maxTokens}
            placeholder="none"
            onChange={(e) => setDraft({ ...draft, maxTokens: e.target.value })}
            disabled={busy}
          />
        </label>
        <label>
          Max turns
          <input
            inputMode="numeric"
            value={draft.maxTurns}
            placeholder="none"
            onChange={(e) => setDraft({ ...draft, maxTurns: e.target.value })}
            disabled={busy}
          />
        </label>
        <button type="button" className="hb-btn hb-btn-sm" onClick={() => void save()} disabled={busy}>
          Save
        </button>
        {state?.over ? (
          <button type="button" className="hb-btn hb-btn-sm hb-btn-ghost" onClick={() => void resume()} disabled={busy}>
            Resume
          </button>
        ) : null}
      </div>
      {spendCapLabelFor(draft.maxTokens) ? (
        <p className="hb-bots-spend-warning hb-bots-spend-label" role="note">
          {spendCapLabelFor(draft.maxTokens)}
        </p>
      ) : null}
      {error ? <p className="hb-bots-error">{error}</p> : null}
    </div>
  )
}
