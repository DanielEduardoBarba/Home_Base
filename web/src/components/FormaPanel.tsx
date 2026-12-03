'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  fetchFormaStatus,
  installForma,
  panelMode,
  resetFormaCache,
  setFormaEnabled,
  shortSha,
  type FormaStatus,
} from '../lib/formaApi'

/**
 * Settings → Forma 3D viewer. Off by default. Install is third-party code (git fetch of one pinned
 * commit, then cargo build) and only ever starts from the Install button below.
 */
export function FormaPanel() {
  const [s, setS] = useState<FormaStatus | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState(false)

  const load = useCallback(async () => {
    try {
      setS(await fetchFormaStatus())
      setErr('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const mode = panelMode(s)
  // Poll only while an install is running.
  useEffect(() => {
    if (mode !== 'installing') return
    const t = setInterval(() => void load(), 3000)
    return () => clearInterval(t)
  }, [mode, load])

  async function toggle(next: boolean) {
    setBusy(true)
    try {
      setS(await setFormaEnabled(next))
      resetFormaCache()
      setArmed(false)
      setErr('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function install() {
    if (!s) return
    setBusy(true)
    try {
      // Pressing Install on a disabled panel turns Forma on first; this click is still the only trigger.
      if (!s.enabled) await setFormaEnabled(true)
      // The pinned SHA shown on screen is echoed back; the server refuses any other value.
      setS(await installForma(s.pinned.commit))
      resetFormaCache()
      setArmed(false)
      setErr('')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const enabled = !!s?.enabled
  return (
    <section className="hb-surface p-3.5 sm:p-4 space-y-3" aria-label="Forma 3D viewer">
      <div>
        <h2 className="hb-label mb-0">Forma 3D viewer</h2>
        <p className="text-[11px] text-mute mt-1 leading-relaxed">
          Optional third-party viewer for .glb / .obj / .stl models from your projects. Off until you turn it on;
          nothing is downloaded until you press Install.
        </p>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        disabled={busy || !s}
        onClick={() => void toggle(!enabled)}
        className="hb-clear-option"
      >
        <span className="min-w-0 flex-1 text-left">
          <span className="block text-sm font-semibold">Enable Forma</span>
          <span className="block text-xs text-mute mt-0.5 leading-snug">
            {enabled
              ? mode === 'ready'
                ? 'On — chat “View in Forma” buttons are available.'
                : 'On — the Install button and chat “View in Forma” buttons are available.'
              : 'Off (default).'}
          </span>
        </span>
        <span className={`hb-switch shrink-0 ${enabled ? 'hb-switch--on' : ''}`} aria-hidden>
          <span className="hb-switch-knob" />
        </span>
      </button>

      {s && (
        <details className="text-xs leading-snug">
          <summary className="text-mute cursor-pointer">Details</summary>
          <div className="mt-1.5 space-y-1">
            <div>
              <span className="text-mute">Source: </span>
              <span className="font-mono break-all">{s.pinned.repo}</span>
            </div>
            <div>
              <span className="text-mute">Pinned commit: </span>
              <span className="font-mono break-all" title={s.pinned.commit}>
                {s.pinned.commit}
              </span>
            </div>
            <div className="text-mute">
              Tools on this machine: git {s.tools.git ? '✓' : '✗'} · cargo {s.tools.cargo ? '✓' : '✗'} · npm{' '}
              {s.tools.npm ? '✓' : '✗'}
            </div>
            {!enabled && s.note ? <p className="text-mute">{s.note}</p> : null}
          </div>
        </details>
      )}

      {s && !enabled && !armed && (
        <button type="button" className="hb-btn hb-btn-primary text-sm !min-h-10 w-full" disabled={busy} onClick={() => setArmed(true)}>
          Install Forma…
        </button>
      )}
      {s && !enabled && armed && (
        <div className="rounded-lg border border-line p-3 space-y-2">
          <p className="text-xs leading-snug">
            This turns Forma on, downloads commit <span className="font-mono">{shortSha(s.pinned.commit)}</span> of the
            repo above and compiles it on this machine (<span className="font-mono">cargo build --release</span>, falling
            back to <span className="font-mono">forma-3d@{s.pinned.npmVersion}</span> from npm). Only continue if that is
            the repo you expect.
          </p>
          <div className="flex gap-2">
            <button type="button" className="hb-btn hb-btn-ghost flex-1 !min-h-10 text-sm" onClick={() => setArmed(false)}>
              Cancel
            </button>
            <button type="button" className="hb-btn hb-btn-primary flex-1 !min-h-10 text-sm" disabled={busy} onClick={() => void install()}>
              Install now
            </button>
          </div>
        </div>
      )}

      {enabled && s && (
        <div className="space-y-2">
          <p className="text-sm" aria-live="polite">
            Status:{' '}
            <strong>
              {mode === 'ready'
                ? `Installed (${s.install.method}${s.install.version ? ` · ${s.install.version}` : ''})`
                : mode === 'installing'
                  ? 'Installing…'
                  : mode === 'failed'
                    ? 'Install failed'
                    : 'Not installed'}
            </strong>
          </p>
          {mode === 'failed' && s.install.error && <p className="text-danger text-sm">{s.install.error}</p>}

          {(mode === 'needs-install' || mode === 'failed') && !armed && (
            <button type="button" className="hb-btn hb-btn-primary text-sm !min-h-10 w-full" disabled={busy} onClick={() => setArmed(true)}>
              {mode === 'failed' ? 'Retry install…' : 'Install…'}
            </button>
          )}
          {armed && (mode === 'needs-install' || mode === 'failed') && (
            <div className="rounded-lg border border-line p-3 space-y-2">
              <p className="text-xs leading-snug">
                This downloads commit <span className="font-mono">{shortSha(s.pinned.commit)}</span> of the repo above
                and compiles it on this machine (<span className="font-mono">cargo build --release</span>, falling back
                to <span className="font-mono">forma-3d@{s.pinned.npmVersion}</span> from npm). Only continue if that is
                the repo you expect.
              </p>
              <div className="flex gap-2">
                <button type="button" className="hb-btn hb-btn-ghost flex-1 !min-h-10 text-sm" onClick={() => setArmed(false)}>
                  Cancel
                </button>
                <button type="button" className="hb-btn hb-btn-primary flex-1 !min-h-10 text-sm" disabled={busy} onClick={() => void install()}>
                  Install now
                </button>
              </div>
            </div>
          )}
          {mode === 'ready' && (
            <p className="text-xs text-mute leading-snug">
              In a chat, a model path in code format (for example <span className="font-mono">`models/part.glb`</span>)
              gets a “View in Forma” button.
            </p>
          )}
        </div>
      )}

      {enabled && s && s.log && (
        <details open={mode === 'installing' || mode === 'failed'}>
          <summary className="text-xs text-mute cursor-pointer">Install log</summary>
          <pre className="mt-1 max-h-56 overflow-auto rounded-lg bg-black/30 p-2 text-[11px] leading-snug whitespace-pre-wrap break-words">
            {s.log}
          </pre>
        </details>
      )}

      {err && (
        <p className="text-danger text-sm" role="alert">
          {err}
        </p>
      )}
    </section>
  )
}
