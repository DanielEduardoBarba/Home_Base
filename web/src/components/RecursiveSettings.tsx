'use client'

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import type { CursorModel, Project, RecursiveSettingsDto } from '../lib/types'

const EVIDENCE: Array<{ id: string; label: string }> = [
  { id: 'tests', label: 'Run tests' },
  { id: 'build', label: 'Run the build' },
  { id: 'lint', label: 'Run lint' },
  { id: 'typecheck', label: 'Run the type check' },
  { id: 'diff', label: 'Read the git diff' },
  { id: 'screenshot', label: 'Screenshots (not built yet — has no effect)' },
]

function Switch({
  checked,
  onChange,
  title,
  hint,
}: {
  checked: boolean
  onChange: (v: boolean) => void
  title: string
  hint?: ReactNode
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="w-full flex items-center justify-between gap-3 text-left rounded-xl border border-line bg-panel-2/60 px-3 py-2.5"
    >
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{title}</span>
        {hint ? <span className="block text-xs text-mute mt-0.5 leading-snug">{hint}</span> : null}
      </span>
      <span className={`hb-switch shrink-0 ${checked ? 'hb-switch--on' : ''}`} aria-hidden>
        <span className="hb-switch-knob" />
      </span>
    </button>
  )
}

const FIELD = 'w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2 text-sm'

const lines = (v: string) =>
  v
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

/** Settings > Recursive. Applies to the NEXT job; MCP params still override these per job. */
export function RecursiveSettings() {
  const [s, setS] = useState<RecursiveSettingsDto | null>(null)
  const [saved, setSaved] = useState<RecursiveSettingsDto | null>(null)
  const [models, setModels] = useState<CursorModel[]>([])
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('')
  const [defaultText, setDefaultText] = useState('')
  const [projectText, setProjectText] = useState('')
  const [budgetMin, setBudgetMin] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')

  function adopt(next: RecursiveSettingsDto) {
    setS(next)
    setSaved(next)
    setDefaultText(next.profile.default.join('\n'))
    setBudgetMin(next.jobBudget.ms ? String(Math.round(next.jobBudget.ms / 6000) / 10) : '')
  }

  useEffect(() => {
    void api.recursiveSettings().then((r) => adopt(r.settings)).catch((e) => setErr(e instanceof Error ? e.message : String(e)))
    void api.cursorModels().then((r) => setModels(r.models || [])).catch(() => {})
    void api.projects().then((r) => setProjects(r.projects || [])).catch(() => {})
  }, [])

  useEffect(() => {
    if (!s || !projectId) return
    setProjectText((s.profile.projects[projectId] ?? s.profile.default).join('\n'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  const hasOverride = !!(s && projectId && s.profile.projects[projectId])

  const modelOptions = useMemo(() => [{ id: 'auto', displayName: 'Auto' }, ...models.filter((m) => m.id !== 'auto')], [models])

  if (!s) return <p className="text-sm text-mute">{err || 'Loading…'}</p>

  const patch = (p: Partial<RecursiveSettingsDto>) => {
    setS({ ...s, ...p })
    setMsg('')
  }
  const dirty = JSON.stringify(s) !== JSON.stringify(saved) || defaultText !== (saved?.profile.default || []).join('\n')

  async function save() {
    if (!s) return
    setBusy(true)
    setErr('')
    setMsg('')
    try {
      const minutes = budgetMin.trim() ? Number(budgetMin) : null
      if (minutes != null && !(minutes > 0)) throw new Error('Job budget must be a number of minutes above 0 (or empty for automatic)')
      const profile = { ...s.profile, default: lines(defaultText) }
      const res = await api.saveRecursiveSettings({
        ...s,
        profile,
        jobBudget: minutes != null ? { ms: Math.round(minutes * 60_000) } : {},
      })
      adopt(res.settings)
      setMsg('Saved. Applies to the next Recursive job.')
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  function setProjectProfile(v: string[] | null) {
    if (!s || !projectId) return
    const projects = { ...s.profile.projects }
    if (v == null) delete projects[projectId]
    else projects[projectId] = v
    patch({ profile: { ...s.profile, projects } })
  }

  const modelSelect = (value: string, onChange: (v: string) => void, label: string) => (
    <select className="hb-select w-full py-2 text-sm" value={value} aria-label={label} onChange={(e) => onChange(e.target.value)}>
      {!modelOptions.some((m) => m.id === value) && <option value={value}>{value}</option>}
      {modelOptions.map((m) => (
        <option key={m.id} value={m.id}>
          {m.displayName}
        </option>
      ))}
    </select>
  )

  return (
    <div className="space-y-4" data-testid="recursive-settings">
      <p className="text-xs text-mute leading-relaxed">
        Recursive is a toggle on top of Agent / Ask / Plan / Debug: checklist + read-only checker + fix rounds.
        Changes here apply to the <b>next</b> job; a job started over MCP can still override most of them. The
        checker’s read-only guard is always on.
      </p>

      <section className="hb-surface p-3.5 space-y-3">
        <h2 className="hb-label">Models</h2>
        <label className="block text-xs text-mute space-y-1">
          Checklist writer
          {modelSelect(s.checklistModel, (v) => patch({ checklistModel: v }), 'Checklist model')}
        </label>
        <label className="block text-xs text-mute space-y-1">
          Reviewer
          {modelSelect(s.reviewerModel, (v) => patch({ reviewerModel: v }), 'Reviewer model')}
        </label>
        <Switch
          checked={s.preferDifferentModel}
          onChange={(v) => patch({ preferDifferentModel: v })}
          title="Prefer a different model for the reviewer"
          hint="Used when the reviewer is Auto. Falls back to the worker’s model (and says so) if no other model is available."
        />
      </section>

      <section className="hb-surface p-3.5 space-y-3">
        <h2 className="hb-label">Limits</h2>
        <label className="block text-xs text-mute space-y-1">
          Max rounds
          <select
            className="hb-select w-full py-2 text-sm"
            value={s.maxRounds}
            aria-label="Max rounds"
            onChange={(e) => patch({ maxRounds: Number(e.target.value) })}
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n}
                {n === 3 ? ' (default)' : ''}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-mute space-y-1">
          Job budget (minutes, empty = automatic: 3× the first agent run, at least 2 min)
          <input
            className={FIELD}
            inputMode="decimal"
            placeholder="automatic"
            value={budgetMin}
            aria-label="Job budget minutes"
            onChange={(e) => {
              setBudgetMin(e.target.value)
              setMsg('')
            }}
          />
        </label>
        <Switch
          checked={s.stuckRule}
          onChange={(v) => patch({ stuckRule: v })}
          title="Stop when stuck"
          hint="If the same check fails twice in a row, stop and ask you instead of looping."
        />
        <label className="block text-xs text-mute space-y-1">
          Strictness
          <select
            className="hb-select w-full py-2 text-sm"
            value={s.strictness}
            aria-label="Strictness"
            onChange={(e) => patch({ strictness: e.target.value as RecursiveSettingsDto['strictness'] })}
          >
            <option value="lenient">Lenient — checks that cannot be verified do not block “done”</option>
            <option value="normal">Normal</option>
            <option value="strict">Strict — anything unverified is not done</option>
          </select>
        </label>
      </section>

      <section className="hb-surface p-3.5 space-y-3">
        <h2 className="hb-label">Checklist</h2>
        <Switch
          checked={s.requireChecklistApproval}
          onChange={(v) => patch({ requireChecklistApproval: v })}
          title="Review the checklist before the run"
          hint="Default for new prompts. The job waits for you to approve (or edit) the checklist, then locks it."
        />
        <label className="block text-xs text-mute space-y-1">
          Wait for approval at most (hours). After that the job stops as “needs you” and nothing runs.
          <input
            className={FIELD}
            inputMode="decimal"
            value={String(s.checklistApprovalTimeoutHours)}
            aria-label="Approval timeout hours"
            onChange={(e) => patch({ checklistApprovalTimeoutHours: Number(e.target.value) || 0 })}
          />
        </label>
        <Switch
          checked={s.defaultForNewChats}
          onChange={(v) => patch({ defaultForNewChats: v })}
          title="Turn Recursive on for new chats"
          hint="Enables the Recursive cross-check toggle by default on a fresh browser; Agent/Ask/Plan/Debug stay selectable underneath."
        />
      </section>

      <section className="hb-surface p-3.5 space-y-2">
        <h2 className="hb-label">How the checker may verify</h2>
        {EVIDENCE.map((e) => (
          <label key={e.id} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={s.evidence[e.id] !== false}
              onChange={(ev) => patch({ evidence: { ...s.evidence, [e.id]: ev.target.checked } })}
            />
            {e.label}
          </label>
        ))}
      </section>

      <section className="hb-surface p-3.5 space-y-3">
        <h2 className="hb-label">What Dan checks</h2>
        <p className="text-xs text-mute leading-relaxed">
          One check per line. These are added to every checklist (max 8 items in total). A project can have its own list;
          otherwise the default list applies.
        </p>
        <label className="block text-xs text-mute space-y-1">
          Default list
          <textarea
            className={`${FIELD} resize-y`}
            rows={4}
            value={defaultText}
            aria-label="Default profile checks"
            onChange={(e) => {
              setDefaultText(e.target.value)
              setMsg('')
            }}
          />
        </label>
        <label className="block text-xs text-mute space-y-1">
          Per-project override
          <select
            className="hb-select w-full py-2 text-sm"
            value={projectId}
            aria-label="Project for override"
            onChange={(e) => setProjectId(e.target.value)}
          >
            <option value="">Choose a project…</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {s.profile.projects[p.id] ? ' · custom' : ''}
              </option>
            ))}
          </select>
        </label>
        {projectId && (
          <div className="space-y-2">
            <textarea
              className={`${FIELD} resize-y`}
              rows={4}
              value={projectText}
              aria-label="Project profile checks"
              onChange={(e) => {
                setProjectText(e.target.value)
                setProjectProfile(lines(e.target.value))
              }}
            />
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-mute">
                {hasOverride ? 'This project uses its own list.' : 'This project uses the default list (edit to override).'}
              </span>
              {hasOverride && (
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost !min-h-8 text-xs"
                  onClick={() => {
                    setProjectProfile(null)
                    setProjectText(lines(defaultText).join('\n'))
                  }}
                >
                  Use default list
                </button>
              )}
            </div>
          </div>
        )}
        <Switch
          checked={s.suggestChecksFromFollowUps}
          onChange={(v) => patch({ suggestChecksFromFollowUps: v })}
          title="Suggest checks from past follow-ups"
          hint="Off by default. Saved for a later version — nothing reads your past chats yet."
        />
      </section>

      {err && <p className="text-xs text-danger">{err}</p>}
      {msg && <p className="text-xs text-ok">{msg}</p>}
      <button type="button" className="hb-btn hb-btn-primary w-full !min-h-10 text-sm" disabled={busy || !dirty} onClick={() => void save()}>
        {busy ? 'Saving…' : dirty ? 'Save' : 'Saved'}
      </button>
    </div>
  )
}
