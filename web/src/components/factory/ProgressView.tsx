'use client'

import type { FactoryProgress, FactoryLedgerEntry, FactorySpendCap, FactoryTeamBot } from '../../lib/factoryApi'
import {
  claimCaption,
  developmentFocus,
  formatStoredPercent,
  latestDropBanner,
  laterSlots,
  ledgerRowView,
  sparklinePoints,
  spendCapDisplay,
  stageStatusLabel,
} from '../../lib/factoryProgress'
import { stageLabel } from '../../lib/factoryView'

export function ProgressView({
  progress,
  team,
  entries,
  spend,
  spendCap,
  blocked,
}: {
  progress: FactoryProgress
  team: FactoryTeamBot[]
  entries: FactoryLedgerEntry[]
  spend: { tokens: number; turns: number }
  spendCap: FactorySpendCap
  blocked: boolean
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
            <p className="font-medium truncate">{stageLabel(stage.stage)}</p>
            <div className="h-1.5 rounded bg-black/10 overflow-hidden my-1" aria-hidden>
              <div className="h-full bg-amber-700" style={{ width: `${Math.min(100, stage.percent)}%` }} />
            </div>
            <p className="break-words">
              {formatStoredPercent(stage.percent)} · {stageStatusLabel(stage.status)}
            </p>
            <p className="text-mute break-words">
              {stage.itemWeight > 0 ? `weight ${stage.itemWeight}` : `plan weight ${stage.planWeight}`}
            </p>
            {stage.signoff ? (
              <p className="text-mute break-words">
                Signed {stage.signoff.actorId}
                {stage.signoff.role ? ` · ${stage.signoff.role}` : ''}
              </p>
            ) : null}
          </div>
        ))}
      </div>
      <section className="min-w-0">
        <h3 className="text-sm font-medium">Development focus</h3>
        <ul className="text-sm flex flex-col gap-1">
          {focus.map((bot) => (
            <li key={bot.id} className="break-words">
              <span className="font-medium">{bot.name}</span>
              <span className="text-mute"> · {bot.role} · </span>
              {bot.caption || claimCaption('')}
            </li>
          ))}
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
                  {row.kind} · {row.actor} · {row.time}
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
        {items.length ? (
          <ul className="text-sm flex flex-col gap-1">
            {items.map((item) => (
              <li key={item.id} className="break-words">
                {item.label} · {item.status}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-mute">Criteria grid · Not started</p>
        )}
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
