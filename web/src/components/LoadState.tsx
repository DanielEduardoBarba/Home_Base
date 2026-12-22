'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { hasStaleError, pickLoadView, startLoadPhases, type LoadInput, type LoadPhase } from '../lib/loadState'

/** 'hidden' for the first 300 ms, then 'loading', then 'slow' after 8 s. */
function useLoadPhase(active: boolean): LoadPhase {
  const [phase, setPhase] = useState<LoadPhase>('hidden')
  useEffect(() => {
    if (!active) return
    const cancel = startLoadPhases(setPhase)
    return () => {
      cancel()
      setPhase('hidden')
    }
  }, [active])
  return active ? phase : 'hidden'
}

export function LoadSpinner({ label = 'Loading…', className = '' }: { label?: string; className?: string }) {
  const phase = useLoadPhase(true)
  return (
    <div className={`hb-loadstate ${className}`.trim()} role="status" aria-live="polite">
      {phase !== 'hidden' ? (
        <>
          <span className="hb-spinner hb-loadstate-spinner" aria-hidden />
          <p className="hb-loadstate-msg">{label}</p>
          {phase === 'slow' ? <p className="hb-loadstate-hint">Still connecting…</p> : null}
        </>
      ) : null}
    </div>
  )
}

export function LoadError({
  error,
  title = 'Couldn’t load this.',
  onRetry,
  className = '',
}: {
  error: string
  title?: string
  onRetry?: () => void
  className?: string
}) {
  return (
    <div className={`hb-loadstate hb-loadstate--error ${className}`.trim()} role="alert">
      <p className="hb-loadstate-msg">{title}</p>
      <p className="hb-loadstate-hint">{error}</p>
      {onRetry ? (
        <button type="button" className="hb-btn hb-btn-sm" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  )
}

/** Small inline notice for a refresh that failed after a good load. */
export function LoadStaleError({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <p className="hb-loadstate-stale" role="alert">
      <span>Couldn’t refresh: {error}</span>
      {onRetry ? (
        <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </p>
  )
}

export type LoadStateProps = LoadInput & {
  /** Spinner line, e.g. "Loading your bots…". */
  label?: string
  errorTitle?: string
  onRetry?: () => void
  /** Shown only after a successful load that returned nothing. */
  empty: ReactNode
  /** Shown once loaded with data. */
  children?: ReactNode
  className?: string
}

/** Loading → Error (with Retry) → Empty / content, without flashing the empty screen. */
export function LoadState({ label, errorTitle, onRetry, empty, children, className, ...input }: LoadStateProps) {
  const view = pickLoadView(input)
  if (view === 'loading') return <LoadSpinner label={label} className={className} />
  if (view === 'error') {
    return <LoadError error={input.error || ''} title={errorTitle} onRetry={onRetry} className={className} />
  }
  return (
    <>
      {hasStaleError(input) ? <LoadStaleError error={input.error || ''} onRetry={onRetry} /> : null}
      {view === 'empty' ? empty : children}
    </>
  )
}
