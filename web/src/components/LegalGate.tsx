'use client'

import { useState } from 'react'
import { api } from '../lib/api'
import { LEGAL_DOC_VERSION, LEGAL_OPERATOR } from '../lib/legalDocs'
import { BrandTitle } from './BrandTitle'
import { ConsoleIcon, ConsoleMark } from './ConsoleIcon'
import { LegalDocModal, type LegalDocKind } from './LegalDocModal'
import { useServerIdentity } from '../lib/serverIdentity'

/**
 * Hard gate — user cannot continue until they accept current Terms + Privacy.
 */
export function LegalGate({ onAccepted }: { onAccepted: () => void }) {
  const { displayName } = useServerIdentity()
  const [agreed, setAgreed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [doc, setDoc] = useState<LegalDocKind | null>(null)

  async function accept() {
    if (!agreed || busy) return
    setBusy(true)
    setError('')
    try {
      await api.acceptLegal(LEGAL_DOC_VERSION)
      onAccepted()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[70] hb-gate">
      <div className="hb-surface hb-gate-card hb-legal-card hb-enter">
        <div className="hb-gate-brand">
          <ConsoleMark />
          <span className="hb-label">Legal</span>
          <span className="hb-tag">v{LEGAL_DOC_VERSION}</span>
        </div>
        <header className="hb-gate-intro">
          <h1>
            <BrandTitle name={displayName} />
          </h1>
          <p>
            Before you continue, you must agree to the Terms of Use and Privacy Policy. Home Base
            can control shell, files, and screen on this machine.
          </p>
        </header>

        <section className="hb-legal-summary">
          <h2>You acknowledge</h2>
          <ul className="text-sm text-mute space-y-1.5 list-disc pl-5">
            <li>
              The Software is provided <span className="text-text font-semibold">AS IS</span> with
              no warranty.
            </li>
            <li>
              You use it <span className="text-text font-semibold">entirely at your own risk</span>.
            </li>
            <li>
              {LEGAL_OPERATOR} and contributors accept{' '}
              <span className="text-text font-semibold">no liability</span> for loss, breach,
              misuse, or damage.
            </li>
            <li>
              You alone secure this host, credentials, VPN/tunnel, and who you share access with.
            </li>
            <li>Do not expose the Home Base HTTP port directly to the public Internet.</li>
          </ul>
          <div className="hb-legal-links">
            <button type="button" className="hb-gate-link" onClick={() => setDoc('terms')}>
              <ConsoleIcon name="spec" />
              Terms of Use
            </button>
            <button type="button" className="hb-gate-link" onClick={() => setDoc('privacy')}>
              <ConsoleIcon name="shield" />
              Privacy Policy
            </button>
          </div>
        </section>

        <label className="hb-gate-check hb-legal-consent">
          <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            I have read and agree to the{' '}
            <button
              type="button"
              className="hb-gate-link"
              onClick={(e) => {
                e.preventDefault()
                setDoc('terms')
              }}
            >
              Terms of Use
            </button>{' '}
            and{' '}
            <button
              type="button"
              className="hb-gate-link"
              onClick={(e) => {
                e.preventDefault()
                setDoc('privacy')
              }}
            >
              Privacy Policy
            </button>
            . I understand Home Base is AS IS, I use it at my own risk, and I release{' '}
            {LEGAL_OPERATOR} and contributors from all liability to the maximum extent permitted by
            law.
          </span>
        </label>

        {error && (
          <p className="hb-state-error" role="alert">
            {error}
          </p>
        )}

        <button
          type="button"
          className="hb-btn hb-btn-primary"
          disabled={!agreed || busy}
          onClick={() => void accept()}
        >
          {busy ? 'Saving…' : 'I agree — continue'}
          <ConsoleIcon name="next" />
        </button>
      </div>

      {doc && <LegalDocModal kind={doc} onClose={() => setDoc(null)} />}
    </div>
  )
}

/** Shown when legal status cannot be loaded (API down). Auto-retry from the parent. */
export function LegalConnectionError({
  onRetry,
  busy = false,
}: {
  onRetry: () => void
  busy?: boolean
}) {
  return (
    <div className="fixed inset-0 z-[70] hb-gate">
      <div className="hb-surface hb-gate-card hb-enter">
        <div className="hb-gate-brand">
          <ConsoleMark />
          <span className="hb-label">Connection</span>
          <ConsoleIcon name="contingency" />
        </div>
        <header className="hb-gate-intro">
          <h1>Can&apos;t reach Home Base right now</h1>
          <p>
            The legal status check failed, so we can&apos;t tell whether Terms have already been
            accepted. Retry when the API is back — you will not be asked to agree again if you
            already have.
          </p>
        </header>
        <button type="button" className="hb-btn hb-btn-primary" disabled={busy} onClick={onRetry}>
          {busy ? 'Trying…' : 'Try again'}
        </button>
      </div>
    </div>
  )
}
