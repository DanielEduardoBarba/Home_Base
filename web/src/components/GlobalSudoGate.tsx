'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { useVisibleInterval } from '../lib/visibility'
import { ConsoleIcon } from './ConsoleIcon'

/**
 * App-wide sudo card: shows whenever askpass is waiting, on any scene
 * (Home / Bots / Agent / Shell). Deploy from Chat must never depend on
 * being parked on Agent Chat or Shell.
 */
export function GlobalSudoGate() {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)
  const [hasVault, setHasVault] = useState(false)
  const [sudoId, setSudoId] = useState('')
  const [command, setCommand] = useState('')
  const [prompt, setPrompt] = useState('')
  const [error, setError] = useState('')

  const pull = useCallback(async () => {
    try {
      // Only suppress when an *active* in-thread sudo surface is open (value=1).
      // Presence of the attribute without "1" (or a stale node) must not hide this gate —
      // Bots scene especially relies on this when local prompt state lags the askpass file.
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[data-hb-sudo-local="1"]')
      ) {
        setOpen(false)
        return
      }
      const s = await api.sudoStatus()
      setHasVault(Boolean(s.cached || s.persistent || s.sessionCached))
      if (s.askpassWaiting && s.pending) {
        setOpen(true)
        setSudoId(String(s.pending.id || ''))
        setCommand(String(s.pending.command || '').trim())
        setPrompt(String(s.pending.prompt || '[sudo] password required'))
      } else if (!s.askpassWaiting) {
        setOpen(false)
        setSudoId('')
        setError('')
      }
    } catch {
      /* logged out / offline */
    }
  }, [])

  useEffect(() => {
    void pull()
  }, [pull])

  // Fast poll while waiting — deploy askpass times out ~2 min; 5s was too easy to miss.
  useVisibleInterval(() => {
    void pull()
  }, open ? 1_000 : 2_000)

  const onAllow = async () => {
    setBusy(true)
    setError('')
    try {
      const r = await api.allowSudo(sudoId || undefined)
      if (r.ok === false) {
        setError(r.error || 'No saved password')
      } else {
        setOpen(false)
        setPassword('')
      }
      await pull()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const onDeny = async () => {
    setBusy(true)
    setError('')
    try {
      await api.denySudo(sudoId || undefined)
      setOpen(false)
      setPassword('')
      await pull()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const onSubmit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!password.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await api.setSudo(password, { persistent: remember })
      setPassword('')
      setOpen(false)
      await pull()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!open) return null

  const emphasizeSaved = hasVault && !password.trim()

  return (
    <div className="hb-global-sudo-backdrop hb-gate" role="presentation">
      <form
        className="hb-global-sudo hb-surface hb-gate-card"
        role="dialog"
        aria-modal="true"
        aria-label="Sudo password required"
        onSubmit={(e) => void onSubmit(e)}
      >
        <header className="hb-global-sudo-head hb-gate-intro">
          <h2><ConsoleIcon name="contingency" /> Sudo needed</h2>
          <p>Encrypted vault · never used without your OK</p>
        </header>
        {(command || prompt) && (
          <pre className="hb-global-sudo-cmd">{command || prompt}</pre>
        )}
        {hasVault ? (
          <button
            type="button"
            className={emphasizeSaved ? 'hb-btn hb-btn-primary' : 'hb-btn hb-btn-ghost'}
            disabled={busy}
            onClick={() => void onAllow()}
          >
            {busy ? 'Allowing…' : 'Allow saved password'}
          </button>
        ) : null}
        <input
          type="password"
          className="hb-global-sudo-input hb-input"
          value={password}
          autoComplete="current-password"
          placeholder={hasVault ? 'Or enter a different password' : 'Laptop sudo password'}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus={!hasVault}
        />
        <label className="hb-gate-check">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          Save encrypted (still requires Allow each time)
        </label>
        {error ? (
          <p className="hb-global-sudo-error hb-state-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="hb-global-sudo-actions hb-gate-actions">
          <button
            type="submit"
            className={emphasizeSaved ? 'hb-btn hb-btn-ghost' : 'hb-btn hb-btn-primary'}
            disabled={busy || !password.trim()}
          >
            {busy ? 'Sending…' : remember ? 'Save & use' : 'Use once'}
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            disabled={busy}
            onClick={() => void onDeny()}
          >
            Deny
          </button>
        </div>
      </form>
    </div>
  )
}
