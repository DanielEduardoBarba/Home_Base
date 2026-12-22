'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type CloudAgentRow, type CloudAgentSettings } from '../lib/api'
import { AccessibleDialog } from './AccessibleDialog'
import { ConsoleIcon } from './ConsoleIcon'
import { HomeIconButton } from './HomeGlyph'
import { LoadState } from './LoadState'
import { CLOUD_AGENTS_CSS, cloudAgentStatusLabel } from './cloudAgentsLayout'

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
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [listError, setListError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<CloudAgentRow | null>(null)
  const detailRequest = useRef(0)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const opener = useRef<HTMLButtonElement>(null)
  const [log, setLog] = useState('')
  const [pane, setPane] = useState<'list' | 'detail'>('list')
  const [launchOpen, setLaunchOpen] = useState(false)
  const [followUpText, setFollowUpText] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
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

  const fetchList = useCallback(
    (isCancelled: () => boolean = () => false) => {
      setLoading(true)
      setListError('')
      loadList()
        .then(() => {
          if (!isCancelled()) setLoaded(true)
        })
        .catch((e: unknown) => {
          if (!isCancelled()) setListError(e instanceof Error ? e.message : 'Could not load Cloud Agents')
        })
        .finally(() => {
          if (!isCancelled()) setLoading(false)
        })
    },
    [loadList],
  )

  useEffect(() => {
    let cancel = false
    fetchList(() => cancel)
    return () => {
      cancel = true
    }
  }, [fetchList])

  useEffect(() => {
    if (provider && provider !== 'cursor') onHome()
  }, [provider, onHome])

  useEffect(() => {
    if (pane === 'detail') detailHeading.current?.focus()
    else opener.current?.focus()
  }, [pane, selectedId])

  async function openAgent(id: string) {
    const request = ++detailRequest.current
    setSelectedId(id)
    setPane('detail')
    setError('')
    try {
      const [row, logBody] = await Promise.all([api.cloudAgent(id), api.cloudAgentLog(id)])
      if (request !== detailRequest.current) return
      setDetail(row)
      setLog([logBody.result, logBody.snapshot].filter(Boolean).join('\n'))
    } catch (e) {
      if (request !== detailRequest.current) return
      setError(e instanceof Error ? e.message : 'Could not open that agent')
    }
  }

  async function launch() {
    if (submitting) return
    setSubmitting(true)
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
      setForm({
        repoUrl: '',
        startingRef: '',
        prompt: '',
        model: '',
        name: '',
        autoCreatePR: false,
      })
      await loadList()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Launch failed')
    } finally {
      setSubmitting(false)
    }
  }

  async function followUp() {
    if (!detail?.homebase || detail.id !== selectedId || submitting) return
    const prompt = followUpText || ''
    if (!prompt.trim()) return
    setSubmitting(true)
    setError('')
    try {
      await api.cloudAgentFollowup(detail.id, prompt.trim())
      setFollowUpText(null)
      await openAgent(detail.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Follow-up failed')
    } finally {
      setSubmitting(false)
    }
  }

  async function cancelRun() {
    if (!detail?.homebase || detail.id !== selectedId) return
    setError('')
    try {
      await api.cloudAgentCancel(detail.id)
      await openAgent(detail.id)
      await loadList()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Cancel failed')
    }
  }

  const shown =
    detail && detail.id === selectedId ? detail : agents.find((a) => a.id === selectedId) || null

  return (
    <div className="hb-ca h-full" data-pane={pane} data-testid="cloud-agents">
      <style>{CLOUD_AGENTS_CSS}</style>
      <div className="hb-ca-list" data-testid="ca-list">
        <header className="hb-ca-header hb-chrome">
          <HomeIconButton onClick={onHome} />
          <h1>Cloud Agents</h1>
          {loaded && <span className="hb-tag">{agents.length}</span>}
        </header>
        {error && !launchOpen && pane === 'list' && (
          <p className="hb-state-error m-3" role="alert">
            {error}
          </p>
        )}
        <ul className="hb-ca-rows">
          {agents.map((agent) => (
            <li key={agent.id}>
              <button
                type="button"
                className="hb-ca-row hb-surface"
                data-testid={`ca-row-${agent.id}`}
                aria-current={selectedId === agent.id ? 'true' : undefined}
                onClick={(event) => {
                  opener.current = event.currentTarget
                  void openAgent(agent.id)
                }}
              >
                <span className="block font-semibold">
                  {agent.name || agent.id}
                  {agent.archived && agent.status !== 'ARCHIVED' ? (
                    <span className="hb-ca-arch hb-tag" data-testid={`ca-archived-${agent.id}`}>
                      Archived
                    </span>
                  ) : null}
                </span>
                <span className="block text-xs text-mute truncate">{agent.repoUrl}</span>
                <span className="hb-panel-head">
                  <span
                    className="hb-ca-status"
                    data-status={agent.status}
                    data-testid={`ca-status-${agent.id}`}
                  >
                    <span
                      data-testid={
                        agent.status === 'ARCHIVED' ? `ca-archived-${agent.id}` : undefined
                      }
                    >
                      {agent.statusLabel || cloudAgentStatusLabel(agent.status)}
                    </span>
                  </span>
                  <span className="text-xs font-mono text-mute">{agent.runtime}</span>
                </span>
              </button>
            </li>
          ))}
          {!agents.length || listError ? (
            <li>
              <LoadState
                loaded={loaded}
                loading={loading}
                error={listError}
                isEmpty={!agents.length}
                label="Loading agents…"
                errorTitle="Couldn’t load Cloud Agents."
                onRetry={() => fetchList()}
                empty={
                  <div className="hb-empty">
                    <ConsoleIcon name="cloud" />
                    <h2 className="hb-empty-title">No cloud agents yet.</h2>
                    <p>Launch an agent with a repository, a starting ref and a prompt.</p>
                  </div>
                }
              />
            </li>
          ) : null}
        </ul>
      </div>
      <section className="hb-ca-detail" data-testid="ca-detail">
        <button
          type="button"
          className="hb-ca-back hb-back-link"
          data-testid="ca-back"
          onClick={() => setPane('list')}
        >
          <ConsoleIcon name="back" /> Back
        </button>
        {error && !launchOpen && followUpText === null && pane === 'detail' && (
          <p className="hb-state-error" role="alert">
            {error}
          </p>
        )}
        {shown ? (
          <div key={shown.id} className="hb-ca-run hb-enter">
            <header className="hb-panel-head">
              <h2 ref={detailHeading} tabIndex={-1}>
                {shown.name || shown.id}
              </h2>
              <p className="hb-ca-status" data-status={shown.status} data-testid="ca-status-detail">
                <span className="sr-only">Status </span>
                {shown.statusLabel || cloudAgentStatusLabel(shown.status)}
                {shown.archived && shown.status !== 'ARCHIVED' ? ' · Archived' : ''}
              </p>
            </header>
            <dl className="hb-surface hb-ca-facts">
              <div data-testid="ca-repo">
                <dt>Repo</dt>
                <dd>{shown.repoUrl || '—'}</dd>
              </div>
              <div data-testid="ca-start">
                <dt>Start</dt>
                <dd>{shown.startingRef || '—'}</dd>
              </div>
              <div data-testid="ca-branch">
                <dt>Branch</dt>
                <dd>{shown.branch || '—'}</dd>
              </div>
              <div data-testid="ca-model">
                <dt>Model</dt>
                <dd>{shown.model || '—'}</dd>
              </div>
              <div>
                <dt>Started</dt>
                <dd>{when(shown.createdAt) || '—'}</dd>
              </div>
              <div data-testid="ca-runtime">
                <dt>Runtime</dt>
                <dd>{shown.runtime || '—'}</dd>
              </div>
            </dl>
            {shown.prUrl ? (
              <a
                className="text-sky"
                data-testid="ca-pr"
                href={shown.prUrl}
                target="_blank"
                rel="noreferrer"
              >
                {shown.prUrl} <ConsoleIcon name="open" />
              </a>
            ) : (
              <p className="text-mute">No pull request</p>
            )}
            <section className="hb-ca-content hb-surface">
              <h3 className="hb-label">Prompt</h3>
              <p data-testid="ca-prompt" className="whitespace-pre-wrap">
                {shown.prompt || '—'}
              </p>
            </section>
            {shown.homebase ? (
              <div className="flex gap-2">
                <button
                  type="button"
                  className="hb-btn"
                  disabled={shown.id !== detail?.id}
                  onClick={() => {
                    setError('')
                    setFollowUpText('')
                  }}
                >
                  Follow up
                </button>
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost text-danger"
                  disabled={shown.id !== detail?.id}
                  onClick={() => void cancelRun()}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <p className="text-mute">Read only. Home Base did not launch this agent.</p>
            )}
            <section className="hb-ca-content hb-surface">
              <h3 className="hb-label">Log</h3>
              <pre className="hb-ca-log text-xs" data-testid="ca-log">
                {(shown.id === detail?.id && log) || shown.result || '—'}
              </pre>
            </section>
          </div>
        ) : (
          <div className="hb-empty my-auto">
            <ConsoleIcon name="cloud" />
            <h2 className="hb-empty-title">Select an agent.</h2>
            <p>Inspect the branch, prompt and run log here.</p>
          </div>
        )}
      </section>
      <button
        className="hb-ca-launch hb-btn hb-btn-primary"
        type="button"
        data-testid="ca-launch"
        aria-label="Launch"
        onClick={() => {
          setError('')
          setLaunchOpen(true)
        }}
      >
        <ConsoleIcon name="add" /> Launch
      </button>
      {followUpText !== null && (
        <AccessibleDialog
          open
          title="Follow up"
          onClose={() => {
            if (!submitting) setFollowUpText(null)
          }}
        >
          <label className="block text-sm">
            Follow-up prompt
            <textarea
              className="hb-input w-full mt-2"
              value={followUpText}
              onChange={(e) => setFollowUpText(e.target.value)}
            />
          </label>
          {error && (
            <p className="hb-state-error" role="alert">
              {error}
            </p>
          )}
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              className="hb-btn hb-btn-ghost"
              disabled={submitting}
              onClick={() => setFollowUpText(null)}
            >
              Close
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              disabled={submitting || !followUpText.trim()}
              onClick={() => void followUp()}
            >
              Send
            </button>
          </div>
        </AccessibleDialog>
      )}
      {launchOpen ? (
        <AccessibleDialog
          open
          title="Launch cloud agent"
          panelClassName="hb-surface w-full max-w-md p-5 space-y-4"
          onClose={() => {
            if (!submitting) setLaunchOpen(false)
          }}
        >
          <form
            className="hb-ca-form"
            onSubmit={(e) => {
              e.preventDefault()
              void launch()
            }}
          >
            <label>
              Repository URL
              <input
                className="hb-input w-full"
                placeholder="Repository URL"
                value={form.repoUrl}
                onChange={(e) => setForm({ ...form, repoUrl: e.target.value })}
              />
            </label>
            <label>
              Starting ref
              <input
                className="hb-input w-full"
                placeholder="Starting ref"
                value={form.startingRef}
                onChange={(e) => setForm({ ...form, startingRef: e.target.value })}
              />
            </label>
            <label>
              Prompt
              <textarea
                className="hb-input w-full min-h-24"
                placeholder="Prompt"
                value={form.prompt}
                onChange={(e) => setForm({ ...form, prompt: e.target.value })}
              />
            </label>
            <label>
              Model (optional)
              <input
                className="hb-input w-full"
                placeholder="Model (optional)"
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
              />
            </label>
            <label>
              Name (optional)
              <input
                className="hb-input w-full"
                placeholder="Name (optional)"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={form.autoCreatePR}
                onChange={(e) => setForm({ ...form, autoCreatePR: e.target.checked })}
              />
              Open a pull request when the start ref is not protected
            </label>
            {error && (
              <p className="hb-state-error" role="alert">
                {error}
              </p>
            )}
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                className="hb-btn hb-btn-ghost"
                disabled={submitting}
                onClick={() => setLaunchOpen(false)}
              >
                Close
              </button>
              <button type="submit" className="hb-btn hb-btn-primary" disabled={submitting}>
                {submitting ? 'Launching…' : 'Launch'}
              </button>
            </div>
          </form>
        </AccessibleDialog>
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
    api
      .cloudAgentSettings()
      .then((s) => {
        if (cancel) return
        setSettings(s)
        setAllow((s.repoAllowlist || []).join('\n'))
        setExtras((s.protectedExtras || []).join('\n'))
        setMaxConcurrent(String(s.maxConcurrent ?? 0))
        setMaxPerDay(String(s.maxPerDay ?? 0))
        setProvider(s.aiProvider || 'cursor')
      })
      .catch((e: unknown) => {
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
        repoAllowlist: allow
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        protectedExtras: extras
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
        aiProvider: provider.trim() || 'cursor',
      })
      setSettings(next)
      setMsg('Saved')
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Save failed')
    }
  }

  return (
    <section className="hb-surface space-y-3">
      <p className="text-sm text-mute">
        Key check: {settings?.keyCheck || 'unknown'}
        {settings?.keyKind ? ` · ${settings.keyKind}` : ''}. Caps start at 0. Only this screen can
        raise them. Your own launches are not capped.
      </p>
      <label className="block text-sm">
        Max concurrent bot and MCP agents
        <input
          className="hb-input w-full mt-1"
          inputMode="numeric"
          value={maxConcurrent}
          onChange={(e) => setMaxConcurrent(e.target.value)}
        />
      </label>
      <label className="block text-sm">
        Max bot and MCP launches per UTC day
        <input
          className="hb-input w-full mt-1"
          inputMode="numeric"
          value={maxPerDay}
          onChange={(e) => setMaxPerDay(e.target.value)}
        />
      </label>
      <label className="block text-sm">
        Repository allowlist
        <textarea
          className="hb-input w-full mt-1 min-h-20"
          value={allow}
          onChange={(e) => setAllow(e.target.value)}
        />
      </label>
      <label className="block text-sm">
        Extra protected branches
        <textarea
          className="hb-input w-full mt-1 min-h-16"
          value={extras}
          onChange={(e) => setExtras(e.target.value)}
        />
      </label>
      <p className="text-xs text-mute">
        Always protected:{' '}
        {(settings?.protectedBranches || []).join(', ') ||
          'development, development_grok, main, master'}
      </p>
      <label className="block text-sm">
        AI provider
        <input
          className="hb-input w-full mt-1"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
        />
      </label>
      <button type="button" className="hb-btn hb-btn-primary" onClick={() => void save()}>
        Save
      </button>
      {msg ? (
        <p className="text-sm text-mute" role="status">
          {msg}
        </p>
      ) : null}
    </section>
  )
}
