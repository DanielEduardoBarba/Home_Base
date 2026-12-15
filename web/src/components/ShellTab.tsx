import dynamic from 'next/dynamic'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import {
  clearShellAttach,
  readShellAttach,
  writeShellAttach,
} from '../lib/shellAttach'
import type { Project, Session } from '../lib/types'
import { useAccessibleDialog } from '../lib/useAccessibleDialog'
import { useVisibleInterval } from '../lib/visibility'
import { ConsoleIcon } from './ConsoleIcon'
import { HoldButton } from './HoldButton'
import { IconBtn } from './IconBtn'
import { ProjectSelect } from './ProjectSelect'
import { WorkspaceDrawing } from './WorkspaceDrawing'

/** xterm’s UMD build reads `self` at import time; keep it out of static export. */
const TerminalView = dynamic(() => import('./Terminal').then((m) => m.TerminalView), {
  ssr: false,
  loading: () => <div className="flex-1 min-h-0" />,
})

/**
 * Shell = interactive PTY + managed sessions.
 * Multiple attached shells use a clean tab strip (one terminal at a time).
 * Leaving the terminal only detaches the WS — PTY stays alive until Exit/Kill.
 */
export function ShellTab({
  projects,
  selectedId,
  onSelect,
  attachSessionIds,
  onClearAttach,
  /** Increment to open a fresh interactive PTY once. */
  startShellKey = 0,
  embedded = false,
  minimal = false,
  replayCommand = null,
  replayOutput = null,
}: {
  projects: Project[]
  selectedId: string
  onSelect: (id: string) => void
  attachSessionIds?: string[] | null
  onClearAttach?: () => void
  startShellKey?: number
  /** When true (Work tab), skip project picker — Work chrome owns it. */
  embedded?: boolean
  /** Home Agent: command replay only. */
  minimal?: boolean
  replayCommand?: string | null
  replayOutput?: string | null
}) {
  const project = projects.find((p) => p.id === selectedId) || projects[0]
  const [sessions, setSessions] = useState<Session[]>([])
  const [attach, setAttach] = useState<string[]>(attachSessionIds || [])
  const [activeTab, setActiveTab] = useState(0)
  // Honor startShellKey on first mount (Work chat "+ Shell" mounts us with key > 0)
  const [interactive, setInteractive] = useState(() => startShellKey > 0)
  const [nonce, setNonce] = useState(() => (startShellKey > 0 ? startShellKey : 0))
  const [interactiveId, setInteractiveId] = useState('')
  const [error, setError] = useState('')
  const [sudoOpen, setSudoOpen] = useState(false)
  const [sudoPassword, setSudoPassword] = useState('')
  const [sudoRemember, setSudoRemember] = useState(true)
  const [sudoBusy, setSudoBusy] = useState(false)
  const [sudoCached, setSudoCached] = useState(false)
  const [sudoWaiting, setSudoWaiting] = useState(false)
  const [sudoCommand, setSudoCommand] = useState('')
  const [sudoId, setSudoId] = useState('')
  const [sudoMsg, setSudoMsg] = useState('')
  const lastStartKey = useRef(startShellKey)
  const { ref: vaultRef, dialogProps: vaultProps } = useAccessibleDialog<HTMLFormElement>({
    open: sudoOpen,
    onClose: () => setSudoOpen(false),
    initialFocus: 'cancel',
    label: 'Sudo vault',
  })

  const refreshSudo = useCallback(async () => {
    try {
      const s = await api.sudoStatus()
      setSudoCached(Boolean(s.cached || s.persistent || s.sessionCached))
      setSudoWaiting(Boolean(s.askpassWaiting))
      if (s.pending) {
        setSudoId(String(s.pending.id || ''))
        setSudoCommand(String(s.pending.command || ''))
      }
    } catch {
      /* ignore */
    }
  }, [])

  useEffect(() => {
    void refreshSudo()
  }, [refreshSudo])

  useVisibleInterval(() => {
    void refreshSudo()
  }, 6_000)

  const attachKey = attachSessionIds?.join(',') || ''
  useEffect(() => {
    if (!attachKey) return
    const ids = attachKey.split(',').filter(Boolean)
    setAttach(ids)
    setActiveTab(0)
    setInteractive(false)
    setInteractiveId('')
    setError('')
    if (project?.id) writeShellAttach(project.id, ids)
  }, [attachKey, project?.id])

  // Reattach after reload if PTYs are still alive on the server.
  useEffect(() => {
    if (attachKey || !project?.id) return
    const saved = readShellAttach(project.id)
    if (!saved?.length) return
    let cancelled = false
    void (async () => {
      try {
        const { sessions: live } = await api.sessions(project.id)
        const alive = new Set(live.filter((s) => s.alive).map((s) => s.id))
        const ids = saved.filter((id) => alive.has(id))
        if (cancelled) return
        if (ids.length) {
          setAttach(ids)
          setActiveTab(0)
          setInteractive(false)
          writeShellAttach(project.id, ids)
        } else {
          clearShellAttach(project.id)
        }
      } catch {
        /* ignore */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [project?.id, attachKey])

  useEffect(() => {
    if (!startShellKey || startShellKey === lastStartKey.current) return
    lastStartKey.current = startShellKey
    setAttach([])
    setInteractive(true)
    setInteractiveId('')
    setNonce((n) => n + 1)
    setError('')
  }, [startShellKey])

  useEffect(() => {
    if (activeTab >= attach.length) setActiveTab(Math.max(0, attach.length - 1))
  }, [attach.length, activeTab])

  const refresh = useCallback(async () => {
    if (!project) return
    try {
      const s = await api.sessions(project.id)
      setSessions(s.sessions)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [project?.id])

  useSceneRefresh(refresh)

  useVisibleInterval(() => {
    void refresh().catch(() => undefined)
  }, 8_000)

  /** Detach UI only — does not kill or interrupt the PTY. */
  function leaveTerminal() {
    setAttach([])
    setInteractive(false)
    setInteractiveId('')
    if (project?.id) clearShellAttach(project.id)
    onClearAttach?.()
    void refresh()
  }

  function detachSession(id: string) {
    if (attach.includes(id) || interactiveId === id) {
      const next = attach.filter((x) => x !== id)
      if (!next.length || interactiveId === id) leaveTerminal()
      else {
        setAttach(next)
        if (project?.id) writeShellAttach(project.id, next)
        setActiveTab(0)
      }
    } else {
      onClearAttach?.()
      void refresh()
    }
  }

  async function killSession(id: string) {
    setError('')
    try {
      await api.killSession(id)
      detachSession(id)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  /** PTY ended (typed exit / shell death) — leave the terminal + refresh list. */
  function onTerminalEnded(id?: string) {
    const sid = id || interactiveId || attach[activeTab] || attach[0]
    if (sid) {
      // Best-effort remove (server also drops interactive shells on exit).
      void api.killSession(sid).catch(() => undefined)
      detachSession(sid)
    } else {
      leaveTerminal()
    }
    void refresh()
  }

  async function exitSession(id: string) {
    setError('')
    try {
      // Ctrl+C twice, then kill if still alive — same UX as a clean exit.
      await api.interruptSession(id)
      await new Promise((r) => window.setTimeout(r, 350))
      await api.interruptSession(id)
      await new Promise((r) => window.setTimeout(r, 500))
      const live = await api.sessions(project!.id)
      if (live.sessions.some((s) => s.id === id && s.alive)) {
        await api.killSession(id)
      }
      detachSession(id)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  async function killAttached() {
    for (const id of attach) {
      try {
        await api.killSession(id)
      } catch {
        /* continue */
      }
    }
    leaveTerminal()
  }

  if (!projects.length) {
    return <p className="hb-empty h-full">Add a workspace to open a shell.</p>
  }
  if (!project) return null

  const ports = project.portsStatus || []
  const inTerminal = interactive || attach.length > 0

  function paneLabel(sid: string): string {
    const s = sessions.find((x) => x.id === sid)
    if (!s) return sid.slice(0, 8)
    if (s.kind === 'expo') return 'Expo'
    if (s.kind === 'run') return 'Run'
    return s.label || s.kind
  }

  const activeId = attach[activeTab] || attach[0]
  const exitTargetId = interactive ? interactiveId : activeId

  function renderExitKill(sessionId: string, opts?: { killAll?: boolean }) {
    if (!sessionId && !opts?.killAll) return null
    return (
      <div className="hb-shell-stops">
        {opts?.killAll && attach.length > 1 && (
          <HoldButton
            label="Kill all"
            holdLabel="…"
            holdMs={2000}
            tone="danger"
            className="hb-work-compact"
            onConfirm={() => void killAttached()}
          />
        )}
        {sessionId && (
          <HoldButton
            label="Exit"
            holdLabel="…"
            holdMs={1000}
            tone="warn"
            title="Hold 1s — interrupt, then stop if still running"
            className="hb-work-compact"
            onConfirm={() => void exitSession(sessionId)}
          />
        )}
        {sessionId && (
          <HoldButton
            label="Kill"
            holdLabel="…"
            holdMs={2000}
            tone="danger"
            title="Hold 2s — kill process"
            className="hb-work-compact"
            onConfirm={() => void killSession(sessionId)}
          />
        )}
      </div>
    )
  }

  if (minimal && (replayCommand || replayOutput)) {
    const liveId = attach[0] || interactiveId
    return (
      <div className="h-full flex flex-col min-h-0 hb-shell-minimal">
        <div className="hb-shell-minimal-bar shrink-0">
          <span className="text-[10px] uppercase tracking-wide text-mute font-semibold">
            Command
          </span>
          {liveId && (
            <span className="text-[10px] text-mute ml-auto font-mono">
              session {liveId.slice(0, 8)}
            </span>
          )}
        </div>
        <div className="hb-shell-replay flex-1 min-h-0 overflow-auto">
          {replayCommand && (
            <pre className="hb-shell-replay-cmd">
              <span className="text-mute select-none">$ </span>
              {replayCommand}
            </pre>
          )}
          <pre className="hb-shell-replay-out">
            {replayOutput || '(no output captured)'}
          </pre>
        </div>
      </div>
    )
  }

  if (minimal && (attach.length > 0 || interactive)) {
    const liveId = attach[activeTab] || interactiveId
    return (
      <div className="h-full flex flex-col min-h-0 hb-shell-minimal">
        <div className="hb-shell-minimal-bar shrink-0">
          <span className="text-[10px] uppercase tracking-wide text-mute font-semibold">
            Shell
          </span>
          {liveId && (
            <span className="text-[10px] text-mute ml-auto font-mono">
              {liveId.slice(0, 8)}
            </span>
          )}
        </div>
        {interactive ? (
          <TerminalView
            key={`${project.id}-${nonce}`}
            path={`/ws/pty?project=${project.id}&cols=100&rows=36`}
            className="flex-1 min-h-0"
            onSession={(id) => {
              setInteractiveId(id)
              void refresh()
            }}
            onEnded={() => onTerminalEnded()}
          />
        ) : liveId ? (
          <TerminalView
            sessionId={liveId}
            path=""
            className="flex-1 min-h-0"
            onEnded={() => onTerminalEnded(liveId)}
          />
        ) : null}
      </div>
    )
  }

  return (
    <div
      className={`hb-work-shell h-full flex flex-col min-h-0 ${embedded ? '' : 'hb-with-nav'}`}
      data-terminal={inTerminal}
    >
      <div className="hb-chrome shrink-0">
        <div className="hb-chrome-inner hb-shell-toolbar">
          <div className="hb-shell-controls">
            {!embedded && (
              <ProjectSelect
                projects={projects}
                selectedId={project.id}
                onSelect={(id) => {
                  onSelect(id)
                  setAttach([])
                  setInteractive(false)
                  setInteractiveId('')
                  onClearAttach?.()
                }}
                className="hb-shell-picker"
              />
            )}
            {inTerminal ? (
              <button
                type="button"
                onClick={leaveTerminal}
                className="hb-shell-back"
                aria-label="Back to sessions"
              >
                <ConsoleIcon name="previous" />
                <span>Sessions</span>
              </button>
            ) : (
              <h1 className="hb-shell-heading">
                <ConsoleIcon name="work" />
                Sessions
                <span className="hb-tag" aria-hidden>{sessions.length}</span>
              </h1>
            )}
            {!inTerminal && !!ports.length && (
              <div className="hb-shell-ports">
                {ports.map((ps) => (
                  <div key={ps.id} className="hb-port hb-port-inline" data-up={ps.up}>
                    <span className={`hb-status-dot${ps.up ? ' hb-status-dot--ok' : ''}`} aria-hidden />
                    <span className="sr-only">{ps.up ? 'Listening' : 'Not listening'}</span>
                    <span className="truncate">{ps.label || ps.id}</span>
                    <span>:{ps.port}</span>
                  </div>
                ))}
              </div>
            )}
            <button
              type="button"
              className="hb-shell-sudo-btn"
              data-cached={sudoCached ? '1' : '0'}
              data-waiting={sudoWaiting}
              aria-haspopup="dialog"
              aria-expanded={sudoOpen}
              title={
                sudoWaiting
                  ? 'Sudo waiting for permission'
                  : sudoCached
                    ? 'Encrypted sudo vault ready — tap to manage'
                    : 'Set encrypted sudo password for shell'
              }
              onClick={() => {
                setSudoMsg('')
                setSudoOpen(true)
                void refreshSudo()
              }}
            >
              <ConsoleIcon name="shield" />
              {sudoWaiting ? 'Sudo!' : sudoCached ? 'Sudo ✓' : 'Sudo'}
            </button>
            {!inTerminal ? (
              <button
                type="button"
                title="New shell"
                aria-label="New shell"
                className="hb-btn hb-btn-primary hb-shell-new"
                onClick={() => {
                  setAttach([])
                  onClearAttach?.()
                  setInteractive(true)
                  setInteractiveId('')
                  setNonce((n) => n + 1)
                }}
              >
                <ConsoleIcon name="add" />
                <span>New shell</span>
              </button>
            ) : exitTargetId ? (
              <div className="hb-shell-pane-bar">
                <span className="hb-work-telemetry truncate">
                  {interactive ? 'shell' : paneLabel(exitTargetId)}
                  {interactive || attach.length === 1 ? ` · ${exitTargetId.slice(0, 8)}` : ''}
                </span>
                {renderExitKill(exitTargetId, { killAll: !interactive })}
              </div>
            ) : null}
          </div>
          {error && <p className="hb-state-error mt-2" role="alert">{error}</p>}
        </div>
      </div>

      {interactive ? (
        <div className="flex-1 min-h-0 flex flex-col">
          <TerminalView
            key={`${project.id}-${nonce}`}
            path={`/ws/pty?project=${project.id}&cols=100&rows=36`}
            className="flex-1 min-h-0"
            onSession={(id) => {
              setInteractiveId(id)
              void refresh()
            }}
            onEnded={() => onTerminalEnded()}
          />
        </div>
      ) : attach.length > 0 && activeId ? (
        <div className="flex-1 min-h-0 flex flex-col">
          {attach.length > 1 && (
            <div className="hb-shell-tabs" role="tablist" aria-label="Shell sessions">
              {attach.map((sid, i) => (
                <button
                  key={sid}
                  type="button"
                  role="tab"
                  aria-selected={i === activeTab}
                  data-active={i === activeTab}
                  className="hb-shell-tab"
                  onClick={() => setActiveTab(i)}
                >
                  {paneLabel(sid)}
                </button>
              ))}
            </div>
          )}
          <TerminalView
            key={activeId}
            sessionId={activeId}
            path=""
            className="flex-1 min-h-0"
            onEnded={() => onTerminalEnded(activeId)}
          />
        </div>
      ) : (
        <div className="hb-console-page hb-work-page hb-work-scroll flex-1">
          {sessions.length === 0 && (
            <section className="hb-surface hb-empty hb-work-empty">
              <WorkspaceDrawing kind="work" />
              <h2 className="hb-empty-title">No PTY sessions.</h2>
              <p>Start a stack from Apps, or tap + for an interactive shell.</p>
              <p className="text-xs">
                Tap a session to open it. Interactive shells close on exit; dead run/Expo sessions get an X to dismiss.
              </p>
            </section>
          )}
          {sessions.filter((s) => s.alive && (s.kind === 'run' || s.kind === 'expo')).length >=
            2 && (
            <button
              type="button"
              className="hb-btn hb-btn-ghost justify-self-start"
              onClick={() => {
                const pair = sessions
                  .filter((s) => s.alive && (s.kind === 'run' || s.kind === 'expo'))
                  .slice(0, 2)
                  .map((s) => s.id)
                setActiveTab(0)
                setAttach(pair)
              }}
            >
              <ConsoleIcon name="tiles" />
              Open Run + Expo
            </button>
          )}
          <ul className="hb-surface hb-shell-sessions">
            {sessions.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  disabled={!s.alive}
                  onClick={() => {
                    if (!s.alive) return
                    setError('')
                    setActiveTab(0)
                    setInteractive(false)
                    setInteractiveId('')
                    setAttach([s.id])
                    if (project.id) writeShellAttach(project.id, [s.id])
                  }}
                  className="hb-shell-session"
                  title={s.alive ? 'Open session' : 'Session exited'}
                >
                  <span className={`hb-status-dot ${s.alive ? 'hb-status-dot--ok' : 'hb-status-dot--err'}`} aria-hidden />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold truncate">{s.label}</span>
                    <span className="hb-work-telemetry">
                      {s.kind} · pid {s.pid ?? '—'} ·{' '}
                      <span className={s.alive ? 'text-ok' : 'text-danger'}>
                        {s.alive ? 'alive' : 'dead'}
                      </span>
                    </span>
                  </span>
                  {s.alive && <ConsoleIcon name="next" />}
                </button>
                {s.alive ? renderExitKill(s.id) : (
                  <IconBtn
                    label="Remove"
                    variant="ghost"
                    className="shrink-0"
                    onClick={() => void killSession(s.id)}
                  >
                    <ConsoleIcon name="close" />
                  </IconBtn>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {sudoOpen && (
        <div className="fixed inset-0 z-50 hb-overlay hb-dialog-overlay backdrop-blur-sm flex items-end sm:items-center justify-center">
          <form
            ref={vaultRef}
            {...vaultProps}
            className="w-full max-w-sm hb-surface hb-dialog-panel hb-shell-vault p-4 space-y-3"
            onSubmit={(e: FormEvent) => {
              e.preventDefault()
              if (!sudoPassword) return
              setSudoBusy(true)
              setSudoMsg('')
              void api
                .setSudo(sudoPassword, { persistent: sudoRemember })
                .then(() => {
                  setSudoPassword('')
                  setSudoMsg(
                    sudoRemember
                      ? 'Encrypted password saved — still requires Allow each use'
                      : 'Session vault ready',
                  )
                  setSudoCached(true)
                  void refreshSudo()
                })
                .catch((err) =>
                  setSudoMsg(err instanceof Error ? err.message : String(err)),
                )
                .finally(() => setSudoBusy(false))
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="hb-dialog-title">Sudo vault</h2>
                <p className="text-xs text-mute mt-1">
                  AES-encrypted at rest · never auto-used without Allow
                </p>
              </div>
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-work-compact"
                data-dialog-cancel
                onClick={() => setSudoOpen(false)}
              >
                Close
              </button>
            </div>
            {sudoWaiting && (
              <div className="rounded-lg border border-amber/40 bg-amber/10 px-3 py-2 space-y-2">
                <p className="text-xs text-mute">
                  Waiting for permission
                  {sudoCommand ? `: ${sudoCommand.slice(0, 120)}` : ''}
                </p>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={sudoBusy || !sudoCached}
                    className="hb-btn hb-btn-primary flex-1"
                    onClick={() => {
                      setSudoBusy(true)
                      void api
                        .allowSudo(sudoId || undefined)
                        .then((r) => {
                          if (r.ok === false) setSudoMsg(r.error || 'No saved password')
                          else {
                            setSudoMsg('Allowed')
                            setSudoWaiting(false)
                          }
                          void refreshSudo()
                        })
                        .finally(() => setSudoBusy(false))
                    }}
                  >
                    Allow saved
                  </button>
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost text-danger"
                    onClick={() => {
                      void api.denySudo(sudoId || undefined).then(() => {
                        setSudoWaiting(false)
                        setSudoMsg('Denied')
                        void refreshSudo()
                      })
                    }}
                  >
                    Deny
                  </button>
                </div>
              </div>
            )}
            <input
              type="password"
              value={sudoPassword}
              onChange={(e) => setSudoPassword(e.target.value)}
              autoComplete="current-password"
              placeholder="sudo password"
              aria-label="sudo password"
              className="hb-input w-full"
            />
            <label className="hb-work-check select-none">
              <input
                type="checkbox"
                checked={sudoRemember}
                onChange={(e) => setSudoRemember(e.target.checked)}
              />
              Save encrypted on this host
            </label>
            <div className="flex gap-2">
              <button
                type="submit"
                disabled={sudoBusy || !sudoPassword}
                className="hb-btn hb-btn-primary flex-1"
              >
                {sudoBusy ? 'Saving…' : sudoRemember ? 'Save & ready' : 'Use this session'}
              </button>
              {sudoCached && (
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost"
                  onClick={() => {
                    void Promise.all([api.clearSudo(), api.clearPersistentSudo()]).then(() => {
                      setSudoCached(false)
                      setSudoMsg('Vault cleared')
                      void refreshSudo()
                    })
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            {sudoMsg && <p className="hb-work-feedback" role="status">{sudoMsg}</p>}
          </form>
        </div>
      )}
    </div>
  )
}
