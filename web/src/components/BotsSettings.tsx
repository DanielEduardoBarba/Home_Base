'use client'

import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import type { BotLevelMeta, BotsSettings as BotsSettingsDto, CursorModel } from '../lib/types'

/** Shown until the server's own level descriptions arrive (same wording). */
const FALLBACK_COLLAB: BotLevelMeta[] = [
  { level: 1, name: 'Solo', hint: 'Only the bot you address answers. No bot-to-bot messages.' },
  { level: 2, name: 'Handoffs', hint: 'Bots can hand work to each other by @mention or direct message.' },
  {
    level: 3,
    name: 'Team',
    hint: 'Handoffs, plus a teammate reviews finished work and the requester follows up.',
  },
  {
    level: 4,
    name: 'Crew',
    hint: 'Also lets uninvolved teammates weigh in and has the lead wrap up for you.',
  },
  {
    level: 5,
    name: 'Full crew',
    hint: 'Everything, with extra review and follow-up rounds until the work is actually done.',
  },
]

const FALLBACK_DEPTH: BotLevelMeta[] = [
  { level: 1, name: 'Quick', hint: 'Direct answers, minimal checking.' },
  { level: 2, name: 'Careful', hint: 'On real work: restates the goal and re-reads its own result.' },
  { level: 3, name: 'Thorough', hint: 'Plans multi-step work and backs claims with evidence.' },
  {
    level: 4,
    name: 'Rigorous',
    hint: 'Weighs alternatives, anticipates what you need next, self-critiques before replying.',
  },
  {
    level: 5,
    name: 'Exhaustive',
    hint: 'All of the above, highest model effort, and a separate double-check pass after real work.',
  },
]

function LevelDial({
  id,
  title,
  blurb,
  levels,
  value,
  onChange,
}: {
  id: string
  title: string
  blurb: string
  levels: BotLevelMeta[]
  value: number
  onChange: (level: number) => void
}) {
  const max = levels.length
  const current = levels.find((l) => l.level === value) || levels[levels.length - 1]!
  return (
    <section className="hb-surface p-3.5 space-y-2.5" data-testid={`bots-level-${id}`}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="hb-label">{title}</h2>
        <span className="text-xs text-mute tabular-nums">
          {value}/{max}
          {value === max ? ' · max' : ''}
        </span>
      </div>
      <p className="text-xs text-mute leading-relaxed">{blurb}</p>
      <input
        id={`bots-level-${id}`}
        type="range"
        className="hb-bots-level-range w-full"
        min={1}
        max={max}
        step={1}
        value={value}
        aria-label={title}
        aria-valuetext={`${current.name} — ${current.hint}`}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <div className="hb-bots-level-ticks" aria-hidden>
        {levels.map((l) => (
          <button
            key={l.level}
            type="button"
            tabIndex={-1}
            className={l.level === value ? 'is-on' : undefined}
            onClick={() => onChange(l.level)}
          >
            {l.name}
          </button>
        ))}
      </div>
      <p className="text-sm leading-snug">
        <strong>{current.name}.</strong> <span className="text-mute">{current.hint}</span>
      </p>
    </section>
  )
}

/**
 * Settings → Bots: the default model plus two independent dials — how much
 * bots work together, and how hard each one thinks. Both default to 3
 * (Team / Thorough); max stays 5. Lowering either one trades thoroughness for
 * less AI usage.
 */
export const VERIFY_FROM_DEPTH3_LABEL =
  'Double-check finished work from depth 3 up (normally only at depth 5). Each substantive turn gets one more pass, so it uses more AI.'

export function BotsSettings({ onSaved }: { onSaved?: (settings: BotsSettingsDto) => void } = {}) {
  const [saved, setSavedState] = useState<BotsSettingsDto | null>(null)
  const [defaultModel, setDefaultModel] = useState('auto')
  const [collabLevel, setCollabLevel] = useState(3)
  const [reasoningDepth, setReasoningDepth] = useState(3)
  const [models, setModels] = useState<CursorModel[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [msg, setMsg] = useState('')

  function setSaved(r: BotsSettingsDto) {
    setSavedState(r)
    onSaved?.(r)
  }

  useEffect(() => {
    void api
      .botsSettings()
      .then((r) => {
        setSavedState(r)
        setDefaultModel(r.defaultModel || 'auto')
        setCollabLevel(r.collabLevel || 3)
        setReasoningDepth(r.reasoningDepth || 3)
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

  const collabLevels = saved?.levels?.collab?.length ? saved.levels.collab : FALLBACK_COLLAB
  const depthLevels = saved?.levels?.depth?.length ? saved.levels.depth : FALLBACK_DEPTH

  /** Dials save as you move them — there is nothing to forget to confirm. */
  async function saveLevels(patch: { collabLevel?: number; reasoningDepth?: number }) {
    setErr('')
    setMsg('')
    try {
      const r = await api.botsSettingsPatch(patch)
      setSaved(r)
      setCollabLevel(r.collabLevel)
      setReasoningDepth(r.reasoningDepth)
      setMsg('Saved. Applies from the next message each bot handles.')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
      // Put the dial back where the server still has it.
      if (saved) {
        setCollabLevel(saved.collabLevel)
        setReasoningDepth(saved.reasoningDepth)
      }
    }
  }

  async function saveModel() {
    setBusy(true)
    setErr('')
    setMsg('')
    try {
      const r = await api.botsSettingsPatch({ defaultModel: defaultModel || 'auto' })
      setSaved(r)
      setDefaultModel(r.defaultModel)
      setMsg('Saved. Bots without their own model use this one.')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const modelDirty = defaultModel !== (saved?.defaultModel || 'auto')
  const atMax = collabLevel === collabLevels.length && reasoningDepth === depthLevels.length

  return (
    <div className="space-y-4" data-testid="bots-settings">
      <p className="text-xs text-mute leading-relaxed">
        Two separate dials shape how your bots behave. Both default to 3 (Team / Thorough); you can
        raise them up to 5. Bot work runs on your own AI provider rather than a metered bot
        allowance. Turn either one down to spend less — they are independent, and only you can
        change them (a bot cannot).
      </p>

      <LevelDial
        id="collab"
        title="Collaboration"
        blurb="How much bots work with each other: handing off, weighing in, reviewing each other's work, wrapping up, and following up. Higher means more bot turns per request."
        levels={collabLevels}
        value={collabLevel}
        onChange={(level) => {
          setCollabLevel(level)
          void saveLevels({ collabLevel: level })
        }}
      />

      <LevelDial
        id="depth"
        title="Reasoning depth"
        blurb="How rigorous each bot is on real work: planning, checking against evidence, weighing alternatives, and the model's own effort setting. Simple questions get a short, direct answer at every level. Higher means slower, more careful work."
        levels={depthLevels}
        value={reasoningDepth}
        onChange={(level) => {
          setReasoningDepth(level)
          void saveLevels({ reasoningDepth: level })
        }}
      />

      <label className="hb-bots-verify3 flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={saved?.verifyFromDepth3 === true}
          disabled={!saved}
          onChange={(e) => {
            const on = e.target.checked
            setErr('')
            void api
              .botsSettingsPatch({ verifyFromDepth3: on })
              .then((r) => {
                setSaved(r)
                setMsg('Saved. Applies from the next message each bot handles.')
              })
              .catch((er) => setErr(er instanceof Error ? er.message : String(er)))
          }}
        />
        <span>
          {VERIFY_FROM_DEPTH3_LABEL}
        </span>
      </label>

      {!atMax ? (
        <button
          type="button"
          className="hb-btn hb-btn-ghost"
          onClick={() => {
            setCollabLevel(collabLevels.length)
            setReasoningDepth(depthLevels.length)
            void saveLevels({
              collabLevel: collabLevels.length,
              reasoningDepth: depthLevels.length,
            })
          }}
        >
          Reset both to max
        </button>
      ) : null}

      <section className="hb-surface p-3.5 space-y-3">
        <h2 className="hb-label">Default model</h2>
        <p className="text-xs text-mute leading-relaxed">
          Used by any bot that has no model of its own (set per bot under Customize). Reasoning
          depth raises the model&apos;s effort setting when the model offers one; Auto picks for you.
        </p>
        <label className="block text-xs text-mute space-y-1">
          Model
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
          disabled={busy || !modelDirty}
          onClick={() => void saveModel()}
        >
          Save model
        </button>
      </section>

      {msg ? (
        <p className="text-xs text-accent" role="status">
          {msg}
        </p>
      ) : null}
      {err ? (
        <p className="text-xs text-danger" role="alert">
          {err}
        </p>
      ) : null}
    </div>
  )
}
