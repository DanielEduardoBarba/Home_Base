'use client'

/**
 * 1.26.5 — Grok-style Connect / Sign-in card for pending mcp_auth approvals.
 * Secret values go only through botSecretSet (write-only); never into chat text.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { api } from '../../lib/api'
import { approvalActionsLocked } from '../../lib/approvalResolved'
import type { PendingApproval } from '../../lib/chatTypes'
import {
  mcpAuthCanAuthorize,
  mcpAuthDisplayName,
  mcpAuthMissingSecrets,
} from '../../lib/botMcpAuthCard'

export function BotMcpAuthCard({
  approval,
  botId,
  onResolve,
  onOpenConnectors,
}: {
  approval: PendingApproval
  /** Fallback when approval.connector.botId is absent. */
  botId?: string
  onResolve: (id: string, allow: boolean) => void
  onOpenConnectors?: () => void
}) {
  const serverName = mcpAuthDisplayName(approval)
  const missing = useMemo(() => mcpAuthMissingSecrets(approval), [approval])
  const targetBotId = approval.connector?.botId || botId || ''
  const [values, setValues] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    setValues({})
    setError('')
  }, [approval.id])

  const canAuth = mcpAuthCanAuthorize(missing, values) && !!targetBotId
  const locked = approvalActionsLocked(approval)

  const authorize = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!canAuth || busy || locked) return
    setBusy(true)
    setError('')
    try {
      for (const name of missing) {
        const value = values[name] || ''
        if (!value) continue
        await api.botSecretSet(targetBotId, name, value)
      }
      onResolve(approval.id, true)
      setValues({})
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      className="hb-botchat-card hb-botchat-card--connect"
      role="dialog"
      aria-label={`Connect to ${serverName}`}
      onSubmit={(e) => void authorize(e)}
    >
      <strong>Connect / Sign in to &ldquo;{serverName}&rdquo;</strong>
      <p>{approval.detail || `Authorize this bot to use the ${serverName} connector.`}</p>
      {approval.connector?.transport ? (
        <p className="hb-botchat-card-hint">
          {approval.connector.transport}
          {approval.connector.connectorId ? ` · ${approval.connector.connectorId.slice(0, 8)}` : ''}
        </p>
      ) : null}

      {missing.length ? (
        <div className="hb-botchat-connect-secrets">
          <p className="hb-botchat-card-hint">
            Set these credentials to continue. Values are stored encrypted and never shown to the
            bot or saved in this chat.
          </p>
          {missing.map((name) => (
            <label key={name}>
              {name}
              <input
                type="password"
                value={values[name] || ''}
                onChange={(e) => setValues((prev) => ({ ...prev, [name]: e.target.value }))}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder="Enter value"
                aria-label={name}
              />
            </label>
          ))}
        </div>
      ) : null}

      {error ? (
        <p className="hb-bots-error" role="alert">
          {error}
        </p>
      ) : null}
      {approval.resolveError ? (
        <p className="hb-bots-error" role="alert">
          {approval.resolveError}
        </p>
      ) : null}

      <div className="hb-botchat-card-actions">
        <button
          type="submit"
          className="hb-btn hb-btn-primary hb-btn-sm"
          disabled={!canAuth || busy || locked}
        >
          {busy ? 'Saving…' : missing.length ? 'Save & Authorize' : 'Approve / Authorize'}
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-ghost hb-btn-sm"
          disabled={busy || locked}
          onClick={() => {
            if (locked) return
            onResolve(approval.id, false)
          }}
        >
          Deny
        </button>
        {onOpenConnectors ? (
          <button
            type="button"
            className="hb-btn hb-btn-ghost hb-btn-sm"
            disabled={busy}
            onClick={onOpenConnectors}
          >
            Open connectors
          </button>
        ) : null}
      </div>
    </form>
  )
}
