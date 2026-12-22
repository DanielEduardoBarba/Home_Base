'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import { HoldButton } from '../HoldButton'
import { IosToggle } from '../IosToggle'
import { SectionJump } from '../SectionJump'
import { ConsoleIcon } from '../ConsoleIcon'
import { fetchCursorModels, type FactorySettings, type FactorySpendCap } from '../../lib/factoryApi'
import { defaultsBlurb, FACTORY_STAGES, stageTitle } from '../../lib/factoryView'
import {
  SETTING_ROWS,
  devcon1FlagChange,
  numberSettingValue,
  PHASE1_LIMIT_NOTE,
  phase1LimitLocked,
  scopeChip,
  settingChangeNeedsHold,
  settingsPatchBody,
  spendCapDisplay,
} from '../../lib/factoryProgress'
import { ADVANCED_SECTIONS, describeSettingValue } from '../../lib/factorySimple'

const SECTIONS = ADVANCED_SECTIONS.map((s) => ({ id: s.id, name: s.title }))
const GROUP_SECTIONS = ADVANCED_SECTIONS.filter((s) => s.group)

function boolOf(settings: FactorySettings, key: string): boolean {
  return settings[key] === true
}

export function stageModelsPatch(
  current: unknown,
  stage: string,
  model: string,
): Record<string, string> {
  const next: Record<string, string> = {}
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const [k, v] of Object.entries(current as Record<string, unknown>)) {
      if (typeof v === 'string' && v) next[k] = v
    }
  }
  if (model) next[stage] = model
  else delete next[stage]
  return next
}

export function FloorSettingsMenu({
  open,
  presentation,
  onClose,
  floorIsDevcon1,
  instanceLocked,
  settings,
  spendCap,
  spendTokens,
  onPatch,
  simpleBody,
}: {
  open: boolean
  presentation: 'sheet' | 'popover'
  onClose: () => void
  floorIsDevcon1: boolean
  instanceLocked: boolean
  settings: FactorySettings
  spendCap: FactorySpendCap
  spendTokens: number
  onPatch: (body: Record<string, unknown>) => Promise<void>
  /** Simple mode: presets only. Advanced settings render when this is absent. */
  simpleBody?: ReactNode
}) {
  const [models, setModels] = useState<Array<{ id: string; displayName?: string }>>([])
  const [error, setError] = useState('')
  const [mergeConfirm, setMergeConfirm] = useState(false)
  const panel = open && presentation === 'popover'
  const popover = useRef<HTMLDivElement>(null)
  const cap = spendCapDisplay(spendCap, spendTokens)

  useEffect(() => {
    if (!panel) return
    const opener = document.activeElement
    popover.current?.focus({ preventScroll: true })
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [panel])

  useEffect(() => {
    if (!panel || mergeConfirm) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [panel, mergeConfirm, onClose])

  useEffect(() => {
    if (!open) return
    let cancel = false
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
  }, [open])

  async function send(body: Record<string, unknown>) {
    setError('')
    try {
      await onPatch(body)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Settings refused')
    }
  }

  const modelValue = String(settings.defaultModel || 'auto')
  const modelOptions = [
    { id: 'auto', displayName: 'auto' },
    ...models.filter((m) => m.id && m.id !== 'auto'),
  ]
  if (!modelOptions.some((m) => m.id === modelValue)) {
    modelOptions.push({ id: modelValue, displayName: modelValue })
  }
  const stageModels = (settings.stageModels as Record<string, string> | undefined) || {}
  const stageModelCount = Object.keys(stageModels).length
  const qualityHint = ADVANCED_SECTIONS.find((s) => s.id === 'floor-quality')?.hint
  const identityHint = ADVANCED_SECTIONS.find((s) => s.id === 'floor-identity')?.hint
  const scope = Array.isArray(settings.environmentScope)
    ? (settings.environmentScope as unknown[]).join(', ')
    : describeSettingValue(settings.environmentScope)

  const bar = (
    <div className="hb-preferences-bar">
      {panel && (
        <h2 id="floor-settings-title" className="hb-dialog-title mr-auto">
          Floor settings
        </h2>
      )}
      {!simpleBody && <SectionJump label="Sections" sections={SECTIONS} scrollPane={popover} />}
      <button type="button" className="hb-btn hb-btn-sm" onClick={onClose}>
        <ConsoleIcon name="close" /> Close
      </button>
      {error && (
        <p className="hb-state-error" role="alert">
          {error}
        </p>
      )}
    </div>
  )

  const body = simpleBody ? (
    <div className="hb-floor-preferences">
      {bar}
      {simpleBody}
    </div>
  ) : (
    <div className="hb-floor-preferences">
      {bar}
      <p className="text-xs text-mute break-words">
        Only a human can change these settings. Changes save to this Floor right away.
      </p>
      <section id="floor-quality" tabIndex={-1} className="hb-floor-defaults">
        <h3 className="hb-label">Quality &amp; speed</h3>
        <p className="text-xs text-mute break-words">{qualityHint}</p>
        <label className="block text-sm">
          Default model
          <select
            className="mt-1 w-full hb-input"
            value={modelValue}
            onChange={(e) => {
              void send(settingsPatchBody({ key: 'defaultModel', value: e.target.value }))
            }}
          >
            {modelOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName || m.id}
              </option>
            ))}
          </select>
        </label>
        <div className="hb-field-pair">
          <label className="block text-sm">
            Auditor retries (0–10)
            <input
              key={String(settings.auditorRetries)}
              className="mt-1 w-full hb-input"
              inputMode="numeric"
              defaultValue={String(settings.auditorRetries ?? 2)}
              onBlur={(e) => {
                const parsed = numberSettingValue('auditorRetries', e.currentTarget.value)
                if (!parsed.ok) {
                  setError(parsed.error)
                  return
                }
                void send(settingsPatchBody({ key: 'auditorRetries', value: parsed.value }))
              }}
            />
          </label>
          <label className="block text-sm">
            Recursive rounds (1–20)
            <input
              key={String(settings.recursiveMaxRounds)}
              className="mt-1 w-full hb-input"
              inputMode="numeric"
              defaultValue={String(settings.recursiveMaxRounds ?? 3)}
              onBlur={(e) => {
                const parsed = numberSettingValue('recursiveMaxRounds', e.currentTarget.value)
                if (!parsed.ok) {
                  setError(parsed.error)
                  return
                }
                void send(settingsPatchBody({ key: 'recursiveMaxRounds', value: parsed.value }))
              }}
            />
          </label>
        </div>
        <label className="block text-sm">
          Token cap per job
          <input
            key={String(settings.maxTokensPerJob)}
            className="mt-1 w-full hb-input"
            inputMode="numeric"
            data-testid="setting-maxTokensPerJob"
            placeholder="No cap"
            defaultValue={settings.maxTokensPerJob == null ? '' : String(settings.maxTokensPerJob)}
            onBlur={(e) => {
              const raw = e.currentTarget.value.trim()
              if (!raw || raw === String(settings.maxTokensPerJob ?? '')) return
              const n = Number(raw)
              if (!Number.isInteger(n) || n < 1) {
                setError('Token cap per job must be a whole number above 0')
                return
              }
              void send(settingsPatchBody({ key: 'maxTokensPerJob', value: n }))
            }}
          />
        </label>
        <div data-testid="toggle-codeQualityEnabled">
          <IosToggle
            checked={settings.codeQualityEnabled !== false}
            label="Code-quality check"
            hint="On: each build is checked for code quality before it counts as done."
            onChange={(value) =>
              void send(settingsPatchBody({ key: 'codeQualityEnabled', value }))
            }
          />
        </div>
        <details className="hb-disclosure" data-testid="setting-stageModels">
          <summary className="text-sm">
            Model per stage{stageModelCount ? ` (${stageModelCount} set)` : ''}
          </summary>
          <p className="text-xs text-mute break-words">
            Leave a stage on the Floor model unless it needs a different one.
          </p>
          <div className="hb-floor-stage-models">
            {FACTORY_STAGES.map((stage) => {
              const value = stageModels[stage] || ''
              const options = modelOptions.some((m) => m.id === value) || !value
                ? modelOptions
                : [...modelOptions, { id: value, displayName: value }]
              return (
                <label key={stage} className="block text-sm">
                  {stageTitle(stage)}
                  <select
                    className="mt-1 w-full hb-input"
                    value={value}
                    data-testid={`stage-model-${stage}`}
                    onChange={(e) =>
                      void send(
                        settingsPatchBody({
                          key: 'stageModels',
                          value: stageModelsPatch(stageModels, stage, e.target.value),
                        }),
                      )
                    }
                  >
                    <option value="">Floor model</option>
                    {options.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.displayName || m.id}
                      </option>
                    ))}
                  </select>
                </label>
              )
            })}
          </div>
        </details>
      </section>
      <div className="hb-floor-permissions">
        {GROUP_SECTIONS.map((section) => (
          <section key={section.id} id={section.id} tabIndex={-1}>
            <h3 className="hb-label">{section.title}</h3>
            <p className="text-xs text-mute break-words">{section.hint}</p>
            {SETTING_ROWS.filter((row) => row.group === section.group).map((row) => {
              const checked = boolOf(settings, row.key)
              const next = !checked
              const locked = phase1LimitLocked(row.key)
              const hold = !locked && settingChangeNeedsHold(floorIsDevcon1, row.key, next)
              const chip = scopeChip(row.key, floorIsDevcon1)
              return (
                <div key={row.key} data-testid={`toggle-${row.key}`} className="min-w-0">
                  <IosToggle
                    checked={locked ? false : checked}
                    disabled={locked || hold}
                    label={
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {row.label}
                        {chip ? <span className="hb-tag">{chip}</span> : null}
                      </span>
                    }
                    hint={locked ? PHASE1_LIMIT_NOTE : row.risk}
                    onChange={(value) => {
                      if (locked) return
                      if (row.key === 'autoMergeDevelopmentGrok' && value) {
                        setMergeConfirm(true)
                        return
                      }
                      if (settingChangeNeedsHold(floorIsDevcon1, row.key, value)) return
                      void send(settingsPatchBody({ key: row.key, value }))
                    }}
                  />
                  {hold ? (
                    <HoldButton
                      label={checked ? 'Hold to turn off' : 'Hold to turn on'}
                      holdLabel="hold…"
                      tone="warn"
                      className="mt-1 text-xs"
                      onConfirm={() =>
                        send(
                          settingsPatchBody({
                            key: row.key,
                            value: next,
                            confirmRestricted: true,
                          }),
                        )
                      }
                    />
                  ) : null}
                </div>
              )
            })}
          </section>
        ))}
      </div>
      <section id="floor-identity" tabIndex={-1} className="hb-floor-defaults">
        <h3 className="hb-label">Floor identity</h3>
        <p className="text-xs text-mute break-words">{identityHint}</p>
        <div data-testid="toggle-isDevcon1">
          <IosToggle
            checked={instanceLocked ? true : floorIsDevcon1}
            disabled={instanceLocked}
            label="DevCon1 Floor"
            hint={defaultsBlurb(instanceLocked ? true : floorIsDevcon1, instanceLocked)}
            onChange={(next) => {
              const flag = devcon1FlagChange(instanceLocked, next)
              if (!flag.ok) {
                setError(flag.error)
                return
              }
              void send(settingsPatchBody({ key: 'isDevcon1', value: flag.isDevcon1 }))
            }}
          />
        </div>
        <p className="text-xs text-mute break-words">
          {cap
            ? `${cap.text}. Crossing it does not block the Floor or prevent changes.`
            : 'No spend cap shown.'}
        </p>
        <dl className="hb-floor-readonly text-xs" data-testid="floor-identity-readonly">
          <dt>Environments</dt>
          <dd data-testid="setting-environmentScope">{scope}</dd>
          <dt>Final proving caps</dt>
          <dd data-testid="setting-phase5Caps">
            spend {describeSettingValue(settings.phase5SpendCap)} · runs{' '}
            {describeSettingValue(settings.phase5RunCap)}
          </dd>
          <dt>Stage weights</dt>
          <dd data-testid="setting-stageWeights" className="break-words">
            {settings.stageWeights && typeof settings.stageWeights === 'object'
              ? Object.entries(settings.stageWeights as Record<string, unknown>)
                  .map(([stage, w]) => `${stageTitle(stage)} ${String(w)}`)
                  .join(' · ')
              : 'default'}
          </dd>
        </dl>
      </section>
      <AccessibleDialog
        open={mergeConfirm}
        confirm
        onClose={() => setMergeConfirm(false)}
        title="Enable auto-merge to development_grok?"
        label="Confirm auto-merge to development_grok"
      >
        <p className="text-sm break-words">
          This lets the Floor merge to development_grok without a new ask. Turning it off later does
          not need this confirm. The default stays off on a DevCon1 Floor.
        </p>
        <div className="flex gap-2 flex-wrap">
          <button
            type="button"
            className="hb-btn"
            data-dialog-cancel
            onClick={() => setMergeConfirm(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            onClick={() => {
              setMergeConfirm(false)
              void send(
                settingsPatchBody({
                  key: 'autoMergeDevelopmentGrok',
                  value: true,
                  confirmAutoMergeDevelopmentGrok: true,
                }),
              )
            }}
          >
            Confirm enable
          </button>
        </div>
      </AccessibleDialog>
    </div>
  )

  if (!open) return null
  if (presentation === 'sheet') {
    return (
      <AccessibleDialog
        open={open}
        onClose={onClose}
        title="Floor settings"
        label="Floor settings"
        panelClassName="w-full max-w-lg hb-surface hb-preferences-sheet"
      >
        {body}
      </AccessibleDialog>
    )
  }
  return (
    <div
      ref={popover}
      className="hb-factory-settings-pop hb-surface"
      role="region"
      tabIndex={-1}
      aria-labelledby="floor-settings-title"
    >
      {body}
    </div>
  )
}
