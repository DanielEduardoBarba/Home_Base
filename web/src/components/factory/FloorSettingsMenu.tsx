'use client'

import { useEffect, useRef, useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import { HoldButton } from '../HoldButton'
import { IosToggle } from '../IosToggle'
import { SectionJump } from '../SectionJump'
import { ConsoleIcon } from '../ConsoleIcon'
import { fetchCursorModels, type FactorySettings, type FactorySpendCap } from '../../lib/factoryApi'
import { defaultsBlurb } from '../../lib/factoryView'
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
  type SettingGroup,
} from '../../lib/factoryProgress'

const GROUPS: SettingGroup[] = [
  'Autonomy',
  'Accounts and secrets',
  'Merge and release',
  'Approvals',
]
const SECTIONS = [
  { id: 'floor-defaults', name: 'Floor defaults' },
  ...GROUPS.map((name, i) => ({
    id: `floor-permissions-${i}`,
    name,
  })),
]

function boolOf(settings: FactorySettings, key: string): boolean {
  return settings[key] === true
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

  const body = (
    <div className="hb-floor-preferences">
      <div className="hb-preferences-bar">
        {panel && (
          <h2 id="floor-settings-title" className="hb-dialog-title mr-auto">
            Floor settings
          </h2>
        )}
        <SectionJump label="Sections" sections={SECTIONS} scrollPane={popover} />
        <button type="button" className="hb-btn hb-btn-sm" onClick={onClose}>
          <ConsoleIcon name="close" /> Close
        </button>
        {error && (
          <p className="hb-state-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <section id="floor-defaults" tabIndex={-1} className="hb-floor-defaults">
        <h3 className="hb-label">Floor defaults</h3>
        <p className="text-xs text-mute break-words">
          Only a human can change these settings. Changes save to this Floor.
        </p>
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
        <p className="text-xs text-mute break-words">
          {cap
            ? `${cap.text}. Crossing it does not block the Floor or prevent changes.`
            : 'No spend cap shown.'}
        </p>
      </section>
      <div className="hb-floor-permissions">
        {GROUPS.map((group, index) => (
          <section key={group} id={`floor-permissions-${index}`} tabIndex={-1}>
            <h3 className="hb-label">{group}</h3>
            {SETTING_ROWS.filter((row) => row.group === group).map((row) => {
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
