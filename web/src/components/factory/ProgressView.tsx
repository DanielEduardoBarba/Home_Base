'use client'

import { useState } from 'react'
import type { FactoryProgress, FactoryLedgerEntry, FactorySpendCap, FactoryTeamBot } from '../../lib/factoryApi'
import {
  claimCaption,
  developmentFocus,
  formatStoredPercent,
  latestDropBanner,
  laterSlots,
  ledgerKindLabel,
  ledgerRowView,
  ledgerTimeLabel,
  sparklinePoints,
  spendCapDisplay,
  stageProgressDetail,
} from '../../lib/factoryProgress'
import { FACTORY_STAGES, nameAlreadyHasRole, roleLabel, stageCountLabel, stageTitle } from '../../lib/factoryView'

export function ProgressView({
  progress,
  team,
  entries,
  spend,
  spendCap,
  blocked,
  onRegister,
}: {
  progress: FactoryProgress
  team: FactoryTeamBot[]
  entries: FactoryLedgerEntry[]
  spend: { tokens: number; turns: number }
  spendCap: FactorySpendCap
  blocked: boolean
  onRegister: (stage: string, label: string) => Promise<void>
}) {
  const percent = formatStoredPercent(progress.percentVerified)
  const banner = latestDropBanner(progress.drops)
  const cap = spendCapDisplay(spendCap, spend.tokens)
  const spark = sparklinePoints(progress.history)
  const focus = developmentFocus(team, entries)
  const tail = entries.slice(-5).reverse()
  const merges = entries.filter((e) => e.kind === 'merge')
  const items = progress.items || []
  const stages = progress.stages || []
  const [criterionStage, setCriterionStage] = useState<string>(FACTORY_STAGES[5])
  const [criterion, setCriterion] = useState('')
  const [criterionError, setCriterionError] = useState('')
  const [criterionBusy, setCriterionBusy] = useState(false)

  return (
    <div className="flex flex-col gap-3 min-w-0 max-w-full">
      {banner ? (
        <p role="status" className="text-sm break-words rounded px-2 py-1 bg-red-500/10">
          {banner.text}
        </p>
      ) : null}
      <div className="hb-factory-stages" aria-label="Stages">
        {stages.map((stage) => (
          <div
            key={stage.stage}
            data-testid={`floor-stage-${stage.stage}`}
            className="hb-factory-stage hb-surface px-2 py-1 text-xs min-w-0"
          >
            <p className="font-medium">{stageTitle(stage.stage)}</p>
            <p className="text-mute">{stageCountLabel(stage.stage)}</p>
            <div className="h-1.5 rounded bg-black/10 overflow-hidden my-1" aria-hidden>
              <div className="h-full bg-amber-700" style={{ width: `${Math.min(100, stage.percent)}%` }} />
            </div>
            <p className="break-words">{stageProgressDetail(stage)}</p>
            <p className="text-mute break-words">Plan weight {stage.planWeight}</p>
            {stage.signoff ? (
              <p className="text-mute break-words">
                {stage.signoff.role === 'ops' ? 'Ops' : 'QA'} sign-off
                {stage.signoff.ts ? ` · ${ledgerTimeLabel(stage.signoff.ts)}` : ''}
              </p>
            ) : null}
          </div>
        ))}
      </div>
      <p className="text-xs text-mute">Scroll sideways for all 11 stages.</p>
      <section className="min-w-0">
        <h3 className="text-sm font-medium">Development focus</h3>
        <ul className="text-sm flex flex-col gap-1">
          {focus.map((bot) => {
            const role = roleLabel(bot.role)
            const caption = bot.caption || claimCaption('')
            return (
              <li key={bot.id} className="break-words">
                <span className="font-medium">{bot.name}</span>
                {nameAlreadyHasRole(bot.name, role) ? null : <span className="text-mute"> · {role}</span>}
                <span className="text-mute"> · </span>
                {caption}
              </li>
            )
          })}
        </ul>
      </section>
      <section className="min-w-0">
        <h3 className="text-sm font-medium">Latest activity</h3>
        {tail.length ? (
          <ul className="text-xs flex flex-col gap-1">
            {tail.map((entry) => {
              const row = ledgerRowView(entry)
              return (
                <li key={entry.id} className="break-words">
                  {ledgerKindLabel(row.kind)} · {row.actor} · {ledgerTimeLabel(entry.ts)}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="text-sm text-mute">No activity yet.</p>
        )}
      </section>
      <section className="min-w-0">
        <h3 className="text-sm font-medium">Merges</h3>
        <p className="text-sm text-mute">{merges.length ? `${merges.length} recorded` : 'No merges yet.'}</p>
      </section>
      <section className="min-w-0">
        <h3 className="text-sm font-medium">Criteria</h3>
        <p className="text-xs text-mute break-words">
          The percent is the share of criteria a human has verified. Bot claims do not move it. Fail and reopen
          need a criterion.
        </p>
        {items.length ? (
          <ul className="text-sm flex flex-col gap-1">
            {items.map((item) => (
              <li key={item.id} className="break-words">
                {item.label} · {stageTitle(item.stage)} · {item.status}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-mute">No criteria yet. Add one to verify, fail, or reopen it.</p>
        )}
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            const label = criterion.trim()
            if (!label) {
              setCriterionError('Name the criterion')
              return
            }
            setCriterionError('')
            setCriterionBusy(true)
            void onRegister(criterionStage, label)
              .then(() => setCriterion(''))
              .catch((err: unknown) =>
                setCriterionError(err instanceof Error ? err.message : 'Could not add the criterion'),
              )
              .finally(() => setCriterionBusy(false))
          }}
        >
          <label className="block text-sm">
            Criterion stage
            <select
              className="mt-1 w-full hb-input"
              aria-label="Criterion stage"
              value={criterionStage}
              onChange={(e) => setCriterionStage(e.target.value)}
            >
              {FACTORY_STAGES.map((stage) => (
                <option key={stage} value={stage}>
                  {stageTitle(stage)} · {stageCountLabel(stage)}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            Criterion
            <input
              className="mt-1 w-full hb-input"
              value={criterion}
              onChange={(e) => setCriterion(e.target.value)}
              placeholder="What QA or Ops will sign"
              required
            />
          </label>
          <button type="submit" className="hb-btn self-start" disabled={criterionBusy}>
            {criterionBusy ? 'Adding…' : 'Add criterion'}
          </button>
        </form>
        {criterionError ? (
          <p className="text-sm text-danger break-words" role="alert">
            {criterionError}
          </p>
        ) : null}
      </section>
      <section className="flex flex-col gap-1 text-sm text-mute">
        {laterSlots().map((slot) => (
          <p key={slot.id}>
            {slot.label} · {slot.state}
          </p>
        ))}
      </section>
      <section className="min-w-0 text-sm" aria-label="Health">
        <p>
          Spend {spend.tokens} tokens / {spend.turns} turns
        </p>
        <p className="break-words">{cap ? cap.text : 'No spend cap shown'}</p>
        <p>Crossing a shown spend cap does not block this Floor.</p>
        <p>{blocked ? '1 blocker' : '0 blockers'} · Lanes 0 · EAS builds 0 · OTA 0</p>
        <p className="text-mute">Stored percent {percent}</p>
        {spark ? (
          <svg
            className="hb-factory-spark"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            role="img"
            aria-label="Burn-down from stored progress"
          >
            <polyline fill="none" stroke="currentColor" strokeWidth="2" points={spark} />
          </svg>
        ) : (
          <p>Burn-down · Not started</p>
        )}
      </section>
    </div>
  )
}
