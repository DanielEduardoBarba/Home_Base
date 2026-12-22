'use client'

/**
 * 1.26 — Triggers section of a bot's profile (operator-only). Webhook / git /
 * email events wake the bot with the trigger's prompt. A webhook's signing
 * secret is shown exactly once (on create or rotate) and never fetched again.
 */
import { useCallback, useEffect, useState } from 'react'
import { api, type BotTriggerRow } from '../../lib/api'
import {
  EMPTY_TRIGGER_DRAFT,
  triggerDraftToBody,
  triggerSummary,
  webhookUrl,
  type TriggerDraft,
} from '../../lib/botTriggerForm'
import { LoadState } from '../LoadState'

type Reveal = { triggerId: string; name: string; secret: string; url: string }

export function BotTriggersPanel({ botId }: { botId: string }) {
  const [triggers, setTriggers] = useState<BotTriggerRow[]>([])
  const [draft, setDraft] = useState<TriggerDraft>(EMPTY_TRIGGER_DRAFT)
  const [adding, setAdding] = useState(false)
  const [reveal, setReveal] = useState<Reveal | null>(null)
  const [copied, setCopied] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  const load = useCallback(async () => {
    try {
      setTriggers((await api.botTriggers(botId)).triggers)
      setLoaded(true)
      setLoadError('')
      setError('')
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [botId])

  useEffect(() => {
    setReveal(null)
    void load()
  }, [load])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await fn()
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const copy = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(label)
      setTimeout(() => setCopied(''), 1500)
    } catch {
      /* clipboard blocked — the text is selectable */
    }
  }

  const set = (patch: Partial<TriggerDraft>) => setDraft((d) => ({ ...d, ...patch }))

  return (
    <div className="hb-bots-connectors hb-bots-triggers">
      <p className="hb-bots-empty-hint">
        Events that wake this bot: a signed webhook, a new commit on a git branch, or new email
        (only sender, subject and date are read). Event text is passed to the bot as untrusted.
        Bots cannot change their own triggers.
      </p>
      {error ? <p className="hb-bots-error" role="alert">{error}</p> : null}

      {reveal ? (
        <div className="hb-bots-trigger-reveal" role="status">
          <strong>Webhook secret for {reveal.name}. Copy it now: it won&apos;t be shown again.</strong>
          <span className="hb-bots-row-label">URL</span>
          <code className="hb-bots-connector-target">{reveal.url}</code>
          <span className="hb-bots-row-label">Secret (HMAC-SHA256, header X-Hub-Signature-256 or X-HomeBase-Signature)</span>
          <code className="hb-bots-connector-target">{reveal.secret}</code>
          <div className="hb-bots-chat-head-actions">
            <button type="button" className="hb-btn hb-btn-sm" onClick={() => void copy('secret', reveal.secret)}>
              {copied === 'secret' ? 'Copied' : 'Copy secret'}
            </button>
            <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={() => void copy('url', reveal.url)}>
              {copied === 'url' ? 'Copied' : 'Copy URL'}
            </button>
            <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={() => setReveal(null)}>
              Done
            </button>
          </div>
        </div>
      ) : null}

      <LoadState
        loaded={loaded}
        error={loadError}
        isEmpty={!triggers.length}
        label="Loading triggers…"
        errorTitle="Couldn’t load triggers."
        onRetry={() => void load()}
        empty={<p className="hb-bots-empty-hint">No triggers yet.</p>}
      >
        <ul className="hb-bots-routine-list hb-bots-connector-list">
          {triggers.map((t) => (
            <li key={t.id}>
              <div className="hb-bots-connector-main">
                <strong>{t.name}</strong>
                <span className="hb-bots-row-label">
                  {t.kind} · {t.enabled ? 'on' : 'off'} · cooldown {Math.round(t.cooldownMs / 1000)}s
                  {t.lastFiredAt ? ` · last woke ${new Date(t.lastFiredAt).toLocaleString()}` : ''}
                </span>
                <span className="hb-bots-row-label hb-bots-connector-target">
                  {t.kind === 'webhook' ? webhookUrl(origin, t.hookPath) : triggerSummary(t)}
                </span>
                {t.kind === 'webhook' ? (
                  <span className="hb-bots-row-label">{triggerSummary(t)}</span>
                ) : null}
                {t.lastResult ? (
                  <span className="hb-bots-row-label">
                    Last: {t.lastResult.woke ? 'woke the bot' : t.lastResult.reason}
                  </span>
                ) : null}
              </div>
              <div className="hb-bots-chat-head-actions">
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost hb-btn-sm"
                  disabled={busy}
                  onClick={() => void run(() => api.botTriggerUpdate(botId, t.id, { enabled: !t.enabled }))}
                >
                  {t.enabled ? 'Turn off' : 'Turn on'}
                </button>
                {t.kind === 'webhook' ? (
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost hb-btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm(`New secret for ${t.name}? The old one stops working.`)) return
                      void run(async () => {
                        const r = await api.botTriggerRotate(botId, t.id)
                        setReveal({ triggerId: t.id, name: t.name, secret: r.signingSecret, url: webhookUrl(origin, t.hookPath) })
                      })
                    }}
                  >
                    New secret
                  </button>
                ) : null}
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost hb-btn-sm"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Remove trigger ${t.name}?`)) {
                      void run(() => api.botTriggerDelete(botId, t.id))
                    }
                  }}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      </LoadState>

      {adding ? (
        <form
          className="hb-bots-connector-form"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              const r = await api.botTriggerCreate(botId, triggerDraftToBody(draft))
              if (r.signingSecret) {
                setReveal({
                  triggerId: r.trigger.id,
                  name: r.trigger.name,
                  secret: r.signingSecret,
                  url: webhookUrl(origin, r.trigger.hookPath),
                })
              }
              setDraft(EMPTY_TRIGGER_DRAFT)
              setAdding(false)
            })
          }}
        >
          <label className="hb-bots-field">
            Name
            <input value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="Deploys" />
          </label>
          <label className="hb-bots-field">
            Type
            <select value={draft.kind} onChange={(e) => set({ kind: e.target.value as TriggerDraft['kind'] })}>
              <option value="webhook">Webhook (signed POST)</option>
              <option value="git">Git branch (new commits)</option>
              <option value="email">Email (IMAP, headers only)</option>
            </select>
          </label>
          {draft.kind === 'webhook' ? (
            <>
              <label className="hb-bots-field">
                GitHub events (optional)
                <input value={draft.events} onChange={(e) => set({ events: e.target.value })} placeholder="push, pull_request" autoCapitalize="none" />
              </label>
              <label className="hb-bots-field">
                Branches (optional)
                <input value={draft.branches} onChange={(e) => set({ branches: e.target.value })} placeholder="main" autoCapitalize="none" />
              </label>
            </>
          ) : null}
          {draft.kind === 'git' ? (
            <>
              <label className="hb-bots-field">
                Remote
                <input value={draft.remote} onChange={(e) => set({ remote: e.target.value })} placeholder="https://github.com/owner/repo.git" autoCapitalize="none" required />
              </label>
              <label className="hb-bots-field">
                Ref
                <input value={draft.ref} onChange={(e) => set({ ref: e.target.value })} autoCapitalize="none" />
              </label>
            </>
          ) : null}
          {draft.kind === 'email' ? (
            <>
              <label className="hb-bots-field">
                IMAP host
                <input value={draft.imapHost} onChange={(e) => set({ imapHost: e.target.value })} placeholder="imap.gmail.com" autoCapitalize="none" required />
              </label>
              <label className="hb-bots-field">
                Port (TLS)
                <input inputMode="numeric" value={draft.imapPort} onChange={(e) => set({ imapPort: e.target.value })} />
              </label>
              <label className="hb-bots-field">
                Username
                <input value={draft.imapUser} onChange={(e) => set({ imapUser: e.target.value })} autoCapitalize="none" required />
              </label>
              <label className="hb-bots-field">
                Password secret name (add it under Connectors → Secrets)
                <input value={draft.imapPasswordSecret} onChange={(e) => set({ imapPasswordSecret: e.target.value })} placeholder="MAIL_PASSWORD" autoCapitalize="characters" required />
              </label>
              <label className="hb-bots-field">
                Mailbox
                <input value={draft.mailbox} onChange={(e) => set({ mailbox: e.target.value })} autoCapitalize="none" />
              </label>
            </>
          ) : null}
          {draft.kind !== 'webhook' ? (
            <label className="hb-bots-field">
              Check every (minutes)
              <input inputMode="numeric" value={draft.pollMin} onChange={(e) => set({ pollMin: e.target.value })} />
            </label>
          ) : null}
          <label className="hb-bots-field">
            What the bot should do
            <textarea rows={3} value={draft.wakePrompt} onChange={(e) => set({ wakePrompt: e.target.value })} placeholder="Review the change and tell me if anything looks risky." required />
          </label>
          <label className="hb-bots-field">
            Cooldown (seconds, min 10)
            <input inputMode="numeric" value={draft.cooldownSec} onChange={(e) => set({ cooldownSec: e.target.value })} />
          </label>
          <div className="hb-bots-chat-head-actions">
            <button type="submit" className="hb-btn hb-btn-sm" disabled={busy}>
              Add trigger
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-ghost hb-btn-sm"
              onClick={() => {
                setAdding(false)
                setDraft(EMPTY_TRIGGER_DRAFT)
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={() => setAdding(true)}>
          Add trigger
        </button>
      )}
    </div>
  )
}
