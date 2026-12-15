'use client'

import { useEffect, useRef, useState } from 'react'
import type { FactoryProgress, FactoryLedgerEntry } from '../../lib/factoryApi'
import {
  formatStoredPercent,
  latestDropBanner,
  laterSlots,
  ledgerKindLabel,
  ledgerRowView,
  ledgerTimeLabel,
  sparklinePoints,
  stageProgressDetail,
} from '../../lib/factoryProgress'
import { FACTORY_STAGES, stageCountLabel, stageTitle } from '../../lib/factoryView'
import { ConsoleIcon } from '../ConsoleIcon'

/** Inspect a stage without changing the server's current stage or sign-off target. */
export function ProgressView({ progress, stage }: { progress: FactoryProgress; stage: string }) {
  const stages = progress.stages || []
  const [selected, setSelected] = useState<string | null>(null)
  const rail = useRef<HTMLDivElement>(null)
  const index = Math.max(
    0,
    stages.findIndex((s) => s.stage === (selected ?? stage)),
  )
  const active = stages[index]
  const banner = latestDropBanner(progress.drops)

  function inspect(at: number, focus = false) {
    const item = stages[at]
    if (!item) return
    setSelected(item.stage === stage ? null : item.stage)
    if (focus) rail.current?.querySelectorAll('button')[at]?.focus({ preventScroll: true })
  }

  useEffect(() => {
    const strip = rail.current
    const item = strip?.querySelector<HTMLElement>('[aria-pressed=true]')
    if (!strip || !item) return
    // Scroll only the track, never displace the page or a form being edited.
    const reveal = () => {
      const start = item.offsetLeft - strip.scrollLeft
      if (start < 0 || start + item.offsetWidth > strip.clientWidth) {
        strip.scrollLeft = item.offsetLeft - (strip.clientWidth - item.offsetWidth) / 2
      }
    }
    reveal()
    window.addEventListener('resize', reveal)
    return () => window.removeEventListener('resize', reveal)
  }, [active?.stage])

  return (
    <>
      {banner && (
        <p role="status" className="hb-state-error">
          {banner.text}
        </p>
      )}
      {active && (
        <div className="hb-stage-track">
          <div className="hb-factory-stages" aria-label="Stages" role="group" ref={rail}>
            {stages.map((s, i) => (
              <button
                type="button"
                key={s.stage}
                data-testid={`floor-stage-${s.stage}`}
                className="hb-factory-stage"
                data-status={s.status}
                tabIndex={i === index ? 0 : -1}
                aria-pressed={s.stage === active.stage}
                aria-current={s.stage === stage ? 'step' : undefined}
                onClick={() => inspect(i)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft') inspect(i - 1, true)
                  else if (event.key === 'ArrowRight') inspect(i + 1, true)
                  else if (event.key === 'Home') inspect(0, true)
                  else if (event.key === 'End') inspect(stages.length - 1, true)
                  else return
                  event.preventDefault()
                }}
              >
                <span>
                  <span className="font-mono">{String(i + 1).padStart(2, '0')}</span>{' '}
                  {stageTitle(s.stage)}
                </span>
                <span className="hb-meter" aria-hidden>
                  <span style={{ width: `${Math.min(100, Math.max(0, s.percent))}%` }} />
                </span>
                <span>
                  {s.status === 'done'
                    ? 'Done'
                    : s.status === 'in_progress'
                      ? 'In progress'
                      : 'Not started'}
                  {s.itemWeight > 0 && ` · ${formatStoredPercent(s.percent)}`}
                </span>
              </button>
            ))}
          </div>
          <div className="hb-stage-info">
            <p aria-live="polite">
              <strong>{stageTitle(active.stage)}</strong> · {stageCountLabel(active.stage)} ·{' '}
              {stageProgressDetail(active)}
              {' · '}Plan weight {active.planWeight}
              {active.signoff && (
                <>
                  {' '}
                  · {active.signoff.role === 'ops' ? 'Ops' : 'QA'} sign-off
                  {active.signoff.ts ? ` · ${ledgerTimeLabel(active.signoff.ts)}` : ''}
                </>
              )}
            </p>
            <div className="hb-stage-pager">
              <span>Scroll sideways for all {stages.length} stages.</span>
              <button
                type="button"
                aria-label="Previous stage"
                disabled={index === 0}
                onClick={() => inspect(index - 1)}
              >
                <ConsoleIcon name="previous" />
              </button>
              <button
                type="button"
                aria-label="Next stage"
                disabled={index === stages.length - 1}
                onClick={() => inspect(index + 1)}
              >
                <ConsoleIcon name="next" />
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

export function Criteria({
  progress,
  onRegister,
  onSignoff,
}: {
  progress: FactoryProgress
  onRegister: (stage: string, label: string) => Promise<void>
  onSignoff: () => void
}) {
  const items = progress.items || []
  const [criterionStage, setCriterionStage] = useState<string>(FACTORY_STAGES[5])
  const [criterion, setCriterion] = useState('')
  const [criterionError, setCriterionError] = useState('')
  const [criterionBusy, setCriterionBusy] = useState(false)

  return (
    <section className="hb-floor-panel hb-surface" id="floor-criteria" tabIndex={-1}>
      <div className="hb-panel-head">
        <h2>Criteria</h2>
        <button
          type="button"
          className="hb-btn hb-btn-sm"
          data-testid="floor-signoff-open"
          onClick={onSignoff}
        >
          <ConsoleIcon name="sign" /> Sign off
        </button>
      </div>
      <p className="text-sm text-mute">
        Only human sign-off moves progress. Add a criterion to verify, fail or reopen it.
      </p>
      {items.length > 0 && (
        <ul className="hb-criteria-list">
          {items.map((item) => (
            <li key={item.id} data-status={item.status}>
              {item.label} · {stageTitle(item.stage)} · {item.status}
            </li>
          ))}
        </ul>
      )}
      <form
        className="hb-floor-form"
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
        <button type="submit" className="hb-btn hb-btn-primary" disabled={criterionBusy}>
          <ConsoleIcon name="add" />
          {criterionBusy ? 'Adding…' : 'Add criterion'}
        </button>
      </form>
      {criterionError ? (
        <p className="text-sm text-danger break-words" role="alert">
          {criterionError}
        </p>
      ) : null}
    </section>
  )
}

export function FloorActivity({
  progress,
  entries,
  blocked,
}: {
  progress: FactoryProgress
  entries: FactoryLedgerEntry[]
  blocked: boolean
}) {
  const spark = sparklinePoints(progress.history)
  const tail = entries.slice(-5).reverse()
  const merges = entries.filter((e) => e.kind === 'merge')
  return (
    <div className="hb-floor-activity">
      <section>
        <h3 className="hb-label">Latest activity</h3>
        {tail.length ? (
          <ul className="flex flex-col gap-1">
            {tail.map((entry) => {
              const row = ledgerRowView(entry)
              return (
                <li key={entry.id}>
                  {ledgerKindLabel(row.kind)} · {row.actor} · {ledgerTimeLabel(entry.ts)}
                </li>
              )
            })}
          </ul>
        ) : (
          <p>No activity yet.</p>
        )}
        <h3 className="hb-label">Merges</h3>
        <p>{merges.length ? `${merges.length} recorded` : 'No merges yet.'}</p>
      </section>
      <section aria-label="Health">
        <h3 className="hb-label">Health</h3>
        <p>{blocked ? '1 blocker' : '0 blockers'} · Lanes 0 · EAS builds 0 · OTA 0</p>
        {laterSlots().map((slot) => (
          <p key={slot.id}>
            {slot.label} · {slot.state}
          </p>
        ))}
        <p>Crossing a shown spend cap does not block this Floor.</p>
        <h3 className="hb-label">
          Burn-down · stored percent {formatStoredPercent(progress.percentVerified)}
        </h3>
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
