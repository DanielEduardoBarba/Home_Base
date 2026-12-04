'use client'

import { useEffect, useRef, useState } from 'react'

type DeployPhase =
  | 'idle'
  | 'scheduled'
  | 'building'
  | 'installing'
  | 'restarting'
  | 'done'
  | 'failed'

type DeployProgress = {
  active: boolean
  percent: number
  step: string
  phase: DeployPhase
  updatedAt: number
  version?: string
}

const STORAGE_KEY = 'hb-deploy-progress'
const POLL_MS = 1200
const STALE_MS = 20 * 60_000

function readStored(): DeployProgress | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    return JSON.parse(raw) as DeployProgress
  } catch {
    return null
  }
}

function writeStored(p: DeployProgress | null) {
  try {
    if (!p || (!p.active && p.phase !== 'restarting' && p.phase !== 'done' && p.phase !== 'failed')) {
      sessionStorage.removeItem(STORAGE_KEY)
      return
    }
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(p))
  } catch {
    /* ignore */
  }
}

function visible(p: DeployProgress | null, now: number, unreachable: boolean): boolean {
  if (!p) return false
  if (p.active) return true
  if (p.phase === 'restarting') return true
  if (unreachable && p.updatedAt > 0 && now - p.updatedAt < STALE_MS) return true
  if (
    (p.phase === 'done' || p.phase === 'failed') &&
    p.updatedAt > 0 &&
    now - p.updatedAt < 45_000
  ) {
    return true
  }
  return false
}

/**
 * Thin top-of-app deploy bar (0–100%). When the API is down mid-redeploy and
 * only the cached SPA is up, shows “Server restarting — please wait”.
 */
export function DeployProgressBanner() {
  const [progress, setProgress] = useState<DeployProgress | null>(() => readStored())
  const [unreachable, setUnreachable] = useState(false)
  const failStreak = useRef(0)

  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      try {
        const res = await fetch('/api/deploy/progress', {
          credentials: 'same-origin',
          cache: 'no-store',
        })
        if (!live) return
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const data = (await res.json()) as DeployProgress & { ok?: boolean }
        failStreak.current = 0
        setUnreachable(false)
        const next: DeployProgress = {
          active: !!data.active,
          percent: Math.max(0, Math.min(100, Number(data.percent) || 0)),
          step: String(data.step || ''),
          phase: (data.phase || 'idle') as DeployPhase,
          updatedAt: Number(data.updatedAt) || Date.now(),
          version: data.version,
        }
        setProgress(next)
        writeStored(next.active || next.phase === 'restarting' || next.phase === 'done' || next.phase === 'failed' ? next : null)
      } catch {
        if (!live) return
        failStreak.current += 1
        if (failStreak.current >= 2) {
          setUnreachable(true)
          setProgress((cur) => {
            const base = cur || readStored()
            if (!base) return cur
            if (!base.active && base.phase !== 'restarting' && base.phase !== 'building' && base.phase !== 'installing' && base.phase !== 'scheduled') {
              return cur
            }
            const next: DeployProgress = {
              ...base,
              active: true,
              phase: 'restarting',
              percent: Math.max(base.percent, 88),
              step: base.step || 'Server restarting — please wait',
              updatedAt: base.updatedAt || Date.now(),
            }
            writeStored(next)
            return next
          })
        }
      } finally {
        if (live) timer = setTimeout(() => void tick(), POLL_MS)
      }
    }

    void tick()
    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [])

  const now = Date.now()
  if (!visible(progress, now, unreachable)) return null

  const p = progress!
  const restarting = unreachable || p.phase === 'restarting'
  const failed = p.phase === 'failed'
  const done = p.phase === 'done' && !p.active
  const label = restarting
    ? 'Server restarting — please wait'
    : failed
      ? p.step || 'Deploy failed'
      : done
        ? p.step || 'Deploy complete'
        : p.step || 'Deploying…'
  const pct = restarting ? Math.max(p.percent, 88) : p.percent

  return (
    <div
      className={`hb-deploy-banner${restarting ? ' is-restarting' : ''}${failed ? ' is-failed' : ''}${done ? ' is-done' : ''}`}
      role="status"
      aria-live="polite"
      aria-label={label}
    >
      <div className="hb-deploy-banner-row">
        <span className="hb-deploy-banner-label">{label}</span>
        <span className="hb-deploy-banner-pct" aria-hidden>
          {Math.min(100, Math.max(0, pct))}%
        </span>
      </div>
      <div
        className="hb-deploy-banner-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.max(0, pct))}
      >
        <div
          className="hb-deploy-banner-fill"
          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
        />
      </div>
    </div>
  )
}
