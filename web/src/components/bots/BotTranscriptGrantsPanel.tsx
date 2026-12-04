'use client'

/**
 * 1.26 — which teammates' main chats this bot may read (read-only). Only the
 * operator sets this; the bot can't grant itself.
 */
import { useCallback, useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { crossSideWarning, isCrossSide, type Side } from '../../lib/botGrantSides'

export function BotTranscriptGrantsPanel({
  botId,
  botName = 'This bot',
  side,
  others,
}: {
  botId: string
  botName?: string
  side?: Side
  others: Array<{ id: string; name: string; side?: Side }>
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

  const toggle = async (target: { id: string; name: string; side?: Side }, on: boolean) => {
    const targetId = target.id
    const cross = isCrossSide(side, target.side)
    if (on && cross && !window.confirm(crossSideWarning(botName, side, target.name, target.side))) return
    setBusy(true)
    try {
      if (on) await api.botTranscriptGrant(botId, targetId, cross)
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
      {others.map((o) => {
        const cross = isCrossSide(side, o.side)
        return (
          <label key={o.id} className={`hb-bots-check${cross ? ' is-cross-side' : ''}`}>
            <input
              type="checkbox"
              checked={granted.has(o.id)}
              disabled={busy}
              onChange={(e) => void toggle(o, e.target.checked)}
            />
            {o.name}
            {cross ? (
              <span className="hb-bots-cross-side-warn" title="DevCon1 and personal bots — needs your confirmation">
                ⚠ other side
              </span>
            ) : null}
          </label>
        )
      })}
      {error ? <p className="hb-bots-error">{error}</p> : null}
    </fieldset>
  )
}
