'use client'

import { useEffect, useState } from 'react'
import {
  applyFactoryPreset,
  fetchCursorModels,
  fetchFactorySettings,
  type FactoryPreset,
  type FactoryPresetName,
  type FactorySettingChange,
  type FactorySettings,
} from '../../lib/factoryApi'
import { describeSettingValue, settingKeyLabel } from '../../lib/factorySimple'

export function FloorSimpleSettings({
  floorId,
  settings,
  preset,
  onApplied,
  onAdvanced,
  apply = applyFactoryPreset,
}: {
  floorId: string
  settings: FactorySettings
  preset: FactoryPresetName | 'custom' | undefined
  onApplied: () => void
  onAdvanced: () => void
  apply?: typeof applyFactoryPreset
}) {
  const [presets, setPresets] = useState<FactoryPreset[] | null>(null)
  const [models, setModels] = useState<Array<{ id: string; displayName?: string }>>([])
  const [loadError, setLoadError] = useState('')
  const current = String(settings.defaultModel || 'auto')
  const [choice, setChoice] = useState<FactoryPresetName | 'custom'>(preset || 'custom')
  const [model, setModel] = useState(current)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [changes, setChanges] = useState<FactorySettingChange[] | null>(null)

  useEffect(() => {
    let cancel = false
    void fetchFactorySettings(floorId)
      .then((res) => {
        if (!cancel) setPresets(res.presets || [])
      })
      .catch((err: unknown) => {
        if (!cancel) setLoadError(err instanceof Error ? err.message : 'Could not load presets')
      })
    void fetchCursorModels()
      .then((res) => {
        if (!cancel) setModels(res.models || [])
      })
      .catch(() => {
        if (!cancel) setModels([])
      })
    return () => {
      cancel = true
    }
  }, [floorId])

  useEffect(() => setChoice(preset || 'custom'), [preset])
  useEffect(() => setModel(current), [current])

  const modelOptions = [
    { id: 'auto', displayName: 'Auto (Home Base picks)' },
    ...models.filter((m) => m.id && m.id !== 'auto'),
  ]
  if (!modelOptions.some((m) => m.id === model)) modelOptions.push({ id: model, displayName: model })

  const presetChanged = choice !== 'custom' && choice !== preset
  const modelChanged = model !== current
  const stageOverrides = Object.keys((settings.stageModels as Record<string, unknown>) || {}).length

  async function save() {
    setBusy(true)
    setError('')
    try {
      const res = await apply(floorId, {
        ...(presetChanged ? { preset: choice as FactoryPresetName } : {}),
        ...(modelChanged ? { model } : {}),
      })
      setChanges(res.changes)
      onApplied()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Settings refused')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="hb-floor-simple-settings" data-testid="floor-simple-settings">
      <p className="text-xs text-mute break-words">
        Pick how careful the team should be. Only a human can change this. Everything else is under
        All settings.
      </p>
      <fieldset className="hb-floor-presets">
        <legend className="hb-label">How careful</legend>
        {loadError ? (
          <p className="hb-state-error" role="alert">
            {loadError}
          </p>
        ) : !presets ? (
          <p className="text-sm text-mute" role="status">
            Loading presets…
          </p>
        ) : (
          presets.map((p) => (
            <label
              key={p.name}
              className="hb-floor-preset"
              data-active={choice === p.name ? 'true' : undefined}
              data-testid={`floor-preset-${p.name}`}
            >
              <input
                type="radio"
                name="floor-preset"
                value={p.name}
                checked={choice === p.name}
                onChange={() => setChoice(p.name)}
              />
              <span>
                <strong>
                  {p.label}
                  {preset === p.name ? <span className="hb-tag ml-1">Current</span> : null}
                </strong>
                <span className="block text-xs text-mute break-words">{p.description}</span>
              </span>
            </label>
          ))
        )}
        {preset === 'custom' && (
          <p className="text-xs text-mute" data-testid="floor-preset-custom">
            Current settings are custom (changed in All settings). Picking a preset overwrites only
            the review and model settings.
          </p>
        )}
      </fieldset>
      <label className="block text-sm">
        Model
        <select
          className="mt-1 w-full hb-input"
          value={model}
          data-testid="floor-simple-model"
          onChange={(e) => setModel(e.target.value)}
        >
          {modelOptions.map((m) => (
            <option key={m.id} value={m.id}>
              {m.displayName || m.id}
            </option>
          ))}
        </select>
      </label>
      {stageOverrides > 0 && (
        <p className="text-xs text-mute">
          {stageOverrides} stage{stageOverrides === 1 ? ' has' : 's have'} its own model (All
          settings → Quality &amp; speed).
        </p>
      )}
      {error && (
        <p className="hb-state-error" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="hb-btn hb-btn-primary"
          data-testid="floor-preset-apply"
          disabled={busy || (!presetChanged && !modelChanged)}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Apply'}
        </button>
        <button type="button" className="hb-btn" data-testid="floor-settings-advanced" onClick={onAdvanced}>
          All settings
        </button>
      </div>
      {changes && (
        <div className="hb-floor-changes" role="status" data-testid="floor-preset-changes">
          {changes.length === 0 ? (
            <p className="text-sm">Nothing changed. The Floor already had these settings.</p>
          ) : (
            <>
              <p className="text-sm">Changed:</p>
              <ul className="text-sm">
                {changes.map((c) => (
                  <li key={c.key}>
                    {settingKeyLabel(c.key)}: {describeSettingValue(c.old)} → {describeSettingValue(c.new)}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  )
}
