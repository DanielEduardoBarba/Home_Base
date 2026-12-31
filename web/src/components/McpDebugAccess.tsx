'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { api, type McpDebugAccessAuditEntry, type McpDebugAccessStatus } from '../lib/api'
import { AccessibleDialog } from './AccessibleDialog'

const CHANGED = 'hb-mcp-debug-access-changed'
const POLL_MS = 30_000

/** Wraps the signed-in app and shows a banner on every screen while debug access is on. */
export function McpDebugAccessFrame({ children }: { children: ReactNode }) {
  const [on, setOn] = useState(false)
  const generation = useRef(0)

  useEffect(() => {
    let alive = true
    let locked = false
    let retry: ReturnType<typeof setTimeout> | undefined
    const load = () => {
      const mine = ++generation.current
      clearTimeout(retry)
      api
        .mcpDebugAccess()
        .then((s) => {
          locked = false
          if (alive && mine === generation.current) setOn(s?.enabled === true)
        })
        .catch((e: { status?: number }) => {
          // Keep the last known state.
          locked = e?.status === 423
        })
    }
    // Unlocking the PIN takes a tap or key press, so check again shortly after one.
    const afterInput = () => {
      if (!locked) return
      clearTimeout(retry)
      retry = setTimeout(load, 1_500)
    }
    const onChanged = (e: Event) => {
      generation.current++
      setOn((e as CustomEvent<boolean>).detail === true)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') load()
    }
    load()
    const timer = setInterval(load, POLL_MS)
    window.addEventListener(CHANGED, onChanged)
    window.addEventListener('click', afterInput, true)
    window.addEventListener('keydown', afterInput, true)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      clearInterval(timer)
      clearTimeout(retry)
      window.removeEventListener(CHANGED, onChanged)
      window.removeEventListener('click', afterInput, true)
      window.removeEventListener('keydown', afterInput, true)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  return (
    <div className={`hb-mcp-debug-frame${on ? ' is-on' : ''}`}>
      {on && (
        <div className="hb-mcp-debug-banner" role="status">
          <strong>MCP debug access ON</strong> · MCP tokens can run owner-only setup steps. Turn it off in
          Settings → MCP Server.
        </div>
      )}
      <div className="hb-mcp-debug-body">{children}</div>
    </div>
  )
}

function describe(a: McpDebugAccessAuditEntry): string {
  const when = new Date(a.at).toLocaleString()
  if (a.kind === 'toggle') return `${when} · ${a.actorId} · ${a.from ? 'on' : 'off'} → ${a.to ? 'on' : 'off'}`
  return `${when} · ${a.actorLabel} (${a.actorId}) · ${a.action} · ${a.target} · ${a.result}${a.error ? `: ${a.error}` : ''}`
}

export function McpDebugAccessSettings() {
  const [status, setStatus] = useState<McpDebugAccessStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [modalOpen, setModalOpen] = useState(false)
  const [secret, setSecret] = useState('')
  const [modalError, setModalError] = useState('')
  const secretRef = useRef<HTMLInputElement | null>(null)

  const apply = (s: McpDebugAccessStatus) => {
    setStatus(s)
    window.dispatchEvent(new CustomEvent(CHANGED, { detail: s.enabled === true }))
  }
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e))
  const load = () => api.mcpDebugAccess(true).then(apply).catch(fail)

  useEffect(() => {
    void load()
  }, [])

  const on = status?.enabled === true
  const pinRequired = status?.pinRequired === true
  const secretLabel = pinRequired ? 'Owner PIN' : 'Owner password'

  const closeModal = () => {
    setModalOpen(false)
    setSecret('')
    setModalError('')
  }

  const disable = () => {
    setBusy(true)
    setError('')
    api
      .setMcpDebugAccess({ enabled: false })
      .then(apply)
      .catch(fail)
      .finally(() => setBusy(false))
  }

  const confirmEnable = () => {
    setBusy(true)
    setModalError('')
    const body = pinRequired
      ? { enabled: true as const, ownerPin: secret }
      : { enabled: true as const, ownerPassword: secret }
    api
      .setMcpDebugAccess(body)
      .then((s) => {
        apply(s)
        closeModal()
      })
      .catch((e: unknown) => {
        setModalError(e instanceof Error ? e.message : String(e))
        setSecret('')
        secretRef.current?.focus()
      })
      .finally(() => setBusy(false))
  }

  const onToggle = () => {
    if (!status || busy) return
    if (on) {
      disable()
      return
    }
    setError('')
    setSecret('')
    setModalError('')
    setModalOpen(true)
  }

  const audit = status?.audit || []

  return (
    <section className="hb-surface p-3.5 space-y-3 mb-4" aria-label="MCP debug access">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">MCP debug access</h2>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="MCP debug access"
          disabled={busy || !status}
          onClick={onToggle}
          className="flex items-center gap-2"
        >
          <span className={`text-xs font-mono ${on ? 'text-danger' : 'text-mute'}`}>
            {status ? (on ? 'ON' : 'Off') : '…'}
          </span>
          <span className={`hb-switch shrink-0 ${on ? 'hb-switch--on' : ''}`} aria-hidden>
            <span className="hb-switch-knob" />
          </span>
        </button>
      </div>
      <p className="text-xs text-mute leading-relaxed">
        While on, any MCP token can register Factory Floor QA testers and Auditors, approve Floor specs, save
        Expo and App Store Connect credentials, and allow MCP submit to Apple per project. Every action is
        audited. A producer still cannot verify its own work. Turn it off when you are done.
      </p>
      {error && (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      )}
      {audit.length > 0 && (
        <details className="text-xs text-mute">
          <summary className="cursor-pointer" onClick={() => void load()}>
            Recent audit entries
          </summary>
          <ul className="font-mono space-y-1 mt-2 break-words">
            {audit.slice(0, 20).map((a, i) => (
              <li key={`${a.at}-${i}`}>{describe(a)}</li>
            ))}
          </ul>
        </details>
      )}
      <AccessibleDialog
        open={modalOpen}
        onClose={closeModal}
        title="Turn on MCP debug access"
        initialFocus="first"
      >
        <p className="text-xs text-mute leading-relaxed">
          {pinRequired
            ? 'Enter the Owner PIN to turn MCP debug access on.'
            : 'Enter the owner password to turn MCP debug access on.'}
        </p>
        <label className="block space-y-1.5">
          <span className="text-xs text-mute">{secretLabel}</span>
          <input
            ref={secretRef}
            type="password"
            inputMode={pinRequired ? 'numeric' : undefined}
            autoComplete={pinRequired ? 'off' : 'current-password'}
            aria-label={secretLabel}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
          />
        </label>
        {modalError && (
          <p className="text-xs text-danger" role="alert">
            {modalError}
          </p>
        )}
        <div className="flex flex-wrap gap-2 justify-end">
          <button type="button" className="hb-btn hb-btn-ghost text-sm !min-h-11" onClick={closeModal} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary text-sm !min-h-11"
            onClick={confirmEnable}
            disabled={busy || !secret}
          >
            Turn on
          </button>
        </div>
      </AccessibleDialog>
    </section>
  )
}
