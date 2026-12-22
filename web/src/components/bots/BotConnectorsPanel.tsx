'use client'

/**
 * 1.26.5 — Connectors section: browsable catalog of connector types + guided
 * credentials, with the freeform custom MCP form at the bottom. Operator-only.
 * Secret values are write-only — the server only ever returns names.
 */
import { useCallback, useEffect, useState } from 'react'
import { api, type BotConnectorRow, type BotSecretMeta } from '../../lib/api'
import {
  BOT_CONNECTOR_CATALOG,
  draftFromCatalogPreset,
  type ConnectorCatalogPreset,
} from '../../lib/botConnectorCatalog'
import {
  EMPTY_CONNECTOR_DRAFT,
  connectorDraftToBody,
  missingSecretNames,
  parseSecretNames,
  type ConnectorDraft,
} from '../../lib/botConnectorForm'
import { OAUTH_WRITE_BLOCK_NOTE } from '../../lib/oauthWriteBlockNote'
import { LoadState } from '../LoadState'

type Mode = 'browse' | 'guided' | 'custom'

export function BotConnectorsPanel({ botId }: { botId: string }) {
  const [connectors, setConnectors] = useState<BotConnectorRow[]>([])
  const [secrets, setSecrets] = useState<BotSecretMeta[]>([])
  const [draft, setDraft] = useState<ConnectorDraft>(EMPTY_CONNECTOR_DRAFT)
  const [mode, setMode] = useState<Mode>('browse')
  const [preset, setPreset] = useState<ConnectorCatalogPreset | null>(null)
  const [secretValues, setSecretValues] = useState<Record<string, string>>({})
  const [secretName, setSecretName] = useState('')
  const [secretValue, setSecretValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const r = await api.botConnectors(botId)
      setConnectors(r.connectors)
      setSecrets(r.secrets)
      setLoaded(true)
      setLoadError('')
      setError('')
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [botId])

  useEffect(() => {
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

  const stored = secrets.map((s) => s.name)
  const set = (patch: Partial<ConnectorDraft>) => setDraft((d) => ({ ...d, ...patch }))

  const resetAdd = () => {
    setMode('browse')
    setPreset(null)
    setDraft(EMPTY_CONNECTOR_DRAFT)
    setSecretValues({})
  }

  const pickPreset = (p: ConnectorCatalogPreset) => {
    setPreset(p)
    setDraft(draftFromCatalogPreset(p))
    setSecretValues({})
    setMode(p.custom ? 'custom' : 'guided')
  }

  const guidedSecrets: { name: string; label: string; placeholder?: string }[] =
    preset?.secrets?.length
      ? preset.secrets
      : parseSecretNames(draft.envSecrets).map((name) => ({ name, label: name }))

  return (
    <div className="hb-bots-connectors">
      <p className="hb-bots-empty-hint">
        MCP servers only this bot can use. Secrets are stored encrypted on this server and never
        shown again; connectors refer to them by name. Bots cannot change their own connectors.
      </p>
      <p className="hb-bots-empty-hint hb-bots-oauth-write-note">{OAUTH_WRITE_BLOCK_NOTE}</p>
      {error ? <p className="hb-bots-error" role="alert">{error}</p> : null}

      <LoadState
        loaded={loaded}
        error={loadError}
        isEmpty={!connectors.length}
        label="Loading connectors…"
        errorTitle="Couldn’t load connectors."
        onRetry={() => void load()}
        empty={<p className="hb-bots-empty-hint">No connectors yet.</p>}
      >
        <ul className="hb-bots-routine-list hb-bots-connector-list">
          {connectors.map((c) => {
            const missing = missingSecretNames(c, stored)
            return (
              <li key={c.id}>
                <div className="hb-bots-connector-main">
                  <strong>{c.name}</strong>
                  <span className="hb-bots-row-label">
                    {c.transport} · {c.enabled ? 'on' : 'off'}
                    {c.authApprovedAt ? ' · sign-in approved' : ''}
                    {c.authPending ? ' · sign-in waiting for you' : ''}
                  </span>
                  <span className="hb-bots-row-label hb-bots-connector-target">
                    {c.transport === 'stdio'
                      ? [c.command, ...(c.args || [])].join(' ')
                      : c.url}
                  </span>
                  {missing.length ? (
                    <span className="hb-bots-row-label hb-bots-connector-warn">
                      Missing secret{missing.length === 1 ? '' : 's'}: {missing.join(', ')} (skipped
                      until added)
                    </span>
                  ) : null}
                  {c.oauthClientId ? (
                    <label className="hb-bots-oauth-write-allow">
                      <input
                        type="checkbox"
                        checked={!!c.allowOauthWrites}
                        disabled={busy}
                        onChange={() =>
                          void run(() =>
                            api.botConnectorUpdate(botId, c.id, { allowOauthWrites: !c.allowOauthWrites }),
                          )
                        }
                      />
                      Allow send, write and post tools on this OAuth connector
                    </label>
                  ) : null}
                </div>
                <div className="hb-bots-chat-head-actions">
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost hb-btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void run(() => api.botConnectorUpdate(botId, c.id, { enabled: !c.enabled }))
                    }
                  >
                    {c.enabled ? 'Turn off' : 'Turn on'}
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost hb-btn-sm"
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`Remove connector ${c.name}?`)) {
                        void run(() => api.botConnectorDelete(botId, c.id))
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      </LoadState>

      {mode === 'browse' ? (
        <div className="hb-bots-connector-catalog">
          <h4 className="hb-bots-connector-subhead">Add a connector</h4>
          <p className="hb-bots-empty-hint">Pick a type, then fill in credentials.</p>
          <ul className="hb-bots-connector-catalog-grid">
            {BOT_CONNECTOR_CATALOG.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="hb-bots-connector-catalog-tile"
                  disabled={busy}
                  onClick={() => pickPreset(p)}
                >
                  <span className="hb-bots-connector-catalog-glyph" aria-hidden>
                    {p.glyph}
                  </span>
                  <span className="hb-bots-connector-catalog-copy">
                    <strong>{p.label}</strong>
                    <span>{p.blurb}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {mode === 'guided' && preset ? (
        <form
          className="hb-bots-connector-form"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              await api.botConnectorCreate(botId, connectorDraftToBody(draft))
              for (const field of guidedSecrets) {
                const value = secretValues[field.name] || ''
                if (value) await api.botSecretSet(botId, field.name, value)
              }
              resetAdd()
            })
          }}
        >
          <h4 className="hb-bots-connector-subhead">{preset.label}</h4>
          <p className="hb-bots-empty-hint">{preset.blurb}</p>
          <label className="hb-bots-field">
            Name
            <input
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder={preset.draft.name || 'my-connector'}
              autoCapitalize="none"
              required
            />
          </label>
          {draft.transport === 'stdio' ? (
            <>
              <label className="hb-bots-field">
                Command
                <input
                  value={draft.command}
                  onChange={(e) => set({ command: e.target.value })}
                  autoCapitalize="none"
                  required
                />
              </label>
              <label className="hb-bots-field">
                Arguments (one per line)
                <textarea
                  rows={3}
                  value={draft.args}
                  onChange={(e) => set({ args: e.target.value })}
                />
              </label>
            </>
          ) : (
            <>
              <label className="hb-bots-field">
                URL
                <input
                  type="url"
                  value={draft.url}
                  onChange={(e) => set({ url: e.target.value })}
                  required
                />
              </label>
              <label className="hb-bots-field">
                Headers (Header: value; use {'${SECRET_NAME}'})
                <textarea
                  rows={2}
                  value={draft.headers}
                  onChange={(e) => set({ headers: e.target.value })}
                />
              </label>
              <label className="hb-bots-field">
                OAuth client ID (optional)
                <input
                  value={draft.oauthClientId}
                  onChange={(e) => set({ oauthClientId: e.target.value })}
                  autoCapitalize="none"
                />
              </label>
            </>
          )}
          {guidedSecrets.map((field) => (
            <label key={field.name} className="hb-bots-field">
              {field.label} ({field.name})
              <input
                type="password"
                value={secretValues[field.name] || ''}
                onChange={(e) =>
                  setSecretValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                }
                placeholder={field.placeholder || 'Stored encrypted — never shown again'}
                autoComplete="off"
              />
            </label>
          ))}
          <div className="hb-bots-chat-head-actions">
            <button type="submit" className="hb-btn hb-btn-sm" disabled={busy}>
              Add connector
            </button>
            <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={resetAdd}>
              Back to catalog
            </button>
          </div>
        </form>
      ) : null}

      {mode === 'custom' ? (
        <form
          className="hb-bots-connector-form"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              await api.botConnectorCreate(botId, connectorDraftToBody(draft))
              for (const field of guidedSecrets) {
                const value = secretValues[field.name] || ''
                if (value) await api.botSecretSet(botId, field.name, value)
              }
              resetAdd()
            })
          }}
        >
          <h4 className="hb-bots-connector-subhead">Custom connector</h4>
          <label className="hb-bots-field">
            Name
            <input
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
              placeholder="github"
              autoCapitalize="none"
              required
            />
          </label>
          <label className="hb-bots-field">
            Type
            <select
              value={draft.transport}
              onChange={(e) => set({ transport: e.target.value as ConnectorDraft['transport'] })}
            >
              <option value="stdio">Local command (stdio)</option>
              <option value="http">Remote URL (http)</option>
            </select>
          </label>
          {draft.transport === 'stdio' ? (
            <>
              <label className="hb-bots-field">
                Command
                <input
                  value={draft.command}
                  onChange={(e) => set({ command: e.target.value })}
                  placeholder="npx"
                  autoCapitalize="none"
                  required
                />
              </label>
              <label className="hb-bots-field">
                Arguments (one per line)
                <textarea
                  rows={3}
                  value={draft.args}
                  onChange={(e) => set({ args: e.target.value })}
                  placeholder={'-y\n@modelcontextprotocol/server-github'}
                />
              </label>
              <label className="hb-bots-field">
                Secrets passed as env vars (names)
                <input
                  value={draft.envSecrets}
                  onChange={(e) => set({ envSecrets: e.target.value })}
                  placeholder="GITHUB_TOKEN"
                  autoCapitalize="characters"
                />
              </label>
            </>
          ) : (
            <>
              <label className="hb-bots-field">
                URL
                <input
                  type="url"
                  value={draft.url}
                  onChange={(e) => set({ url: e.target.value })}
                  placeholder="https://example.com/mcp"
                  required
                />
              </label>
              <label className="hb-bots-field">
                Headers (Header: value, one per line; use {'${SECRET_NAME}'})
                <textarea
                  rows={2}
                  value={draft.headers}
                  onChange={(e) => set({ headers: e.target.value })}
                  placeholder={'Authorization: Bearer ${MY_TOKEN}'}
                />
              </label>
              <label className="hb-bots-field">
                OAuth client ID (optional)
                <input
                  value={draft.oauthClientId}
                  onChange={(e) => set({ oauthClientId: e.target.value })}
                  autoCapitalize="none"
                />
              </label>
            </>
          )}
          {guidedSecrets.map((field) => (
            <label key={field.name} className="hb-bots-field">
              {field.label || field.name}
              <input
                type="password"
                value={secretValues[field.name] || ''}
                onChange={(e) =>
                  setSecretValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                }
                placeholder="Optional — store now"
                autoComplete="off"
              />
            </label>
          ))}
          <div className="hb-bots-chat-head-actions">
            <button type="submit" className="hb-btn hb-btn-sm" disabled={busy}>
              Add connector
            </button>
            <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={resetAdd}>
              Back to catalog
            </button>
          </div>
        </form>
      ) : null}

      {mode === 'browse' ? (
        <button
          type="button"
          className="hb-btn hb-btn-ghost hb-btn-sm"
          onClick={() => {
            setPreset(null)
            setDraft(EMPTY_CONNECTOR_DRAFT)
            setSecretValues({})
            setMode('custom')
          }}
        >
          Custom connector…
        </button>
      ) : null}

      <h4 className="hb-bots-connector-subhead">Secrets</h4>
      {secrets.length ? (
        <ul className="hb-bots-routine-list hb-bots-connector-list">
          {secrets.map((s) => (
            <li key={s.name}>
              <div className="hb-bots-connector-main">
                <strong>{s.name}</strong>
                <span className="hb-bots-row-label">
                  set {new Date(s.updatedAt).toLocaleDateString()}
                  {s.inject ? ' · in run env' : ''}
                </span>
              </div>
              <div className="hb-bots-chat-head-actions">
                <label
                  className="hb-bots-connector-check"
                  title="Expose this secret as an env var in this bot's own runs (scrubbed from logs and chat)"
                >
                  <input
                    type="checkbox"
                    checked={s.inject === true}
                    disabled={busy}
                    onChange={(e) =>
                      void run(() => api.botSecretSetInject(botId, s.name, e.target.checked))
                    }
                  />
                  Run env
                </label>
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost hb-btn-sm"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Delete secret ${s.name}?`)) {
                      void run(() => api.botSecretDelete(botId, s.name))
                    }
                  }}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : loaded ? (
        <p className="hb-bots-empty-hint">No secrets stored for this bot.</p>
      ) : null}
      <form
        className="hb-bots-connector-form hb-bots-secret-form"
        onSubmit={(e) => {
          e.preventDefault()
          const name = secretName.trim().toUpperCase()
          const value = secretValue
          void run(async () => {
            await api.botSecretSet(botId, name, value)
            setSecretName('')
            setSecretValue('')
          })
        }}
      >
        <label className="hb-bots-field">
          Name
          <input
            value={secretName}
            onChange={(e) => setSecretName(e.target.value)}
            placeholder="GITHUB_TOKEN"
            autoCapitalize="characters"
            required
          />
        </label>
        <label className="hb-bots-field">
          Value
          <input
            type="password"
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            autoComplete="off"
            required
          />
        </label>
        <div className="hb-bots-chat-head-actions">
          <button type="submit" className="hb-btn hb-btn-sm" disabled={busy}>
            Save secret
          </button>
        </div>
      </form>
    </div>
  )
}
