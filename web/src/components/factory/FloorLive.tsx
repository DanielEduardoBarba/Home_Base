'use client'

import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import {
  fetchFactoryLedger,
  type FactoryLedgerEntry,
  type FactoryProgress,
  type FactoryTeamBot,
} from '../../lib/factoryApi'
import {
  elapsedText,
  etaText,
  nextSince,
  recentEvents,
  relativeTime,
  stageTrack,
  workingCards,
  type BotLive,
  type IdleReason,
} from '../../lib/factoryLive'
import { formatStoredPercent } from '../../lib/factoryProgress'
import { FloorBotFace } from './FloorBotFace'

const LIVE_POLL_MS = 5000

export type FloorLiveState = {
  activity: Record<string, BotLive>
  since: Record<string, number>
  entries: FactoryLedgerEntry[]
  now: number
}

/**
 * Polls bot activity and the newest ledger entries while the page is visible.
 * A new ledger entry calls `onAdvance` so stage and progress reload too.
 */
export function useFloorLive(floorId: string, onAdvance: () => void): FloorLiveState {
  const [state, setState] = useState<FloorLiveState>({ activity: {}, since: {}, entries: [], now: 0 })
  const advanceRef = useRef(onAdvance)
  advanceRef.current = onAdvance
  useEffect(() => {
    let cancelled = false
    let lastSeq: number | null = null
    const pull = () => {
      if (document.visibilityState === 'hidden') return
      void Promise.all([
        api.botsActivity().catch(() => null),
        fetchFactoryLedger(floorId, { limit: 20 }).catch(() => null),
      ]).then(([activity, ledger]) => {
        if (cancelled) return
        const now = Date.now()
        const entries = Array.isArray(ledger?.entries) ? ledger.entries : null
        const top = entries?.reduce((max, e) => Math.max(max, e.seq), -1) ?? null
        if (top !== null && lastSeq !== null && top > lastSeq) advanceRef.current()
        if (top !== null) lastSeq = top
        setState((prev) => {
          const bots = activity?.bots && typeof activity.bots === 'object' ? activity.bots : prev.activity
          return {
            activity: bots,
            since: nextSince(prev.since, bots, now),
            entries: entries ?? prev.entries,
            now,
          }
        })
      })
    }
    pull()
    const t = window.setInterval(pull, LIVE_POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible') pull()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [floorId])
  return state
}

/** Bot id → has a run going, polled while the page is visible. */
export function useBotsWorking(enabled = true): Record<string, boolean> {
  const [working, setWorking] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const pull = () => {
      if (document.visibilityState === 'hidden') return
      void api
        .botsActivity()
        .then((a) => {
          if (cancelled || !a?.bots) return
          setWorking(Object.fromEntries(Object.entries(a.bots).map(([id, act]) => [id, act.working])))
        })
        .catch(() => undefined)
    }
    pull()
    const t = window.setInterval(pull, LIVE_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(t)
    }
  }, [enabled])
  return working
}

export function WorkingNow({
  team,
  live,
  idle,
  idleBusy,
  onIdleAction,
  step,
}: {
  team: FactoryTeamBot[]
  live: FloorLiveState
  idle: IdleReason
  idleBusy?: boolean
  onIdleAction: () => void
  /** The stage job running in the Floor's project, if any. */
  step?: { label: string; since?: number; paused?: boolean }
}) {
  const now = live.now || Date.now()
  const cards = workingCards(team, live.activity, live.since, now)
  return (
    <section className="hb-floor-now hb-surface" data-testid="floor-working-now" aria-label="Working now">
      <h2 className="hb-label">Working now</h2>
      <div role="status" aria-live="polite" className="hb-floor-now-body">
        {cards.length || step ? (
          <ul className="hb-floor-now-list">
            {step && (
              <li className="hb-floor-now-card" data-testid="floor-working-step">
                <span className="hb-floor-spinner" aria-hidden />
                <span className="min-w-0">
                  <strong className="block">{step.label}</strong>
                  <span className="block text-sm">
                    {step.paused
                      ? 'Paused: this step is still finishing. Nothing new starts until you resume.'
                      : 'A bot is on this step now. When it finishes, the Floor carries on or asks you.'}
                  </span>
                  {step.since ? (
                    <span className="block text-xs text-mute">for {elapsedText(now - step.since)}</span>
                  ) : null}
                </span>
              </li>
            )}
            {cards.map((card) => (
              <li key={card.id} className="hb-floor-now-card" data-testid="floor-working-bot">
                <FloorBotFace bot={{ ...card, role: card.roleKey }} live />
                <span className="min-w-0">
                  <strong className="block truncate">{card.name}</strong>
                  <span className="block text-xs text-mute">{card.role}</span>
                  <span className="block text-sm break-words">{card.doing}</span>
                  <span className="block text-xs text-mute">for {elapsedText(now - card.since)}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="hb-floor-idle" data-testid="floor-idle">
            <span>{idle.text}</span>
            <button
              type="button"
              className={`hb-btn hb-btn-sm${idle.action === 'resume' || idle.action === 'dan_gate' ? ' hb-btn-primary' : ''}`}
              data-testid={`floor-idle-${idle.action}`}
              disabled={idleBusy}
              onClick={onIdleAction}
            >
              {idle.button}
            </button>
          </div>
        )}
      </div>
    </section>
  )
}

export function StageTrack({
  stage,
  progress,
  now,
}: {
  stage: string
  progress: FactoryProgress | undefined
  now?: number
}) {
  const steps = stageTrack(stage, progress?.stages)
  const at = Math.max(0, steps.findIndex((s) => s.state === 'current'))
  const percent = Math.min(100, Math.max(0, progress?.percentVerified ?? 0))
  return (
    <div className="hb-floor-track" data-testid="floor-stage-track">
      <ol aria-label="Stages">
        {steps.map((step, i) => (
          <li
            key={step.stage}
            data-state={step.state}
            aria-current={step.state === 'current' ? 'step' : undefined}
            title={step.label}
          >
            <span className="hb-floor-track-dot" aria-hidden>
              {step.state === 'done' ? '✓' : i + 1}
            </span>
            <span className="hb-floor-track-name">{step.label}</span>
          </li>
        ))}
      </ol>
      <p className="text-sm">
        <strong>{steps[at]?.label}</strong> · step {at + 1} of {steps.length}
      </p>
      <div className="hb-floor-track-meter">
        <span className="text-xs" data-testid="floor-live-verified">
          {formatStoredPercent(progress?.percentVerified ?? 0)} verified
        </span>
        <span
          className="hb-meter"
          role="progressbar"
          aria-label="Verified"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
        >
          <span style={{ width: `${percent}%` }} />
        </span>
        <span className="text-xs text-mute" data-testid="floor-live-eta">
          {etaText(progress, now)}
        </span>
      </div>
    </div>
  )
}

export function ActivityFeed({ team, live }: { team: FactoryTeamBot[]; live: FloorLiveState }) {
  const events = recentEvents(live.entries, team)
  const now = live.now || Date.now()
  return (
    <section className="hb-floor-feed hb-surface" data-testid="floor-feed" aria-label="Latest activity">
      <h2 className="hb-label">Latest activity</h2>
      {events.length ? (
        <ul>
          {events.map((ev) => (
            <li key={ev.id} data-testid="floor-feed-event">
              {ev.bot ? (
                <FloorBotFace bot={ev.bot} size={22} />
              ) : (
                <span className="hb-floor-avatar hb-floor-feed-who" aria-hidden>
                  {ev.who.slice(0, 1)}
                </span>
              )}
              <span className="min-w-0 text-sm break-words">
                <strong>{ev.who}</strong> {ev.label}
              </span>
              <time className="text-xs text-mute" dateTime={new Date(ev.ts).toISOString()}>
                {relativeTime(ev.ts, now)}
              </time>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-mute">No activity yet. Events show here as bots work.</p>
      )}
    </section>
  )
}
