'use client'

/**
 * 1.26 — which teammates' main chats this bot may read (read-only). Only the
 * operator sets this; the bot can't grant itself.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'

export function BotTranscriptGrantsPanel({
  botId,
  others,
}: {
  botId: string
  others: Array<{ id: string; name: string }>
}) {
  const [granted, setGranted] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const r = await api.botTranscriptGrants(botId)
      setGranted(new Set(r.grants.map((g) => g.targetBotId)))
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [botId])

  useEffect(() => {
    void load()
  }, [load])

  const toggle = async (targetId: string, on: boolean) => {
    setBusy(true)
    try {
      if (on) await api.botTranscriptGrant(botId, targetId)
      else await api.botTranscriptRevoke(botId, targetId)
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!others.length) return null
  return (
    <fieldset className="hb-bots-connectors hb-bots-grants">
      <legend>Can read these bots&apos; chats (read-only)</legend>
      {others.map((o) => (
        <label key={o.id} className="hb-bots-check">
          <input
            type="checkbox"
            checked={granted.has(o.id)}
            disabled={busy}
            onChange={(e) => void toggle(o.id, e.target.checked)}
          />
          {o.name}
        </label>
      ))}
      {error ? <p className="hb-bots-error">{error}</p> : null}
    </fieldset>
  )
}
