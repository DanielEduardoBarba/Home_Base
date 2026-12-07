'use client'

import { useEffect, useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import { HoldButton } from '../HoldButton'
import { IosToggle } from '../IosToggle'
import { useAccessibleDialog } from '../../lib/useAccessibleDialog'
import { fetchCursorModels, type FactorySettings, type FactorySpendCap } from '../../lib/factoryApi'
import { defaultsBlurb } from '../../lib/factoryView'
import {
  SETTING_ROWS,
  devcon1FlagChange,
  numberSettingValue,
  scopeChip,
  settingChangeNeedsHold,
  settingsPatchBody,
  spendCapDisplay,
  type SettingGroup,
} from '../../lib/factoryProgress'

const GROUPS: SettingGroup[] = ['Autonomy', 'Accounts and secrets', 'Merge and release', 'Approvals']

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
  const popover = open && presentation === 'popover'
  const { ref: popRef, dialogProps } = useAccessibleDialog<HTMLDivElement>({
    open: popover,
    onClose,
    label: 'Floor settings',
  })

  useEffect(() => {
    if (!popover) return
    const onDown = (event: MouseEvent) => {
      const node = popRef.current
      const target = event.target
      if (!(target instanceof Node)) return
      if (node?.contains(target)) return
      if (target instanceof Element && target.closest('[data-testid="floor-settings-open"]')) return
      onClose()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [popover, onClose, popRef])
  const [retries, setRetries] = useState(String(settings.auditorRetries ?? 2))
  const [rounds, setRounds] = useState(String(settings.recursiveMaxRounds ?? 3))
  const cap = spendCapDisplay(spendCap, spendTokens)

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
    <div className="space-y-3 min-w-0">
      <p className="text-xs text-mute break-words">
        Only a human session can change these. Values come from the server.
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
      <label className="block text-sm">
        Auditor retries (0–10)
        <input
          className="mt-1 w-full hb-input"
          inputMode="numeric"
          value={retries}
          onChange={(e) => setRetries(e.target.value)}
          onBlur={() => {
            const parsed = numberSettingValue('auditorRetries', retries)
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
          className="mt-1 w-full hb-input"
          inputMode="numeric"
          value={rounds}
          onChange={(e) => setRounds(e.target.value)}
          onBlur={() => {
            const parsed = numberSettingValue('recursiveMaxRounds', rounds)
            if (!parsed.ok) {
              setError(parsed.error)
              return
            }
            void send(settingsPatchBody({ key: 'recursiveMaxRounds', value: parsed.value }))
          }}
        />
      </label>
      {GROUPS.map((group) => (
        <section key={group} className="space-y-1">
          <h3 className="text-xs font-medium uppercase tracking-wide text-mute">{group}</h3>
          {SETTING_ROWS.filter((row) => row.group === group).map((row) => {
            const checked = boolOf(settings, row.key)
            const next = !checked
            const hold = settingChangeNeedsHold(floorIsDevcon1, row.key, next)
            const chip = scopeChip(row.key, floorIsDevcon1)
            return (
              <div key={row.key} data-testid={`toggle-${row.key}`} className="min-w-0">
                <IosToggle
                  checked={checked}
                  disabled={hold}
                  label={
                    <span className="inline-flex flex-wrap items-center gap-1">
                      {row.label}
                      {chip ? (
                        <span className="text-[10px] uppercase tracking-wide text-mute">{chip}</span>
                      ) : null}
                    </span>
                  }
                  hint={row.risk}
                  onChange={(value) => {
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
      <p className="text-xs text-mute break-words">
        {cap ? cap.text : 'No spend cap shown.'} Crossing a shown figure does not block the Floor or refuse a
        change.
      </p>
      {error ? (
        <p className="text-sm text-danger break-words" role="alert">
          {error}
        </p>
      ) : null}
      <button type="button" className="hb-btn text-sm" onClick={onClose}>
        Close
      </button>
      <AccessibleDialog
        open={mergeConfirm}
        onClose={() => setMergeConfirm(false)}
        title="Enable auto-merge to development_grok?"
        label="Confirm auto-merge to development_grok"
      >
        <p className="text-sm break-words">
          This lets the Floor merge to development_grok without a new ask. Turning it off later does not need
          this confirm. The default stays off on a DevCon1 Floor.
        </p>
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
        panelClassName="w-full max-w-md hb-surface p-4 shadow-xl max-h-[min(32rem,85vh)] overflow-y-auto"
      >
        {body}
      </AccessibleDialog>
    )
  }
  return (
    <div ref={popRef} className="hb-factory-settings-pop hb-surface p-3 shadow-xl" {...dialogProps}>
      <h2 className="font-semibold text-sm mb-2">Floor settings</h2>
      {body}
    </div>
  )
}
