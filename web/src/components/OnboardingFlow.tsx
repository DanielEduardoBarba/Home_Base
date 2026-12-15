'use client'

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { refreshServerIdentity } from '../lib/serverIdentity'
import { BrandTitle } from './BrandTitle'
import { CloudflarePanel } from './CloudflarePanel'
import { ConsoleIcon, ConsoleMark } from './ConsoleIcon'
import { WireGuardPanel } from './WireGuardPanel'

type Props = {
  onDone: () => void
}

type Step = 'welcome' | 'name' | 'pin' | 'cursor' | 'remote' | 'wireguard' | 'cloudflare' | 'done'

export function OnboardingFlow({ onDone }: Props) {
  const [step, setStep] = useState<Step>('welcome')
  const [displayName, setDisplayName] = useState('Home Base')
  const [suggestedName, setSuggestedName] = useState('Home Base')
  const [pin, setPin] = useState('')
  const [pin2, setPin2] = useState('')
  const [idleMin, setIdleMin] = useState(5)
  const [apiKey, setApiKey] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [cursorOk, setCursorOk] = useState(false)

  useEffect(() => {
    void api
      .cursorCredentials()
      .then((r) => setCursorOk(r.configured))
      .catch(() => {})
    void api
      .serverIdentity()
      .then((s) => {
        setSuggestedName(s.suggestedName)
        setDisplayName(s.customized ? s.displayName : s.suggestedName)
      })
      .catch(() => {})
  }, [])

  const digits = (v: string) => v.replace(/\D/g, '').slice(0, 4)

  const progressIndex =
    step === 'wireguard' || step === 'cloudflare'
      ? 4
      : step === 'welcome'
        ? 0
        : step === 'name'
          ? 1
          : step === 'pin'
            ? 2
            : step === 'cursor'
              ? 3
              : step === 'remote'
                ? 4
                : 5

  async function finish(opts?: {
    skippedRemote?: boolean
    remoteMode?: 'wireguard' | 'cloudflare' | null
  }) {
    setBusy(true)
    try {
      await api.saveOnboarding({
        complete: true,
        skippedRemote: opts?.skippedRemote,
        remoteMode: opts?.remoteMode ?? null,
      })
      await refreshServerIdentity()
      onDone()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function saveName() {
    setMsg('')
    const name = displayName.trim()
    if (!name) {
      setMsg('Enter a name')
      return
    }
    setBusy(true)
    try {
      await api.setServerIdentity(name)
      await refreshServerIdentity()
      setStep('pin')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function savePin() {
    setMsg('')
    if (pin.length !== 4 || pin !== pin2) {
      setMsg('Enter matching 4-digit PINs')
      return
    }
    setBusy(true)
    try {
      await api.appPinSet(pin)
      await api.appPinIdle(idleMin * 60_000)
      setStep('cursor')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  async function saveKey() {
    setMsg('')
    if (!apiKey.trim()) {
      setMsg('Paste your Cursor API key')
      return
    }
    setBusy(true)
    try {
      await api.setCursorCredentials(apiKey.trim())
      setCursorOk(true)
      setApiKey('')
      setStep('remote')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[60] hb-gate">
      <div className="hb-surface hb-gate-card hb-setup-card">
        <div className="hb-gate-brand">
          <ConsoleMark />
          <span className="hb-label">Setup</span>
          <div className="hb-setup-progress" aria-hidden>
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <span key={i} className={i <= progressIndex ? 'bg-accent' : 'bg-line'} />
            ))}
          </div>
        </div>

        {step === 'welcome' && (
          <div className="hb-gate-stack hb-enter">
            <header className="hb-gate-intro">
              <h1>Welcome</h1>
              <p>
                Your project is ready. A few quick steps and you can chat, run apps, and reach this
                laptop from your phone.
              </p>
            </header>
            <p className="hb-setup-notice">
              <ConsoleIcon name="contingency" />
              <span>
                You already accepted the Terms of Use and Privacy Policy. Home Base can control
                shell, files, and screen — use remains AS IS at your own risk.
              </span>
            </p>
            <button type="button" className="hb-btn hb-btn-primary" onClick={() => setStep('name')}>
              Continue
              <ConsoleIcon name="next" />
            </button>
          </div>
        )}

        {step === 'name' && (
          <div className="hb-gate-stack hb-enter">
            <header className="hb-gate-intro">
              <h1>Name this server</h1>
              <p>Shown on login and Home. Suggested from your laptop user.</p>
            </header>
            <p className="hb-setup-preview">
              <BrandTitle name={displayName.trim() || suggestedName} />
            </p>
            <input
              className="hb-input"
              aria-label="Server name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value.slice(0, 64))}
              placeholder={suggestedName}
              autoFocus
            />
            {displayName.trim() !== suggestedName && (
              <button
                type="button"
                className="hb-gate-link"
                onClick={() => setDisplayName(suggestedName)}
              >
                Use suggested · {suggestedName}
              </button>
            )}
            {msg && (
              <p className="hb-state-error" role="alert">
                {msg}
              </p>
            )}
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              disabled={busy || !displayName.trim()}
              onClick={() => void saveName()}
            >
              Continue
              <ConsoleIcon name="next" />
            </button>
          </div>
        )}

        {step === 'pin' && (
          <div className="hb-gate-stack hb-enter">
            <header className="hb-gate-intro">
              <h1>App PIN</h1>
              <p>Optional lock when you step away.</p>
            </header>
            <div className="hb-field-pair">
              <label className="hb-gate-field">
                <span>PIN</span>
                <input
                  inputMode="numeric"
                  maxLength={4}
                  className="hb-input text-center tracking-[0.35em] font-mono"
                  value={pin}
                  onChange={(e) => setPin(digits(e.target.value))}
                />
              </label>
              <label className="hb-gate-field">
                <span>Confirm</span>
                <input
                  inputMode="numeric"
                  maxLength={4}
                  className="hb-input text-center tracking-[0.35em] font-mono"
                  value={pin2}
                  onChange={(e) => setPin2(digits(e.target.value))}
                />
              </label>
            </div>
            <label className="hb-gate-field">
              <span>Lock after (minutes)</span>
              <input
                type="number"
                min={1}
                max={30}
                className="hb-input"
                value={idleMin}
                onChange={(e) => setIdleMin(Math.min(30, Math.max(1, Number(e.target.value) || 5)))}
              />
            </label>
            {msg && (
              <p className="hb-state-error" role="alert">
                {msg}
              </p>
            )}
            <div className="hb-gate-actions">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                disabled={busy}
                onClick={() => void savePin()}
              >
                Enable PIN
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost"
                onClick={() => {
                  setMsg('')
                  setStep('cursor')
                }}
              >
                Skip
              </button>
            </div>
          </div>
        )}

        {step === 'cursor' && (
          <div className="hb-gate-stack hb-enter">
            <header className="hb-gate-intro">
              <h1>Cursor API key</h1>
              <p>
                Powers Chat. Stored encrypted on this laptop.
                {cursorOk ? <span className="text-ok"> A key is already set.</span> : ''}
              </p>
            </header>
            <input
              type="password"
              autoComplete="off"
              className="hb-input font-mono"
              aria-label="Cursor API key"
              placeholder="Paste key"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <a
              href="https://cursor.com/dashboard"
              target="_blank"
              rel="noreferrer"
              className="hb-gate-link"
            >
              Get a key
              <ConsoleIcon name="open" />
            </a>
            {msg && (
              <p className="hb-state-error" role="alert">
                {msg}
              </p>
            )}
            <div className="hb-gate-actions">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                disabled={busy}
                onClick={() => void saveKey()}
              >
                Save key
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost"
                onClick={() => {
                  setMsg('')
                  setStep('remote')
                }}
              >
                {cursorOk ? 'Continue' : 'Skip for now'}
              </button>
            </div>
          </div>
        )}

        {step === 'remote' && (
          <div className="hb-gate-stack hb-enter">
            <header className="hb-gate-intro">
              <h1>Phone access</h1>
              <p>How should your phone reach this laptop?</p>
            </header>
            <button type="button" className="hb-setup-choice" onClick={() => setStep('wireguard')}>
              <ConsoleIcon name="shield" />
              <span>
                <strong>WireGuard VPN</strong>
                Home-network tunnel. From outside the house, Tailscale is the VPN and needs no
                router change.
              </span>
              <ConsoleIcon name="next" />
            </button>
            <button type="button" className="hb-setup-choice" onClick={() => setStep('cloudflare')}>
              <ConsoleIcon name="cloud" />
              <span>
                <strong>Cloudflare Tunnel</strong>
                HTTPS link. No public IP or router port.
              </span>
              <ConsoleIcon name="next" />
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-ghost"
              disabled={busy}
              onClick={() => void finish({ skippedRemote: true })}
            >
              Skip — same Wi‑Fi for now
            </button>
          </div>
        )}

        {step === 'wireguard' && (
          <div className="hb-gate-stack hb-setup-network hb-enter">
            <h1>WireGuard</h1>
            <WireGuardPanel />
            <div className="hb-gate-actions">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                disabled={busy}
                onClick={() => void finish({ remoteMode: 'wireguard' })}
              >
                Done
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost"
                onClick={() => setStep('remote')}
              >
                Back
              </button>
            </div>
          </div>
        )}

        {step === 'cloudflare' && (
          <div className="hb-gate-stack hb-setup-network hb-enter">
            <h1>Cloudflare</h1>
            <CloudflarePanel embedded />
            <div className="hb-gate-actions">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                disabled={busy}
                onClick={() => void finish({ remoteMode: 'cloudflare' })}
              >
                Done
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost"
                onClick={() => setStep('remote')}
              >
                Back
              </button>
            </div>
          </div>
        )}

        {step === 'done' && (
          <div className="hb-gate-stack hb-enter">
            <header className="hb-gate-intro">
              <h1>You are set</h1>
              <p>Open Chat — or add another app with + in Apps.</p>
            </header>
            <button type="button" className="hb-btn hb-btn-primary" onClick={() => onDone()}>
              Go home
              <ConsoleIcon name="next" />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
