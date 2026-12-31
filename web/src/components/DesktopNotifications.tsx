'use client'

import { useEffect, useState } from 'react'
import { api } from '../lib/api'

/** Owner toggle for GNOME/libnotify bubbles on the Home Base host. Off by default. */
export function DesktopNotificationsSettings() {
  const [enabled, setEnabled] = useState(false)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    api
      .desktopNotifications()
      .then((s) => {
        if (!alive) return
        setEnabled(s.enabled === true)
        setReady(true)
      })
      .catch((e: unknown) => {
        if (!alive) return
        setError(e instanceof Error ? e.message : String(e))
        setReady(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const onToggle = () => {
    if (!ready || busy) return
    const next = !enabled
    setBusy(true)
    setError('')
    api
      .setDesktopNotifications({ enabled: next })
      .then((s) => setEnabled(s.enabled === true))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      aria-label="Desktop notifications"
      disabled={!ready || busy}
      onClick={onToggle}
      className="w-full flex items-center justify-between gap-3 text-left rounded-xl border border-line bg-panel-2/60 px-3 py-3"
    >
      <span className="min-w-0">
        <span className="block text-sm font-semibold">Desktop notifications</span>
        <span className="block text-xs text-mute mt-0.5 leading-snug">
          GNOME banners on this computer. Off by default. Security alerts still show.
        </span>
        {error && (
          <span className="block text-xs text-danger mt-1" role="alert">
            {error}
          </span>
        )}
      </span>
      <span className={`hb-switch shrink-0 ${enabled ? 'hb-switch--on' : ''}`} aria-hidden>
        <span className="hb-switch-knob" />
      </span>
    </button>
  )
}
