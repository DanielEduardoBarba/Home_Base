'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { clearSession, hasSession } from '../lib/auth'
import { formatWait, parseAuthError } from '../lib/authErrors'
import {
  DEFAULT_PIN_AWAY_GRACE_MS,
  PIN_PRESENT_HEARTBEAT_MS,
  normalizeAwayGraceMs,
  pinPresentFailureLocks,
  pinReturnDecision,
} from '../lib/pinAwayGrace'
import {
  clearPinLockHideGrace,
  isPinLockSuppressed,
  takePinLockHideSuppress,
} from '../lib/pinLockSuppress'
import {
  clearLegacyLocalPin,
  readLegacyLocalPin,
  readPinIdleMs,
  writePinIdleMs,
} from '../lib/uiPrefs'
import { ConsoleMark } from './ConsoleIcon'

const PIN_ENABLED_CACHE = 'hb-pin-server-enabled'
const PIN_LOCKED_CACHE = 'hb-pin-server-locked'

function readCachedGate(): { enabled: boolean; locked: boolean } {
  try {
    const enabled = localStorage.getItem(PIN_ENABLED_CACHE) === '1'
    const locked = enabled && localStorage.getItem(PIN_LOCKED_CACHE) === '1'
    return { enabled, locked }
  } catch {
    return { enabled: false, locked: false }
  }
}

function writeCachedGate(enabled: boolean, locked: boolean): void {
  try {
    localStorage.setItem(PIN_ENABLED_CACHE, enabled ? '1' : '0')
    localStorage.setItem(PIN_LOCKED_CACHE, enabled && locked ? '1' : '0')
  } catch {
    /* ignore */
  }
}

/**
 * App PIN gate — idle / tab-return lock. Hash + locked flag live on the server
 * so a refresh cannot clear the lock. homebased keeps running; only this client
 * is covered and HTTP/WS commands are refused until the PIN unlocks.
 */
export function PinLock({ children }: { children: ReactNode }) {
  const cached = readCachedGate()
  const [enabled, setEnabled] = useState(cached.enabled)
  const [locked, setLocked] = useState(cached.locked)
  const [digits, setDigits] = useState('')
  const [shake, setShake] = useState(false)
  const [errorHeadline, setErrorHeadline] = useState('')
  const [errorStatus, setErrorStatus] = useState('')
  const [retryAfter, setRetryAfter] = useState(0)
  const lastActive = useRef(Date.now())
  const idleMs = useRef(readPinIdleMs())
  const awayGraceMs = useRef(DEFAULT_PIN_AWAY_GRACE_MS)
  const enabledRef = useRef(cached.enabled)
  const lockedRef = useRef(cached.locked)

  enabledRef.current = enabled
  lockedRef.current = locked

  const applyStatus = useCallback((s: { enabled: boolean; locked: boolean; idleMs: number; awayGraceMs?: number }) => {
    const nextLocked = s.enabled && s.locked
    setEnabled(s.enabled)
    setLocked(nextLocked)
    writeCachedGate(s.enabled, nextLocked)
    idleMs.current = s.idleMs
    awayGraceMs.current = normalizeAwayGraceMs(s.awayGraceMs)
    writePinIdleMs(s.idleMs)
    if (!nextLocked) lastActive.current = Date.now()
  }, [])

  useEffect(() => {
    if (retryAfter <= 0) return
    const tmr = window.setInterval(() => setRetryAfter((s) => Math.max(0, s - 1)), 1000)
    return () => window.clearInterval(tmr)
  }, [retryAfter])

  const goToPassword = useCallback((reason: 'expired' | 'signed_out' | 'unauthorized' | 'stale_session' = 'signed_out') => {
    clearSession(reason)
  }, [])

  const refreshPrefs = useCallback(async () => {
    if (!hasSession()) {
      setEnabled(false)
      setLocked(false)
      writeCachedGate(false, false)
      return
    }
    try {
      let s = await api.appPinStatus()
      if (!s.enabled) {
        const legacy = readLegacyLocalPin()
        if (legacy) {
          try {
            const imported = await api.appPinImport(legacy.salt, legacy.hash, legacy.idleMs)
            if (imported.imported || imported.enabled) {
              clearLegacyLocalPin()
              s = await api.appPinStatus()
            }
          } catch {
            /* keep trying next refresh */
          }
        }
      } else {
        clearLegacyLocalPin()
      }
      applyStatus(s)
      if (s.lockout?.locked) {
        setRetryAfter(s.lockout.retryAfter || 0)
        setErrorHeadline(
          `Too many attempts. Try again in ${formatWait(s.lockout.retryAfter || 0)}, or sign in with your password.`,
        )
        setErrorStatus('HTTP 429 · Too many failed attempts')
      }
    } catch (err) {
      const parsed = parseAuthError(err, { surface: 'pin' })
      if (parsed.kind === 'session') {
        goToPassword(parsed.sessionReason || 'expired')
        return
      }
      /* offline / other — keep cached gate so refresh stays locked */
    }
  }, [applyStatus, goToPassword])

  useEffect(() => {
    void refreshPrefs()
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key.startsWith('hb-pin')) void refreshPrefs()
    }
    const onChanged = () => void refreshPrefs()
    const onForceLock = (e: Event) => {
      if (!enabledRef.current) return
      const alreadyLocked = lockedRef.current
      setLocked(true)
      writeCachedGate(true, true)
      // Already locked: keep partial PIN entry (423 polls must not wipe digits).
      if (!alreadyLocked) {
        setDigits('')
        // Fresh lock (idle / tab return / 423) — clean prompt, not error chrome.
        setErrorHeadline('')
        setErrorStatus('')
        setShake(false)
      }
      const detail = (e as CustomEvent).detail
      const parsed = parseAuthError(
        detail || { status: 423, detail: { code: 'pin_locked', message: 'App PIN required' } },
        { surface: 'pin' },
      )
      // pin_required / 423 is the normal gate — overlay only, no red/gray error chrome.
      // Wrong PIN / lockout messaging comes from tryUnlock + refreshPrefs.
      if (parsed.kind === 'locked_out') {
        setErrorHeadline(parsed.headline)
        setErrorStatus(parsed.statusLine)
        if (parsed.retryAfter > 0) setRetryAfter(parsed.retryAfter)
      }
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('hb-pin-changed', onChanged)
    window.addEventListener('hb-pin-lock', onForceLock)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('hb-pin-changed', onChanged)
      window.removeEventListener('hb-pin-lock', onForceLock)
    }
  }, [refreshPrefs])

  const markActive = useCallback(() => {
    lastActive.current = Date.now()
  }, [])

  const lock = useCallback(() => {
    if (!enabledRef.current) return
    const alreadyLocked = lockedRef.current
    setLocked(true)
    writeCachedGate(true, true)
    // Only clear on unlocked → locked. Re-lock (idle tick, tab return, 423)
    // must not wipe digits the user is mid-entering.
    if (!alreadyLocked) {
      setDigits('')
      setErrorHeadline('')
      setErrorStatus('')
      setShake(false)
    }
    if (alreadyLocked) return
    void api.appPinLock().catch(() => {
      /* UI still locked; next API call returns 423 */
    })
  }, [])

  useEffect(() => {
    if (!enabled) {
      if (!locked) return
      setLocked(false)
      return
    }
    const onPointer = () => {
      if (!lockedRef.current) markActive()
    }
    const onKey = () => {
      if (!lockedRef.current) markActive()
    }
    let delayedHideLock: number | null = null
    const clearDelayedHideLock = () => {
      if (delayedHideLock != null) {
        window.clearTimeout(delayedHideLock)
        delayedHideLock = null
      }
    }
    const scheduleDelayedHideLock = (ms: number) => {
      clearDelayedHideLock()
      delayedHideLock = window.setTimeout(() => {
        delayedHideLock = null
        if (document.visibilityState !== 'hidden') return
        clearPinLockHideGrace()
        if (!lockedRef.current) lastActive.current = 0
        if (enabledRef.current && !lockedRef.current) {
          void api.appPinLock().catch(() => undefined)
          lock()
        }
      }, ms)
    }
    // Away grace: the server stamps the hide and enforces the deadline itself
    // (a hidden tab's timers are throttled or frozen). This client only reports
    // away/present and never unlocks without the PIN.
    let hiddenAt: number | null = null
    let lastPresentAt = 0
    const sendPresent = () => {
      lastPresentAt = Date.now()
      return api.appPinPresent()
    }
    const onHideEvent = (opts: { pinLockNow: boolean }) => {
      // Port tile window.open: one-shot skip of the immediate hide; if the page
      // stays hidden past scheduleMs, lock as normal.
      const result = takePinLockHideSuppress()
      if (result.skip) {
        if (result.scheduleMs != null) scheduleDelayedHideLock(result.scheduleMs)
        return
      }
      clearDelayedHideLock()
      if (!enabledRef.current || lockedRef.current) return
      if (opts.pinLockNow) {
        lastActive.current = 0
        void api.appPinLock().catch(() => undefined)
        return
      }
      if (hiddenAt == null) hiddenAt = Date.now()
      void api.appPinAway().catch(() => undefined)
    }
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        // Tab switch / minimize: start the server-side away grace.
        onHideEvent({ pinLockNow: false })
      } else if (document.visibilityState === 'visible') {
        clearDelayedHideLock()
        clearPinLockHideGrace()
        const awayStart = hiddenAt
        hiddenAt = null
        if (lockedRef.current) return
        if (isPinLockSuppressed()) {
          markActive()
          return
        }
        const decision = pinReturnDecision({
          now: Date.now(),
          hiddenAt: awayStart,
          lastActive: lastActive.current,
          idleMs: idleMs.current,
          awayGraceMs: awayGraceMs.current,
        })
        if (decision === 'lock') {
          lock()
          return
        }
        void sendPresent()
          .then((r) => {
            if (r.locked) lock()
            else markActive()
          })
          .catch((err: { status?: number }) => {
            // 423 already raised hb-pin-lock.
            if (err?.status === 423) return
            if (
              pinPresentFailureLocks({
                now: Date.now(),
                hiddenAt: awayStart,
                awayGraceMs: awayGraceMs.current,
              })
            ) {
              lock()
            }
          })
      }
    }
    const onPageHide = () => {
      onHideEvent({ pinLockNow: true })
    }
    // Page Lifecycle freeze: the tab may be discarded next, so lock now.
    const onFreeze = () => {
      if (!enabledRef.current || lockedRef.current) return
      lastActive.current = 0
      void api.appPinLock().catch(() => undefined)
    }
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('keydown', onKey, true)
    document.addEventListener('visibilitychange', onVis)
    document.addEventListener('freeze', onFreeze)
    window.addEventListener('pagehide', onPageHide)
    const tick = window.setInterval(() => {
      if (lockedRef.current) return
      if (Date.now() - lastActive.current >= idleMs.current) {
        lock()
        return
      }
      // Another Home Base tab's away report must not lock a tab still in use.
      if (
        document.visibilityState === 'visible' &&
        awayGraceMs.current > 0 &&
        Date.now() - lastPresentAt >= PIN_PRESENT_HEARTBEAT_MS
      ) {
        void sendPresent()
          .then((r) => {
            if (r.locked) lock()
          })
          .catch(() => undefined)
      }
    }, 5_000)
    return () => {
      window.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('keydown', onKey, true)
      document.removeEventListener('visibilitychange', onVis)
      document.removeEventListener('freeze', onFreeze)
      window.removeEventListener('pagehide', onPageHide)
      window.clearInterval(tick)
      clearDelayedHideLock()
    }
  }, [enabled, lock, markActive])

  const tryUnlock = useCallback(
    async (pin: string) => {
      if (retryAfter > 0) {
        setDigits('')
        return
      }
      try {
        await api.appPinUnlock(pin)
        setLocked(false)
        writeCachedGate(true, false)
        setDigits('')
        setErrorHeadline('')
        setErrorStatus('')
        setRetryAfter(0)
        markActive()
      } catch (err) {
        const parsed = parseAuthError(err, { surface: 'pin' })
        setErrorHeadline(parsed.headline)
        setErrorStatus(parsed.statusLine)
        if (parsed.retryAfter > 0) setRetryAfter(parsed.retryAfter)
        setDigits('')
        if (parsed.kind === 'session') {
          goToPassword(parsed.sessionReason || 'expired')
          return
        }
        if (parsed.kind === 'wrong_credentials') {
          setShake(true)
          window.setTimeout(() => setShake(false), 420)
        }
      }
    },
    [markActive, retryAfter, goToPassword],
  )

  useEffect(() => {
    if (retryAfter > 0) return
    if (digits.length === 4) void tryUnlock(digits)
  }, [digits, tryUnlock, retryAfter])

  const press = useCallback((d: string) => {
    setDigits((prev) => (prev.length >= 4 ? prev : prev + d))
  }, [])

  const backspace = useCallback(() => {
    setDigits((prev) => prev.slice(0, -1))
  }, [])

  // Desktop / hardware keyboard only — no <input>, so mobile soft keyboard stays closed.
  useEffect(() => {
    if (!enabled || !locked || retryAfter > 0) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.isComposing) return

      const key = e.key
      if (/^[0-9]$/.test(key)) {
        e.preventDefault()
        e.stopPropagation()
        press(key)
        return
      }
      if (e.code.startsWith('Numpad') && /^Numpad[0-9]$/.test(e.code)) {
        e.preventDefault()
        e.stopPropagation()
        press(e.code.slice(-1))
        return
      }
      if (key === 'Backspace' || key === 'Delete') {
        e.preventDefault()
        e.stopPropagation()
        backspace()
        return
      }
      if (key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setDigits('')
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [enabled, locked, press, backspace, retryAfter])

  if (!enabled || !locked) return <>{children}</>

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '', '0', '⌫']

  return (
    <>
      {/* Keep the app mounted (and server work alive); freeze interaction only. */}
      <div className="hb-pin-frozen h-full min-h-0" aria-hidden inert>
        {children}
      </div>
      <div className="hb-pin-overlay hb-gate" role="dialog" aria-modal="true" aria-label="Enter PIN">
        <div className={`hb-pin-card hb-surface hb-gate-card${shake ? ' hb-pin-shake' : ''}`}>
          <header className="hb-gate-intro text-center">
            <ConsoleMark />
            <h2>Enter PIN</h2>
            <p>Server keeps running — unlock to use this client</p>
          </header>
          {(errorHeadline || retryAfter > 0) && (
            <div className="hb-pin-error hb-state-error" role="alert">
              <p>{errorHeadline || (retryAfter > 0 ? `Too many attempts. Try again in ${formatWait(retryAfter)}, or sign in with your password.` : '')}</p>
              {errorStatus ? <span className="hb-pin-error-status">{errorStatus}</span> : null}
              {retryAfter > 0 ? (
                <span className="hb-pin-error-status">Try again in {formatWait(retryAfter)}</span>
              ) : null}
            </div>
          )}
          <div className="hb-pin-dots" aria-hidden>
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className="hb-pin-dot" data-on={digits.length > i ? '1' : '0'} />
            ))}
          </div>
          <div className="hb-pin-pad" data-disabled={retryAfter > 0 ? '1' : '0'}>
            {keys.map((k, i) =>
              k === '' ? (
                <span key={`sp-${i}`} />
              ) : (
                <button
                  key={k === '⌫' ? 'back' : k}
                  type="button"
                  tabIndex={-1}
                  disabled={retryAfter > 0}
                  onClick={() => (k === '⌫' ? backspace() : press(k))}
                  aria-label={k === '⌫' ? 'Delete' : k}
                >
                  {k}
                </button>
              ),
            )}
          </div>
          <button
            type="button"
            className="hb-pin-password"
            onClick={() => goToPassword('signed_out')}
          >
            Sign in with your password
          </button>
        </div>
      </div>
    </>
  )
}
