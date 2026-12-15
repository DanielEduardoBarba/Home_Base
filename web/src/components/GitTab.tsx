'use client'

import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import type { Project } from '../lib/types'
import { AccessibleDialog } from './AccessibleDialog'
import { ConsoleIcon } from './ConsoleIcon'

type GitFile = { path: string; index: string; worktree: string; status: string }
type GitCommit = {
  hash: string
  short: string
  subject: string
  author: string
  date: string
}
type GitStatus = {
  branch: string
  ahead: number
  behind: number
  dirty: boolean
  files: GitFile[]
  commits: GitCommit[]
  remotes: string[]
  originUrl: string | null
}

export function GitTab({
  projects,
  selectedId,
  embedded = false,
}: {
  projects: Project[]
  selectedId: string
  onSelect?: (id: string) => void
  embedded?: boolean
}) {
  const project = projects.find((p) => p.id === selectedId) || projects[0]
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [branches, setBranches] = useState<{
    local: string[]
    remote: string[]
    current: string
  } | null>(null)
  const [error, setError] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState('')
  const [switchTo, setSwitchTo] = useState('')
  const [newBranch, setNewBranch] = useState('')
  const [newBase, setNewBase] = useState('')
  const [mergeFrom, setMergeFrom] = useState('')
  const [commitMsg, setCommitMsg] = useState('')
  const [mergeOpen, setMergeOpen] = useState(false)
  const [connectRepo, setConnectRepo] = useState('')
  const [setUpstream, setSetUpstream] = useState(true)
  const [createName, setCreateName] = useState('')
  const [createPublic, setCreatePublic] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [pushWarnOpen, setPushWarnOpen] = useState(false)
  const [pushWarnBranch, setPushWarnBranch] = useState('')
  const [pushWarnText, setPushWarnText] = useState('')
  const [ghHint, setGhHint] = useState('')

  const load = useCallback(async () => {
    if (!project) return
    try {
      const [s, b] = await Promise.all([
        api.gitStatus(project.id),
        api.gitBranches(project.id),
      ])
      setStatus(s)
      setBranches(b)
      setSwitchTo(b.current || s.branch || '')
      setError('')
    } catch (e) {
      setStatus(null)
      setBranches(null)
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [project])

  useSceneRefresh(load)

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!project) return
    setConnectRepo('')
    setCreateName(project.name || project.id)
    void api
      .githubStatus()
      .then((st) => {
        setGhHint(
          st.data?.loggedIn
            ? ''
            : st.data?.hint ||
                'Sign in to GitHub on this laptop: gh auth login -h github.com',
        )
      })
      .catch(() => setGhHint(''))
  }, [project?.id])

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key)
    setMsg('')
    setError('')
    try {
      await fn()
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  if (!project) {
    return (
      <div className="hb-empty h-full">
        <ConsoleIcon name="ledger" />
        Select a project to use Git.
      </div>
    )
  }

  const branchOptions = [
    ...new Set([
      ...(branches?.local || []),
      ...(branches?.remote || []).map((r) =>
        r.includes('/') ? r.split('/').slice(1).join('/') : r,
      ),
    ]),
  ].filter(Boolean)

  return (
    <div className="hb-console-page hb-work-page hb-work-scroll hb-git-page">
      {!embedded ? (
        <h1 className="text-xl font-bold">Git · {project.name}</h1>
      ) : null}

      {error ? <p className="hb-state-error" role="alert">{error}</p> : null}
      {msg ? <p className="hb-work-feedback" role="status">{msg}</p> : null}

      <section className="hb-surface hb-work-panel hb-work-summary hb-git-summary">
        <div className="hb-work-identity">
          <span className="hb-work-symbol">
            <svg className="hb-glyph" aria-hidden viewBox="0 0 24 24">
              <circle cx="7" cy="6" r="2.25" />
              <circle cx="7" cy="18" r="2.25" />
              <circle cx="17" cy="8" r="2.25" />
              <path d="M7 8.25v7.5M17 10.25c0 3.5-4 3.5-8.2 6.4" />
            </svg>
          </span>
          <div className="min-w-0">
            <h2 className="hb-git-branch" title={status?.branch}>
              {status?.branch || '—'}
            </h2>
            <p className="hb-work-telemetry">
              {status ? (
                <>
                  {status.ahead} ahead · {status.behind} behind ·{' '}
                  <span className={status.dirty ? 'text-amber' : 'text-ok'}>
                    {status.dirty ? 'uncommitted changes' : 'clean'}
                  </span>
                </>
              ) : 'Loading…'}
            </p>
            {status?.originUrl ? (
              <p className="hb-work-telemetry truncate" title={status.originUrl}>
                origin · {status.originUrl}
              </p>
            ) : status ? (
              <p className="hb-work-telemetry">No origin remote connected</p>
            ) : null}
          </div>
        </div>
        <div className="hb-git-cluster" role="group" aria-label="Repository status">
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('refresh', async () => {
                await load()
                setMsg('Status refreshed')
              })
            }
          >
            Refresh status
          </button>
          <button
            type="button"
            className="hb-btn"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('fetch', async () => {
                await api.gitAction(project.id, { action: 'fetch' })
                setMsg('Fetch complete')
              })
            }
          >
            Fetch
          </button>
        </div>
        <div className="hb-git-cluster" role="group" aria-label="Remote changes">
          <button
            type="button"
            className="hb-btn"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('pull', async () => {
                await api.gitAction(project.id, { action: 'pull' })
                setMsg('Pull complete')
              })
            }
          >
            Pull
          </button>
          <button
            type="button"
            className="hb-btn"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('push', async () => {
                const branch = status?.branch || branches?.current || ''
                try {
                  await api.gitAction(project.id, { action: 'push', branch })
                  setMsg('Push complete')
                } catch (e) {
                  const err = e as Error & {
                    status?: number
                    detail?: unknown
                  }
                  const detail =
                    typeof err.detail === 'object' && err.detail
                      ? (err.detail as {
                          code?: string
                          needsConfirm?: boolean
                          branch?: string
                          warning?: string
                          message?: string
                        })
                      : null
                  if (
                    err.status === 409 &&
                    detail?.code === 'protected_branch' &&
                    detail.needsConfirm
                  ) {
                    setPushWarnBranch(String(detail.branch || branch))
                    setPushWarnText(
                      String(
                        detail.warning ||
                          detail.message ||
                          'This branch is protected for MCP bots. Confirm to push from the web GUI, or cancel to stop.',
                      ),
                    )
                    setPushWarnOpen(true)
                    return
                  }
                  throw e
                }
              })
            }
          >
            Push
          </button>
        </div>
        <div className="hb-git-cluster" role="group" aria-label="Stashed changes">
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('stash', async () => {
                await api.gitAction(project.id, { action: 'stash', mode: 'push' })
                setMsg('Stashed changes')
              })
            }
          >
            Stash
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('pop', async () => {
                await api.gitAction(project.id, { action: 'stash', mode: 'pop' })
                setMsg('Stash popped')
              })
            }
          >
            Pop
          </button>
        </div>
      </section>

      <section className="hb-surface hb-work-panel hb-git-connect" data-connected={!!status?.originUrl}>
        <h2>Connect to GitHub</h2>
        {ghHint ? (
          <p className="text-xs text-danger leading-snug">{ghHint}</p>
        ) : null}
        {status?.originUrl ? (
          <p className="text-xs text-mute leading-snug">
            Already connected. Home Base will not remove or replace an existing
            origin.
          </p>
        ) : (
          <>
            <p className="text-xs text-mute leading-snug">
              Link this workspace to an existing GitHub repo (init + origin if
              needed), or create a new private repo and push.
            </p>
            <input
              className="hb-input w-full"
              aria-label="GitHub repository"
              placeholder="owner/repo or github.com URL"
              value={connectRepo}
              onChange={(e) => setConnectRepo(e.target.value)}
            />
            <label className="hb-work-check">
              <input
                type="checkbox"
                checked={setUpstream}
                onChange={(e) => setSetUpstream(e.target.checked)}
              />
              Set upstream for current branch after fetch
            </label>
            <div className="hb-work-actions">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                disabled={Boolean(busy) || !connectRepo.trim()}
                onClick={() =>
                  void run('gh-connect', async () => {
                    await api.githubConnect(project.id, {
                      repo: connectRepo.trim(),
                      setUpstream,
                    })
                    setMsg('Connected to GitHub remote')
                    setConnectRepo('')
                  })
                }
              >
                Connect existing repo
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost"
                disabled={Boolean(busy)}
                onClick={() => setCreateOpen(true)}
              >
                Create new GitHub repo…
              </button>
            </div>
          </>
        )}
      </section>

      <section className="hb-surface hb-work-panel hb-git-cell hb-git-branches" aria-label="Branches">
        <h2>Switch branch</h2>
        <div className="hb-work-field-action">
          <select
            className="hb-select"
            aria-label="Switch branch"
            value={switchTo}
            onChange={(e) => setSwitchTo(e.target.value)}
          >
            {branchOptions.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="hb-btn"
            disabled={Boolean(busy) || !switchTo || switchTo === status?.branch}
            onClick={() =>
              void run('checkout', async () => {
                await api.gitAction(project.id, {
                  action: 'checkout',
                  branch: switchTo,
                })
                setMsg(`Switched to ${switchTo}`)
              })
            }
          >
            Switch
          </button>
        </div>

        <h2>New branch</h2>
        <div className="hb-work-field-action hb-git-new">
          <input
            className="hb-input"
            aria-label="Branch name"
            placeholder="Branch name"
            value={newBranch}
            onChange={(e) => setNewBranch(e.target.value)}
          />
          <input
            className="hb-input"
            aria-label="Base (optional)"
            placeholder="Base (optional)"
            value={newBase}
            onChange={(e) => setNewBase(e.target.value)}
          />
          <button
            type="button"
            className="hb-btn"
            disabled={Boolean(busy) || !newBranch.trim()}
            onClick={() =>
              void run('create', async () => {
                await api.gitAction(project.id, {
                  action: 'create_branch',
                  name: newBranch.trim(),
                  base: newBase.trim() || undefined,
                })
                setMsg(`Created ${newBranch.trim()}`)
                setNewBranch('')
              })
            }
          >
            Create
          </button>
        </div>

        <h2>Merge into current</h2>
        <div className="hb-work-field-action">
          <select
            className="hb-select"
            aria-label="Merge source branch"
            value={mergeFrom}
            onChange={(e) => setMergeFrom(e.target.value)}
          >
            <option value="">Select source…</option>
            {branchOptions
              .filter((b) => b !== status?.branch)
              .map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="hb-btn"
            disabled={Boolean(busy) || !mergeFrom}
            onClick={() => setMergeOpen(true)}
          >
            Merge…
          </button>
        </div>
      </section>

      <section className="hb-surface hb-work-panel hb-git-cell hb-git-commit">
        <div className="hb-panel-head">
          <h2><ConsoleIcon name="sign" />Commit</h2>
          <span className="text-xs text-mute">Commit stages all changes.</span>
        </div>
        <textarea
          className="hb-input w-full"
          aria-label="Commit message"
          placeholder="Commit message"
          value={commitMsg}
          onChange={(e) => setCommitMsg(e.target.value)}
        />
        <div className="hb-work-actions justify-end">
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            disabled={Boolean(busy)}
            onClick={() =>
              void run('stage', async () => {
                await api.gitAction(project.id, { action: 'stage' })
                setMsg('Staged all changes')
              })
            }
          >
            Stage all
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            disabled={Boolean(busy) || !commitMsg.trim()}
            onClick={() =>
              void run('commit', async () => {
                await api.gitAction(project.id, {
                  action: 'commit',
                  message: commitMsg.trim(),
                  stageAll: true,
                })
                setMsg('Committed')
                setCommitMsg('')
              })
            }
          >
            Commit
          </button>
        </div>
      </section>

      <section className="hb-surface hb-work-panel hb-git-cell">
        <div className="hb-panel-head">
          <h2><ConsoleIcon name="spec" />Changed files</h2>
          <span className="hb-tag">{status?.files?.length ?? '—'}</span>
        </div>
        {(status?.files || []).length === 0 ? (
          <p className="text-xs text-mute">No changes.</p>
        ) : (
          <ul className="hb-git-list hb-git-files">
            {status!.files.map((f) => (
              <li key={f.path}>
                <span className="text-amber whitespace-pre">{f.status}</span>
                <span>{f.path}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="hb-surface hb-work-panel hb-git-cell">
        <div className="hb-panel-head">
          <h2><ConsoleIcon name="ledger" />Recent commits</h2>
          <span className="hb-tag">{status?.commits?.length ?? '—'}</span>
        </div>
        {(status?.commits || []).length === 0 ? (
          <p className="text-xs text-mute">No commits.</p>
        ) : (
          <ul className="hb-git-list">
            {status!.commits.map((c) => (
              <li key={c.hash}>
                <span className="font-mono text-accent" title={c.hash}>{c.short}</span>{' '}
                <span className="text-text">{c.subject}</span>
                <span className="block text-mute text-xs">
                  {c.author} · {c.date}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <AccessibleDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create GitHub repository"
        confirm
      >
        <div className="space-y-3">
          <p className="text-sm text-text leading-relaxed">
            Create a new GitHub repo from this workspace, add origin, and push
            the current branch (never force). Private by default.
          </p>
          <input
            className="hb-input w-full"
            aria-label="Repository name"
            placeholder="Repository name"
            value={createName}
            onChange={(e) => setCreateName(e.target.value)}
          />
          <label className="hb-work-check">
            <input
              type="checkbox"
              checked={createPublic}
              onChange={(e) => setCreatePublic(e.target.checked)}
            />
            Public repository
          </label>
          <div className="hb-work-actions justify-end">
            <button
              type="button"
              className="hb-btn hb-btn-ghost"
              data-dialog-cancel
              onClick={() => setCreateOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              data-dialog-confirm
              onClick={() => {
                setCreateOpen(false)
                void run('gh-create', async () => {
                  await api.githubCreateRepo(project.id, {
                    name: createName.trim() || undefined,
                    visibility: createPublic ? 'public' : 'private',
                    confirm: true,
                  })
                  setMsg('GitHub repo created and pushed')
                })
              }}
            >
              Create &amp; push
            </button>
          </div>
        </div>
      </AccessibleDialog>

      <AccessibleDialog
        open={pushWarnOpen}
        onClose={() => setPushWarnOpen(false)}
        title="Protected branch push"
        confirm
      >
        <p className="text-sm text-text leading-relaxed">
          {pushWarnText ||
            'MCP bots cannot push this protected branch. You can still push from the web GUI.'}
        </p>
        <p className="text-sm text-mute mt-2 leading-relaxed">
          Push <strong className="font-semibold text-text">{pushWarnBranch || '—'}</strong>?
          Cancel to stop.
        </p>
        <div className="hb-work-actions justify-end mt-3">
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            data-dialog-cancel
            onClick={() => setPushWarnOpen(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-warn"
            data-dialog-confirm
            onClick={() => {
              const branch = pushWarnBranch
              setPushWarnOpen(false)
              void run('push', async () => {
                await api.gitAction(project.id, {
                  action: 'push',
                  branch,
                  confirmProtected: true,
                })
                setMsg(`Pushed ${branch} (protected — human confirmed)`)
              })
            }}
          >
            Push anyway
          </button>
        </div>
      </AccessibleDialog>

      <AccessibleDialog
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        title="Confirm merge"
        confirm
      >
        <p className="text-sm text-text leading-relaxed">
          Merge <strong className="font-semibold">{mergeFrom}</strong> into{' '}
          <strong className="font-semibold">{status?.branch || 'current'}</strong>?
          Conflicts abort automatically.
        </p>
        <div className="hb-work-actions justify-end">
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            data-dialog-cancel
            onClick={() => setMergeOpen(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-dialog-confirm
            onClick={() => {
              const source = mergeFrom
              const target = status?.branch || 'current'
              setMergeOpen(false)
              void run('merge', async () => {
                await api.gitAction(project.id, {
                  action: 'merge',
                  branch: source,
                  abortOnConflict: true,
                })
                setMsg(`Merged ${source} into ${target}`)
              })
            }}
          >
            Merge
          </button>
        </div>
      </AccessibleDialog>
    </div>
  )
}
