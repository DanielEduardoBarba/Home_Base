import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import type { TraceLine } from '../lib/types'
import { useVisibleInterval } from '../lib/visibility'
import { ConsoleIcon } from './ConsoleIcon'
import { LoadState } from './LoadState'

const MAX = 300

const KNOWN_LOG_SOURCES = ['boot', 'client', 'presence', 'pty'] as const

type LogFilter = 'all' | 'journald' | string

function levelClass(level: string): string {
  if (level === 'error') return 'text-danger'
  if (level === 'warn' || level === 'warning') return 'text-warn'
  if (level === 'debug') return 'text-mute'
  return 'text-text'
}

function sourceClass(source: string): string {
  if (source === 'client') return 'text-sky'
  if (source === 'pty') return 'text-accent'
  if (source === 'presence') return 'text-text'
  if (source === 'boot') return 'text-ok'
  if (source === 'journald') return 'text-amber'
  return 'text-mute'
}

function sourceLabel(source: string): string {
  if (source === 'client') return 'Client'
  if (source === 'pty') return 'PTY'
  if (source === 'presence') return 'Presence'
  if (source === 'boot') return 'Boot'
  if (source === 'journald') return 'Journald'
  return source
}

function formatTs(ts: number): string {
  if (!ts) return ''
  try {
    return new Date(ts * 1000).toLocaleTimeString()
  } catch {
    return ''
  }
}

function lineText(l: TraceLine): string {
  return `${formatTs(l.ts)}\t${l.source || 'unknown'}\t${l.level}\t${l.message}`
}

/**
 * Shared ring (client / pty / presence / boot, plus any other sources) + Journald.
 * Cap = 300 on both ends — no unbounded arrays in the UI.
 */
export function LogsTab() {
  const [lines, setLines] = useState<TraceLine[]>([])
  const [journalLines, setJournalLines] = useState<TraceLine[]>([])
  const [filter, setFilter] = useState<LogFilter>('all')
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState({ trace: false, journald: false })
  const [paused, setPaused] = useState(false)
  const [copied, setCopied] = useState('')
  const stickBottom = useRef(true)
  const listRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    if (paused) return
    try {
      if (filter === 'journald') {
        const data = await api.traceJournal(MAX)
        setJournalLines(data.items.slice(-MAX))
        setLoaded((l) => ({ ...l, journald: true }))
        setError(data.error || '')
      } else {
        const data = await api.trace(MAX)
        setLines(data.items.slice(-MAX))
        setLoaded((l) => ({ ...l, trace: true }))
        setError('')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [paused, filter])

  useSceneRefresh(load)

  useVisibleInterval(() => void load(), filter === 'journald' ? 6_000 : 4_000)

  const sourceFilters = useMemo(() => {
    const set = new Set<string>(KNOWN_LOG_SOURCES)
    for (const l of lines) {
      if (l.source) set.add(l.source)
    }
    return [...set].sort()
  }, [lines])

  const sourceLoaded = filter === 'journald' ? loaded.journald : loaded.trace

  const visible =
    filter === 'journald'
      ? journalLines
      : lines.filter((l) => {
          if (filter === 'all') return true
          return (l.source || 'unknown') === filter
        })

  useEffect(() => {
    if (!stickBottom.current || !listRef.current) return
    listRef.current.scrollTop = listRef.current.scrollHeight
  }, [visible])

  async function copyVisible() {
    const text = visible.map(lineText).join('\n')
    if (!text) {
      setCopied('nothing to copy')
      setTimeout(() => setCopied(''), 1500)
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setCopied(`copied ${visible.length}`)
    } catch {
      setCopied('clipboard blocked')
    }
    setTimeout(() => setCopied(''), 2000)
  }

  async function copyOne(l: TraceLine) {
    try {
      await navigator.clipboard.writeText(lineText(l))
      setCopied('line copied')
    } catch {
      setCopied('clipboard blocked')
    }
    setTimeout(() => setCopied(''), 1500)
  }

  return (
    <div className="hb-work-logs h-full flex flex-col min-h-0 hb-with-nav" role="region" aria-label="Logs">
      <div className="hb-chrome shrink-0">
        <div className="hb-chrome-inner hb-logs-toolbar">
          <div className="hb-logs-controls">
            <div className="hb-logs-heading">
              <h2>{filter === 'journald' ? 'Journald' : 'Shared ring'}</h2>
              <span className={`hb-status-dot hb-status-dot--${error ? 'err' : paused ? 'warn' : 'ok'}`} aria-hidden />
              <span className="hb-work-telemetry">
                {error ? 'Error' : paused ? 'Paused' : 'Live'} · {visible.length} / {MAX}
              </span>
            </div>
            <select
              aria-label="Log source"
              value={filter}
              onChange={(e) => {
                stickBottom.current = true
                setFilter(e.target.value as LogFilter)
              }}
              className="hb-select"
            >
              <option value="all">All</option>
              {sourceFilters.map((src) => (
                <option key={src} value={src}>
                  {sourceLabel(src)}
                </option>
              ))}
              <option value="journald">Journald</option>
            </select>
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className={`hb-btn ${paused ? 'hb-btn-primary' : 'hb-btn-ghost'}`}
            >
              {paused ? 'Resume' : 'Pause'}
            </button>
            <button
              type="button"
              onClick={() => void copyVisible()}
              className="hb-btn hb-btn-ghost"
              title="Copy visible lines"
            >
              Copy
            </button>
          </div>
          <div className="hb-logs-note">
            <p>
              {filter === 'journald'
                ? 'journalctl -u homebased'
                : 'Client, PTY, presence, boot · prior crash/stop lines replay on startup'}
            </p>
            <span role="status" className={copied ? 'text-accent' : ''}>{copied || 'Tap a line to copy'}</span>
          </div>
          {error && sourceLoaded && <p className="hb-state-error" role="alert">{error}</p>}
        </div>
      </div>

      <div
        ref={listRef}
        className="hb-logs-scroll flex-1 min-h-0 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget
          stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
      >
        <ul className="hb-logs-feed">
          {visible.length === 0 && (
            <li>
              <LoadState
                loaded={sourceLoaded}
                error={sourceLoaded ? '' : error}
                isEmpty
                label="Loading logs…"
                errorTitle="Couldn’t load logs."
                onRetry={() => void load()}
                empty={
                  <div className="hb-empty">
                    <ConsoleIcon name="ledger" />
                    No log lines yet.
                  </div>
                }
              />
            </li>
          )}
          {visible.map((l, idx) => (
            <li key={`${l.source}-${l.id}-${idx}`}>
              <button
                type="button"
                onClick={() => void copyOne(l)}
                className="hb-log-copy-line"
                data-level={l.level}
                title="Copy line"
              >
                <span className="text-mute">{formatTs(l.ts) || '—'}</span>
                <span className={`uppercase ${sourceClass(l.source || 'server')}`}>
                  {l.source || 'unknown'}
                </span>
                <span className={`uppercase ${levelClass(l.level)}`}>{l.level}</span>
                <span className={`hb-log-message ${levelClass(l.level)}`}>{l.message}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
