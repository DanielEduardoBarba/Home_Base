import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { setSession, takeAuthLostReason } from '../lib/auth'
import { LEGAL_DOC_VERSION } from '../lib/legalDocs'
import { isLocalHostPage } from '../lib/types'
import { BrandTitle } from './BrandTitle'
import { ConsoleIcon, ConsoleMark } from './ConsoleIcon'
import { LegalAbout } from './LegalAbout'
import { LegalConnectionError, LegalGate } from './LegalGate'
import { useServerIdentity } from '../lib/serverIdentity'
import { formatWait, parseAuthError } from '../lib/authErrors'

const AUTH_REASON_COPY: Record<string, string> = {
  expired: 'Session expired — sign in again',
  signed_out: 'Signed out',
  unauthorized: 'Session ended — sign in again',
  stale_session: 'Password changed — sign in again',
}

function scrubShareParamsFromUrl() {
  try {
    const url = new URL(location.href)
    if (!url.searchParams.has('hb_share') && !url.searchParams.has('hb_token')) return
    url.searchParams.delete('hb_share')
    url.searchParams.delete('hb_token')
    const clean =
      url.pathname + (url.searchParams.toString() ? `?${url.searchParams}` : '') + url.hash
    history.replaceState(null, '', clean || '/')
  } catch {
    /* ignore */
  }
}

function readShareId(): string {
  try {
    return (new URLSearchParams(location.search).get('hb_share') || '').trim()
  } catch {
    return ''
  }
}

function strengthIssues(pw: string): string[] {
  const issues: string[] = []
  if (pw.length < 10) issues.push('10+ characters')
  if (!/[a-z]/.test(pw)) issues.push('lowercase')
  if (!/[A-Z]/.test(pw)) issues.push('uppercase')
  if (!/[0-9]/.test(pw)) issues.push('digit')
  if (!/[^A-Za-z0-9]/.test(pw)) issues.push('special character')
  return issues
}

export function Login({ onAuthed }: { onAuthed: () => void }) {
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [show, setShow] = useState(false)
  const [error, setError] = useState('')
  const [banner, setBanner] = useState('')
  const [retryAfter, setRetryAfter] = useState(0)
  const [localRecovery, setLocalRecovery] = useState(false)
  const [autoStatus, setAutoStatus] = useState('')
  const [canBootstrap, setCanBootstrap] = useState<boolean | null>(null)
  const [legalOk, setLegalOk] = useState<boolean | null>(null)
  const [legalError, setLegalError] = useState(false)
  const [legalRetrying, setLegalRetrying] = useState(false)
  const local = isLocalHostPage()
  const { displayName } = useServerIdentity()

  useEffect(() => {
    const reason = takeAuthLostReason()
    if (reason && AUTH_REASON_COPY[reason]) setBanner(AUTH_REASON_COPY[reason])
  }, [])

  useEffect(() => {
    if (retryAfter <= 0) return
    const t = setInterval(() => setRetryAfter((s) => Math.max(0, s - 1)), 1000)
    return () => clearInterval(t)
  }, [retryAfter])

  useEffect(() => {
    let cancelled = false
    let timer = 0

    const applyLegal = (legal: { accepted?: boolean; version?: string }) => {
      setLegalError(false)
      setLegalOk(!!legal.accepted && legal.version === LEGAL_DOC_VERSION)
    }

    const loadLegal = () =>
      api
        .legalStatus()
        .then((l) => {
          if (!cancelled) applyLegal(l)
        })
        .catch(() => {
          if (cancelled) return
          setLegalError(true)
          setLegalOk(null)
          setLegalRetrying(false)
          timer = window.setTimeout(() => {
            setLegalRetrying(true)
            void loadLegal()
          }, 4000)
        })

    api
      .authStatus()
      .then((s) => {
        if (cancelled) return
        setCanBootstrap(!!s.canBootstrap)
        if (s.lockout?.locked) setRetryAfter(s.lockout.retryAfter)
        setLocalRecovery(!!s.lockout?.localSeatRecovery)
        const legal = s.legal
        if (legal) applyLegal(legal)
        else void loadLegal()
      })
      .catch(() => {
        if (cancelled) return
        setCanBootstrap(false)
        void loadLegal()
      })
    return () => {
      cancelled = true
      if (timer) window.clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    const shareId = readShareId()
    if (!shareId) return
    let cancelled = false
    setAutoStatus('Redeeming share link…')
    ;(async () => {
      try {
        scrubShareParamsFromUrl()
        const session = await api.shareRedeem(shareId)
        if (cancelled) return
        setSession({ expiresAt: session.expiresAt, csrfToken: session.csrfToken })
        setAutoStatus('')
        onAuthed()
      } catch {
        if (cancelled) return
        scrubShareParamsFromUrl()
        setAutoStatus('')
        setError('Share link expired or already used — ask the host to reveal again')
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const setupMode = local && canBootstrap === true
  const issues = useMemo(
    () => (setupMode ? strengthIssues(password) : []),
    [setupMode, password],
  )

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (retryAfter > 0 && !localRecovery) return
    setError('')

    if (setupMode) {
      if (issues.length) {
        setError(`Password needs: ${issues.join(', ')}`)
        return
      }
      if (password !== confirm) {
        setError('Passwords do not match')
        return
      }
      try {
        const session = await api.bootstrapPassword(password)
        setSession({ expiresAt: session.expiresAt, csrfToken: session.csrfToken })
        onAuthed()
      } catch (err) {
        const detail = (err as { detail?: unknown }).detail
        setError(
          typeof detail === 'string'
            ? detail
            : err instanceof Error
              ? err.message
              : String(err),
        )
      }
      return
    }

    try {
      const session = await api.login(password)
      setSession({ expiresAt: session.expiresAt, csrfToken: session.csrfToken })
      onAuthed()
    } catch (err) {
      const parsed = parseAuthError(err, { surface: 'login' })
      setError(
        parsed.status
          ? `${parsed.headline} (${parsed.statusLine})`
          : parsed.headline,
      )
      if (parsed.retryAfter > 0) setRetryAfter(parsed.retryAfter)
    }
  }

  if (legalError) {
    return (
      <LegalConnectionError
        busy={legalRetrying}
        onRetry={() => {
          setLegalRetrying(true)
          void api
            .legalStatus()
            .then((l) => {
              setLegalError(false)
              setLegalOk(!!l.accepted && l.version === LEGAL_DOC_VERSION)
            })
            .catch(() => setLegalRetrying(false))
            .finally(() => setLegalRetrying(false))
        }}
      />
    )
  }

  if (legalOk === null) {
    return <div className="hb-login-shell grid place-items-center" aria-busy="true"><ConsoleMark /></div>
  }

  if (!legalOk) {
    return <LegalGate onAccepted={() => setLegalOk(true)} />
  }

  return (
    <div className="hb-login-shell hb-gate">
      <div className="hb-surface hb-gate-card hb-enter">
        <div className="hb-gate-brand">
          <ConsoleMark />
          <span className="hb-label">{setupMode ? 'Password setup' : 'Sign in'}</span>
        </div>
        <header className="hb-gate-intro">
          <h1><BrandTitle name={displayName} /></h1>
          <p>
            {setupMode
              ? 'Create a strong password for this machine. This can only be done once from localhost.'
              : 'Control plane for your workspaces.'}
          </p>
        </header>

        {autoStatus && (
          <p className="text-sm font-mono text-sky" role="status">{autoStatus}</p>
        )}
        {banner && !autoStatus && (
          <p className="text-sm text-warn" role="status">{banner}</p>
        )}

        <form onSubmit={submit} className="hb-login-form hb-gate-stack">
          <div className="hb-gate-field">
            <label htmlFor="hb-login-password">{setupMode ? 'New password' : 'Password'}</label>
            <div className="hb-login-entry">
              <input
                id="hb-login-password"
                type={show ? 'text' : 'password'}
                autoComplete={setupMode ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={setupMode ? 'Upper, lower, digit, special…' : 'Password'}
                disabled={(retryAfter > 0 && !localRecovery) || !!autoStatus}
                className="hb-input disabled:opacity-50"
              />
              <button
                type="button"
                onClick={() => setShow((v) => !v)}
                disabled={retryAfter > 0 && !localRecovery}
                aria-label={show ? 'Hide password' : 'Show password'}
              >
                {show ? 'Hide' : 'Show'}
              </button>
            </div>
          </div>

          {setupMode && (
            <>
              <label className="hb-gate-field">
                <span>Confirm</span>
                <input
                  type={show ? 'text' : 'password'}
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Repeat password"
                  className="hb-input"
                />
              </label>
              {password.length > 0 && (
                <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono">
                  {['10+ characters', 'lowercase', 'uppercase', 'digit', 'special character'].map(
                    (label) => {
                      const key =
                        label === '10+ characters'
                          ? '10+ characters'
                          : label === 'special character'
                            ? 'special character'
                            : label
                      const ok = !issues.includes(key)
                      return (
                        <li key={label} className={ok ? 'text-ok' : 'text-mute'}>
                          {ok ? '✓' : '·'} {label}
                        </li>
                      )
                    },
                  )}
                </ul>
              )}
            </>
          )}

          {error && <p className="hb-state-error" role="alert">{error}</p>}
          {retryAfter > 0 && (
            <p className="text-warn text-sm font-mono">
              Locked — try again in {formatWait(retryAfter)}
            </p>
          )}
          {localRecovery && retryAfter > 0 && (
            <p className="text-sm leading-relaxed">
              A local password sign-in from this computer will clear the lockout.
            </p>
          )}
          {!local && canBootstrap === true && (
            <p className="text-warn text-sm leading-relaxed">
              Password has not been set yet. Open Home Base on the host via localhost first.
            </p>
          )}

          <button
            type="submit"
            disabled={(retryAfter > 0 && !localRecovery) || !!autoStatus || canBootstrap === null}
            className="hb-btn hb-btn-primary"
          >
            {setupMode ? 'Create password' : 'Enter'}
            <ConsoleIcon name="next" />
          </button>
        </form>
        <div className="hb-login-footer">
          <LegalAbout compact />
        </div>
      </div>
    </div>
  )
}
