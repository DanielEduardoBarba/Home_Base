'use client'

import { useCallback, useEffect, useState } from 'react'
import { api, type CloudAgentRow, type CloudAgentSettings } from '../lib/api'
import { IconBtn } from './IconBtn'
import { CLOUD_AGENTS_CSS } from './cloudAgentsLayout'

type Props = { onHome: () => void }

function when(ms: number): string {
  if (!ms) return ''
  try {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
  } catch {
    return ''
  }
}

export function CloudAgentsTab({ onHome }: Props) {
  const [agents, setAgents] = useState<CloudAgentRow[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<CloudAgentRow | null>(null)
  const [log, setLog] = useState('')
  const [pane, setPane] = useState<'list' | 'detail'>('list')
  const [launchOpen, setLaunchOpen] = useState(false)
  const [error, setError] = useState('')
  const [provider, setProvider] = useState<string | null>(null)
  const [form, setForm] = useState({
    repoUrl: '',
    startingRef: '',
    prompt: '',
    model: '',
    name: '',
    autoCreatePR: false,
  })

  const loadList = useCallback(async () => {
    const settings = await api.cloudAgentSettings()
    setProvider(settings.aiProvider || 'cursor')
    if ((settings.aiProvider || 'cursor') !== 'cursor') return
    const list = await api.cloudAgents()
    setAgents(list.agents || [])
  }, [])

  useEffect(() => {
    let cancel = false
    loadList().catch((e: unknown) => {
      if (!cancel) setError(e instanceof Error ? e.message : 'Could not load Cloud Agents')
    })
    return () => {
      cancel = true
    }
  }, [loadList])

  useEffect(() => {
    if (provider && provider !== 'cursor') onHome()
  }, [provider, onHome])

  async function openAgent(id: string) {
    setSelectedId(id)
    setPane('detail')
    setError('')
    try {
      const [row, logBody] = await Promise.all([api.cloudAgent(id), api.cloudAgentLog(id)])
      setDetail(row)
      setLog([logBody.result, logBody.snapshot].filter(Boolean).join('\n'))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open that agent')
    }
  }

  async function launch() {
    setError('')
    try {
      await api.cloudAgentLaunch({
        repoUrl: form.repoUrl.trim(),
        startingRef: form.startingRef.trim(),
        prompt: form.prompt,
        model: form.model.trim() || undefined,
        name: form.name.trim() || undefined,
        autoCreatePR: form.autoCreatePR,
      })
      setLaunchOpen(false)
      setForm({ repoUrl: '', startingRef: '', prompt: '', model: '', name: '', autoCreatePR: false })
      await loadList()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Launch failed')
    }
  }

  async function followUp() {
    if (!detail?.homebase) return
    const prompt = window.prompt('Follow-up prompt') || ''
    if (!prompt.trim()) return
    setError('')
    try {
      await api.cloudAgentFollowup(detail.id, prompt.trim())
      await openAgent(detail.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Follow-up failed')
    }
  }

  async function cancelRun() {
    if (!detail?.homebase) return
    setError('')
    try {
      await api.cloudAgentCancel(detail.id)
      await openAgent(detail.id)
      await loadList()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Cancel failed')
    }
  }

  const shown = detail && detail.id === selectedId ? detail : agents.find((a) => a.id === selectedId) || null

  return (
    <div className="hb-ca h-full" data-pane={pane} data-testid="cloud-agents">
      <style>{CLOUD_AGENTS_CSS}</style>
      <div className="hb-ca-list" data-testid="ca-list">
        <header className="flex items-center gap-2 px-3 pt-3 pb-2">
          <button type="button" className="hb-btn hb-btn-ghost text-sm !min-h-9 !px-2" onClick={onHome}>
            ← Home
          </button>
          <h1 className="font-display text-xl font-extrabold tracking-tight">Cloud Agents</h1>
        </header>
        {error ? <p className="px-3 text-sm text-warn">{error}</p> : null}
        <ul className="px-2 pb-24">
          {agents.map((agent) => (
            <li key={agent.id}>
              <button
                type="button"
                className="w-full text-left rounded-xl px-3 py-3 mb-1 hover:bg-white/5"
                data-testid={`ca-row-${agent.id}`}
                onClick={() => void openAgent(agent.id)}
              >
                <span className="block font-semibold">
                  {agent.name || agent.id}
                  {agent.archived || agent.status === 'ARCHIVED' ? (
                    <span className="hb-ca-arch" data-testid={`ca-archived-${agent.id}`}>
                      Archived
                    </span>
                  ) : null}
                </span>
                <span className="block text-sm text-mute" data-testid={`ca-status-${agent.id}`}>
                  {agent.statusLabel || agent.status}
                </span>
                <span className="block text-xs text-mute truncate">{agent.repoUrl}</span>
                <span className="block text-xs text-mute">{agent.runtime}</span>
              </button>
            </li>
          ))}
          {!agents.length ? <li className="px-3 text-sm text-mute">No cloud agents yet.</li> : null}
        </ul>
      </div>
      <section className="hb-ca-detail px-4 py-3" data-testid="ca-detail">
        <button
          type="button"
          className="hb-ca-back hb-btn hb-btn-ghost text-sm !min-h-9 !px-2 mb-2"
          data-testid="ca-back"
          onClick={() => setPane('list')}
        >
          Back
        </button>
        {shown ? (
          <div className="space-y-2 text-sm">
            <h2 className="font-display text-2xl font-extrabold">{shown.name || shown.id}</h2>
            <p data-testid="ca-repo">Repo {shown.repoUrl || '—'}</p>
            <p data-testid="ca-start">Start {shown.startingRef || '—'}</p>
            <p data-testid="ca-branch">Branch {shown.branch || '—'}</p>
            <p data-testid="ca-status-detail">
              Status {shown.statusLabel || shown.status}
              {shown.archived || shown.status === 'ARCHIVED' ? ' · Archived' : ''}
            </p>
            <p data-testid="ca-model">Model {shown.model || '—'}</p>
            <p>Started {when(shown.createdAt)}</p>
            <p data-testid="ca-runtime">Runtime {shown.runtime || '—'}</p>
            {shown.prUrl ? (
              <a data-testid="ca-pr" href={shown.prUrl} target="_blank" rel="noreferrer">
                {shown.prUrl}
              </a>
            ) : (
              <p>No pull request</p>
            )}
            <h3 className="font-semibold pt-2">Prompt</h3>
            <p data-testid="ca-prompt">{shown.prompt || '—'}</p>
            <h3 className="font-semibold">Log</h3>
            <pre className="hb-ca-log text-xs" data-testid="ca-log">
              {log || shown.result || '—'}
            </pre>
            {shown.homebase ? (
              <div className="flex gap-2 pt-2">
                <button type="button" className="hb-btn hb-btn-ghost text-sm" onClick={() => void followUp()}>
                  Follow up
                </button>
                <button type="button" className="hb-btn hb-btn-ghost text-sm" onClick={() => void cancelRun()}>
                  Cancel
                </button>
              </div>
            ) : (
              <p className="text-mute">Read only. Home Base did not launch this agent.</p>
            )}
          </div>
        ) : (
          <p className="text-mute text-sm">Select an agent.</p>
        )}
      </section>
      <IconBtn label="Launch" className="hb-ca-launch" data-testid="ca-launch" onClick={() => setLaunchOpen(true)} />
      {launchOpen ? (
        <div className="fixed inset-0 z-20 bg-black/50 flex items-end md:items-center justify-center p-3">
          <form
            className="hb-surface w-full max-w-md rounded-2xl p-4 space-y-2"
            onSubmit={(e) => {
              e.preventDefault()
              void launch()
            }}
          >
            <h2 className="font-semibold">Launch</h2>
            <input className="hb-input w-full" placeholder="Repository URL" value={form.repoUrl} onChange={(e) => setForm({ ...form, repoUrl: e.target.value })} />
            <input className="hb-input w-full" placeholder="Starting ref" value={form.startingRef} onChange={(e) => setForm({ ...form, startingRef: e.target.value })} />
            <textarea className="hb-input w-full min-h-24" placeholder="Prompt" value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} />
            <input className="hb-input w-full" placeholder="Model (optional)" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
            <input className="hb-input w-full" placeholder="Name (optional)" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.autoCreatePR} onChange={(e) => setForm({ ...form, autoCreatePR: e.target.checked })} />
              Open a pull request when the start ref is not protected
            </label>
            <div className="flex gap-2 justify-end">
              <button type="button" className="hb-btn hb-btn-ghost" onClick={() => setLaunchOpen(false)}>
                Close
              </button>
              <button type="submit" className="hb-btn">
                Launch
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  )
}

export function CloudAgentsSettings() {
  const [settings, setSettings] = useState<CloudAgentSettings | null>(null)
  const [allow, setAllow] = useState('')
  const [extras, setExtras] = useState('')
  const [maxConcurrent, setMaxConcurrent] = useState('0')
  const [maxPerDay, setMaxPerDay] = useState('0')
  const [provider, setProvider] = useState('cursor')
  const [msg, setMsg] = useState('')

  useEffect(() => {
    let cancel = false
    api.cloudAgentSettings().then((s) => {
      if (cancel) return
      setSettings(s)
      setAllow((s.repoAllowlist || []).join('\n'))
      setExtras((s.protectedExtras || []).join('\n'))
      setMaxConcurrent(String(s.maxConcurrent ?? 0))
      setMaxPerDay(String(s.maxPerDay ?? 0))
      setProvider(s.aiProvider || 'cursor')
    }).catch((e: unknown) => {
      if (!cancel) setMsg(e instanceof Error ? e.message : 'Could not load settings')
    })
    return () => {
      cancel = true
    }
  }, [])

  async function save() {
    setMsg('')
    try {
      const next = await api.cloudAgentSettingsPut({
        maxConcurrent: Number(maxConcurrent),
        maxPerDay: Number(maxPerDay),
        repoAllowlist: allow.split('\n').map((s) => s.trim()).filter(Boolean),
        protectedExtras: extras.split('\n').map((s) => s.trim()).filter(Boolean),
        aiProvider: provider.trim() || 'cursor',
      })
      setSettings(next)
      setMsg('Saved')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Save failed')
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-mute">
        Key check: {settings?.keyCheck || 'unknown'}
        {settings?.keyKind ? ` · ${settings.keyKind}` : ''}. Caps start at 0. Only this
        screen can raise them. Your own launches are not capped.
      </p>
      <label className="block text-sm">
        Max concurrent bot and MCP agents
        <input className="hb-input w-full mt-1" inputMode="numeric" value={maxConcurrent} onChange={(e) => setMaxConcurrent(e.target.value)} />
      </label>
      <label className="block text-sm">
        Max bot and MCP launches per UTC day
        <input className="hb-input w-full mt-1" inputMode="numeric" value={maxPerDay} onChange={(e) => setMaxPerDay(e.target.value)} />
      </label>
      <label className="block text-sm">
        Repository allowlist
        <textarea className="hb-input w-full mt-1 min-h-20" value={allow} onChange={(e) => setAllow(e.target.value)} />
      </label>
      <label className="block text-sm">
        Extra protected branches
        <textarea className="hb-input w-full mt-1 min-h-16" value={extras} onChange={(e) => setExtras(e.target.value)} />
      </label>
      <p className="text-xs text-mute">Always protected: {(settings?.protectedBranches || []).join(', ') || 'development, development_grok, main, master'}</p>
      <label className="block text-sm">
        AI provider
        <input className="hb-input w-full mt-1" value={provider} onChange={(e) => setProvider(e.target.value)} />
      </label>
      <button type="button" className="hb-btn" onClick={() => void save()}>
        Save
      </button>
      {msg ? <p className="text-sm text-mute">{msg}</p> : null}
    </div>
  )
}
