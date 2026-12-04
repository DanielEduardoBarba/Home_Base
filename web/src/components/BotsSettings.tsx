'use client'

import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import type { CursorModel } from '../lib/types'

/** Settings → Bots default model (master for seatmates without a per-bot override). */
export function BotsSettings() {
  const [defaultModel, setDefaultModel] = useState('auto')
  const [saved, setSaved] = useState('auto')
  const [models, setModels] = useState<CursorModel[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')

  useEffect(() => {
    void api
      .botsSettings()
      .then((r) => {
        const v = r.defaultModel || 'auto'
        setDefaultModel(v)
        setSaved(v)
      })
      .catch((e) => setErr(e instanceof Error ? e.message : String(e)))
    void api
      .cursorModels()
      .then((r) => setModels(r.models || []))
      .catch(() => {})
  }, [])

  const options = useMemo(() => {
    const list = [{ id: 'auto', displayName: 'Auto' }, ...models.filter((m) => m.id !== 'auto')]
    if (!list.some((m) => m.id === defaultModel)) {
      return [{ id: defaultModel, displayName: defaultModel }, ...list]
    }
    return list
  }, [models, defaultModel])

  async function save() {
    setBusy(true)
    setErr('')
    setMsg('')
    try {
      const r = await api.botsSettingsPatch({ defaultModel: defaultModel || 'auto' })
      setDefaultModel(r.defaultModel)
      setSaved(r.defaultModel)
      setMsg('Saved. New bot runs use this when the seatmate model is auto.')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const dirty = defaultModel !== saved

  return (
    <div className="space-y-4" data-testid="bots-settings">
      <p className="text-xs text-mute leading-relaxed">
        Master default for Home Base Bots. Resolution is{' '}
        <code>bot.model || bots default || auto</code>. Create / Customize on a seatmate can still
        set a per-bot override. Seatmate agents cannot change these prefs.
      </p>
      <section className="hb-surface p-3.5 space-y-3">
        <h2 className="hb-label">Bots default model</h2>
        <label className="block text-xs text-mute space-y-1">
          Default model
          <select
            className="hb-select w-full py-2 text-sm"
            value={defaultModel}
            aria-label="Bots default model"
            onChange={(e) => setDefaultModel(e.target.value)}
          >
            {options.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="hb-btn hb-btn-primary"
          disabled={busy || !dirty}
          onClick={() => void save()}
        >
          Save
        </button>
        {msg ? <p className="text-xs text-accent">{msg}</p> : null}
        {err ? <p className="text-xs text-danger">{err}</p> : null}
      </section>
    </div>
  )
}
