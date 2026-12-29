import { useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import { suppressPinLockFor } from '../lib/pinLockSuppress'
import {
  decidePortTileClick,
  openPortInNewTab,
  type PortTilePort,
} from '../lib/portTile'
import { useSceneRefresh } from '../lib/sceneRefresh'
import type { ActionDef, Project } from '../lib/types'
import type { LoadStatus } from '../lib/loadState'
import { useServerIdentity } from '../lib/serverIdentity'
import { AddProjectWizard, type AddProjectResult } from './AddProjectWizard'
import { BrandTitle } from './BrandTitle'
import { ConsoleIcon } from './ConsoleIcon'
import { HoldButton } from './HoldButton'
import { useAccessibleDialog } from '../lib/useAccessibleDialog'
import { IconBtn } from './IconBtn'
import { LoadState } from './LoadState'
import { ProjectSelect } from './ProjectSelect'
import { WorkspaceDrawing } from './WorkspaceDrawing'
import { CursorJobsPanel } from './CursorJobsPanel'
import { WebhookHealthPanel } from './WebhookHealthPanel'
import { SelfQaPanel } from './SelfQaPanel'
import { WebGLPreview } from './WebGLPreview'
import { ExpoProjectPanel } from './ExpoProjectPanel'

function portUp(p: { up?: boolean; listening?: boolean }): boolean {
  return Boolean(p.up ?? p.listening)
}

function isRunning(project: Project): boolean {
  const ports = project.portsStatus || []
  if (ports.some((p) => portUp(p as { up?: boolean; listening?: boolean }))) {
    return true
  }
  return (project.sessions || []).some(
    (s) => s.alive && (s.kind === 'run' || s.kind === 'expo'),
  )
}

function groupBy(actions: ActionDef[]): [string, ActionDef[]][] {
  const groups = new Map<string, ActionDef[]>()
  for (const a of actions) {
    const g = groups.get(a.group) || []
    g.push(a)
    groups.set(a.group, g)
  }
  return [...groups.entries()]
}

export function AppsTab({
  projects,
  projectsLoad = { loaded: true },
  selectedId,
  onSelect,
  onRefresh,
  onOpenShell,
  onAskAiWire,
  onOpenGit,
  embedded = false,
}: {
  projects: Project[]
  projectsLoad?: LoadStatus
  selectedId: string
  onSelect: (id: string) => void
  onRefresh: () => void | Promise<void>
  onOpenShell: (sessionIds?: string | string[]) => void
  /** After Add app with Chat wiring — open Work dock / Cursor. */
  onAskAiWire?: (projectId: string) => void
  /** After From GitHub clone — open Work → Git. */
  onOpenGit?: (projectId: string) => void
  /** When true (Work tab), skip brand header — Work chrome owns project. */
  embedded?: boolean
}) {
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')
  const [hotkeysOpen, setHotkeysOpen] = useState(false)
  const { ref: hotkeysRef, dialogProps: hotkeysProps } = useAccessibleDialog<HTMLDivElement>({
    open: hotkeysOpen,
    onClose: () => setHotkeysOpen(false),
    label: 'App shortcuts',
  })
  const [addOpen, setAddOpen] = useState(false)
  const { displayName } = useServerIdentity()
  const project = projects.find((p) => p.id === selectedId) || projects[0]

  useSceneRefresh(onRefresh)

  const isUnity = useMemo(
    () =>
      Boolean(
        project?.ports?.some((p) => p.id === 'webgl' || p.id === 'mcp-bridge'),
      ),
    [project],
  )

  const runActions = useMemo(() => {
    if (!project) return []
    const actions = project.actions || []
    return actions.filter(
      (a) =>
        (a.group === 'main' || !a.group) &&
        a.type !== 'stop' &&
        a.id !== 'stop' &&
        (a.kind === 'run' ||
          a.kind === 'expo' ||
          a.type === 'compose' ||
          a.type === 'script' ||
          a.type === 'restart'),
    )
  }, [project])

  const unityDev = project?.actions?.find((a) => a.id === 'unity_dev') || null
  const unityEditor = project?.actions?.find((a) => a.id === 'editor') || null
  const unityBuild =
    project?.actions?.find((a) => a.id === 'webgl_build') || null
  const unityPreview =
    project?.actions?.find(
      (a) => a.id === 'webgl' || a.id === 'webgl_serve' || a.id === 'webgl_live',
    ) || null
  const unityStop = project?.actions?.find((a) => a.id === 'stop') || null
  const webglDownReason =
    (project?.portsStatus || []).find((p) => p.id === 'webgl')?.downReason ||
    ''
  const unityBuildStatus = project?.unityBuild
  const unityBuilding =
    unityBuildStatus?.state === 'building' ||
    Boolean(
      (project?.sessions || []).some(
        (s) =>
          s.alive &&
          (/webgl.?build/i.test(s.label || '') ||
            /build-webgl/i.test((s.cmdline || []).join(' '))),
      ),
    )
  const unityBuildError =
    !unityBuilding && unityBuildStatus?.state === 'error'
      ? unityBuildStatus
      : null

  const ship = project?.actions?.filter((a) => a.group === 'ship') || []
  const hotkeys = project?.actions?.filter((a) => a.group === 'hotkey') || []
  // Include group "qa" (and any other custom group) so actions like
  // api-noflags are visible — not only reachable via a port id match.
  const other =
    project?.actions?.filter(
      (a) =>
        !['main', 'ship', 'hotkey', ''].includes(a.group || '') &&
        a.group &&
        a.id !== 'selfqa',
    ) || []

  const [runId, setRunId] = useState('')
  const [shipId, setShipId] = useState('')
  useEffect(() => {
    if (isUnity) {
      // Unity: default to Unity.Dev (bridge + preview), then editor / live.
      setRunId(
        unityDev?.id ||
          unityEditor?.id ||
          unityPreview?.id ||
          runActions[0]?.id ||
          '',
      )
    } else {
      // Prefer Run + Expo (run_all) over plain Run when available.
      const prefer =
        runActions.find(
          (a) =>
            a.id === 'run_all' ||
            a.id === 'run-all' ||
            /run\s*\+\s*expo|run\s*and\s*expo|run\s*all/i.test(a.label),
        ) || runActions[0]
      setRunId(prefer?.id || '')
    }
    setShipId(ship[0]?.id || '')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset when project changes
  }, [project?.id, isUnity])

  const selectedRun =
    runActions.find((a) => a.id === runId) ||
    runActions.find(
      (a) =>
        a.id === 'run_all' ||
        a.id === 'run-all' ||
        /run\s*\+\s*expo|run\s*and\s*expo|run\s*all/i.test(a.label),
    ) ||
    runActions[0] ||
    null
  const selectedShip = ship.find((a) => a.id === shipId) || ship[0] || null

  async function doStop() {
    if (!project) return
    setBusy('Stop')
    setMsg('')
    try {
      await api.stop(project.id)
      setMsg('Stopped')
      await onRefresh()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  async function doRemove() {
    if (!project) return
    if (project.id === 'homebase') {
      setMsg('Home Base app cannot be removed')
      return
    }
    setBusy('Remove')
    setMsg('')
    try {
      await api.deleteProject(project.id)
      const next = projects.find((p) => p.id !== project.id)
      if (next) onSelect(next.id)
      setMsg('Removed from Home Base')
      await onRefresh()
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  async function handleAdded(result: AddProjectResult) {
    onSelect(result.projectId)
    await onRefresh()
    if (result.openGit) onOpenGit?.(result.projectId)
    else if (result.askAi) onAskAiWire?.(result.projectId)
  }

  async function doRun(action: ActionDef) {
    if (!project) return
    setBusy(action.label)
    setMsg('')
    try {
      const result = await api.action(project.id, action.id)
      const multi = result?.sessions?.map((s) => s.id).filter(Boolean) || []
      if (multi.length >= 2) {
        setMsg(`${action.label} started (split)`)
        onOpenShell(multi)
      } else if (result?.session?.id) {
        setMsg(`${action.label} started`)
        onOpenShell(result.session.id)
      } else if (multi.length === 1) {
        setMsg(`${action.label} started`)
        onOpenShell(multi[0])
      } else {
        setMsg(`${action.label} done`)
      }
      await onRefresh()
    } catch (e) {
      // Compose aborts (e.g. missing .env) surface here — stop looks Idle again.
      const detail = e instanceof Error ? e.message : String(e)
      setMsg(detail)
      await onRefresh()
    } finally {
      setBusy('')
    }
  }

  async function toggleRun() {
    if (!project || !selectedRun) return
    if (isRunning(project)) await doStop()
    else await doRun(selectedRun)
  }

  async function onPortTile(ps: PortTilePort) {
    if (!project) return
    try {
      const decision = decidePortTileClick({
        port: ps,
        actions: project.actions,
        location: window.location,
      })
      if (decision.kind === 'run') {
        await doRun(decision.action)
        return
      }
      if (decision.kind === 'open') {
        // One-shot: first hide from window.open is ignored; delayed lock if still hidden.
        suppressPinLockFor(3000)
        if (!openPortInNewTab(decision.href)) {
          setMsg(`Could not open ${decision.href} (popup blocked)`)
        }
        return
      }
      setMsg(decision.message)
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e))
    }
  }

  const pageClass = `hb-console-page hb-work-page hb-apps-page${embedded ? '' : ' hb-apps-standalone hb-enter'}`
  const brand = !embedded && (
    <header>
      <div className="hb-brand-rule" />
      <h1 className="font-display text-2xl md:text-3xl font-extrabold tracking-tight">
        <BrandTitle name={displayName} />
      </h1>
    </header>
  )

  if (!projects.length) {
    return (
      <div className={pageClass}>
        {brand}
        <LoadState
          loaded={projectsLoad.loaded}
          // Refresh errors after a good load show in the app chrome, not here.
          error={projectsLoad.loaded ? '' : projectsLoad.error}
          isEmpty
          label="Loading your apps…"
          errorTitle="Couldn’t load your apps."
          onRetry={projectsLoad.onRetry}
          empty={
            <section className="hb-surface hb-empty hb-work-empty">
              <WorkspaceDrawing kind="work" />
              <h2 className="hb-empty-title">No apps yet.</h2>
              <p>Add your first project.</p>
              <button
                type="button"
                className="hb-btn hb-btn-primary mt-2"
                onClick={() => setAddOpen(true)}
              >
                <ConsoleIcon name="add" />
                New workspace
              </button>
            </section>
          }
        />
        <AddProjectWizard
          open={addOpen}
          onClose={() => setAddOpen(false)}
          onAdded={(result) => {
            void handleAdded(result)
          }}
        />
      </div>
    )
  }

  if (!project) return null
  const running = isRunning(project)
  const portCount = project.ports.length

  return (
    <div className={pageClass}>
      {brand}

      <section className="hb-surface hb-work-panel hb-work-summary hb-apps-console">
        <div className="hb-apps-head">
          {embedded ? (
            <div className="hb-work-identity">
              <span className="hb-work-symbol"><ConsoleIcon name="work" /></span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="hb-apps-head-name truncate" title={project.name}>{project.name}</h1>
                  <span className="hb-apps-run-pill" data-running={running ? '1' : '0'}>
                    <span className={`hb-status-dot${running ? ' hb-status-dot--ok' : ''}`} aria-hidden />
                    {running ? 'Running' : 'Idle'}
                  </span>
                </div>
                <p className="hb-apps-head-path truncate" title={project.path}>{project.path}</p>
              </div>
            </div>
          ) : (
            <div className="min-w-0 space-y-1">
              <span className="hb-label">App</span>
              <ProjectSelect
                projects={projects}
                selectedId={project.id}
                onSelect={onSelect}
                className="w-full"
              />
            </div>
          )}
          <div className="hb-apps-manage">
            {project.id !== 'homebase' && (
              <HoldButton
                label={busy === 'Remove' ? '…' : 'Remove'}
                holdLabel="Hold…"
                holdMs={1200}
                tone="danger"
                disabled={!!busy}
                className="hb-work-compact"
                title="Hold to remove app from Home Base (keeps files on disk)"
                onConfirm={() => void doRemove()}
              />
            )}
            {!embedded && <IconBtn label="New workspace" onClick={() => setAddOpen(true)} />}
          </div>
          {!!portCount && (
            <div className="hb-apps-ports" role="group" aria-label="Project ports">
              {(
                project.portsStatus ||
                project.ports.map((p) => ({
                  id: p.id,
                  label: p.label,
                  port: p.port,
                  up: false,
                }))
              ).map((ps) => {
                // Same host the SPA was loaded from (VPN/LAN), not localhost.
                // Use a button (not <a target=_blank>): on iPhone/PWA an <a> can
                // same-tab navigate + pagehide → App PIN lock ("UI crashed").
                const href = `${location.protocol}//${location.hostname}:${ps.port}/`
                const match = (project.actions || []).find((a) => a.id === ps.id)
                const up = portUp(ps)
                const title = up
                  ? `Open ${href}`
                  : match
                    ? `Start ${match.label || match.id}`
                    : `${ps.label || ps.id} not listening`
                return (
                  <button
                    key={ps.id}
                    type="button"
                    title={title}
                    disabled={!!busy}
                    onClick={() => void onPortTile(ps)}
                    className="hb-port hb-apps-port"
                    data-up={up ? '1' : '0'}
                  >
                    <span className={`hb-status-dot${up ? ' hb-status-dot--ok' : ''}`} aria-hidden />
                    <span>:{ps.port}</span>
                    <span className="truncate">{ps.label || ps.id}</span>
                    {up && ps.id !== 'mcp-bridge' && <ConsoleIcon name="open" />}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {isUnity ? (
          <div className="hb-apps-unity space-y-2">
            <span className="hb-label">Unity</span>
            {unityBuilding ? (
              <p className="text-xs text-sky" role="status">
                building
              </p>
            ) : null}
            {unityBuildError ? (
              <p className="text-xs text-warn" role="status">
                {unityBuildError.message || 'WebGL build failed'}
                {unityBuildError.at ? (
                  <span className="text-mute">
                    {' '}
                    · {new Date(unityBuildError.at).toLocaleString()}
                  </span>
                ) : null}
              </p>
            ) : null}
            {webglDownReason ? (
              <p className="text-xs text-mute">{webglDownReason}</p>
            ) : null}
            <div className="hb-work-actions">
              {unityDev ? (
                <button
                  type="button"
                  disabled={!!busy || unityBuilding}
                  title={unityDev.hint || unityDev.label}
                  onClick={() => void doRun(unityDev)}
                  className="hb-btn hb-btn-primary"
                >
                  {busy === unityDev.label ? '…' : 'Unity.Dev'}
                </button>
              ) : unityEditor ? (
                <button
                  type="button"
                  disabled={!!busy || unityBuilding}
                  title={unityEditor.hint || unityEditor.label}
                  onClick={() => void doRun(unityEditor)}
                  className="hb-btn hb-btn-primary"
                >
                  {busy === unityEditor.label ? '…' : 'Editor bridge'}
                </button>
              ) : null}
              {unityBuild ? (
                <button
                  type="button"
                  disabled={!!busy || unityBuilding}
                  title={unityBuild.hint || unityBuild.label}
                  onClick={() => void doRun(unityBuild)}
                  className="hb-btn"
                >
                  {unityBuilding || busy === unityBuild.label
                    ? 'building…'
                    : 'Build WebGL'}
                </button>
              ) : null}
              {unityPreview ? (
                <button
                  type="button"
                  disabled={!!busy}
                  title={unityPreview.hint || unityPreview.label}
                  onClick={() => void doRun(unityPreview)}
                  className="hb-btn"
                >
                  {busy === unityPreview.label ? '…' : 'Live view'}
                </button>
              ) : null}
              {unityStop ? (
                <HoldButton
                  label={busy ? '…' : 'Stop bridge'}
                  holdLabel="Hold…"
                  holdMs={1200}
                  tone="danger"
                  disabled={!!busy}
                  title="Hold to stop Editor bridge"
                  onConfirm={() => void doRun(unityStop)}
                />
              ) : running ? (
                <HoldButton
                  label={busy ? '…' : 'Stop'}
                  holdLabel="Hold…"
                  holdMs={1200}
                  tone="danger"
                  disabled={!!busy}
                  title="Hold to stop project"
                  onConfirm={() => void toggleRun()}
                />
              ) : null}
            </div>
            <p className="text-xs text-mute">
              Unity.Dev starts bridge + preview together. Live view stops the
              bridge for each batchmode rebuild, then restarts it.
            </p>
          </div>
        ) : (
          runActions.length > 0 && (
            <div className="hb-apps-command">
              <div className="hb-panel-head">
                <span className="hb-label">Run</span>
                {running && <span className="text-xs text-mute">Hold Stop to confirm</span>}
              </div>
              <div className="hb-work-field-action">
                <select
                  value={selectedRun?.id || ''}
                  onChange={(e) => setRunId(e.target.value)}
                  disabled={!!busy || running}
                  aria-label="Run action"
                  className="hb-select"
                >
                  {runActions.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
                {running ? (
                  <HoldButton
                    label={busy ? '…' : 'Stop'}
                    holdLabel="Hold…"
                    holdMs={1200}
                    tone="danger"
                    disabled={!!busy}
                    title="Hold to stop project"
                    onConfirm={() => void toggleRun()}
                  />
                ) : (
                  <button
                    type="button"
                    disabled={!!busy || !selectedRun}
                    onClick={() => void toggleRun()}
                    className="hb-btn hb-btn-primary"
                  >
                    {busy ? '…' : 'Start'}
                  </button>
                )}
              </div>
            </div>
          )
        )}

        {ship.length > 0 && (
          <div className="hb-apps-command hb-apps-ship">
            <div className="hb-panel-head">
              <span className="hb-label">Ship</span>
              <span className="text-xs text-mute">Hold Ship to confirm</span>
            </div>
            <div className="hb-work-field-action">
              <select
                value={selectedShip?.id || ''}
                onChange={(e) => setShipId(e.target.value)}
                disabled={!!busy}
                aria-label="Ship action"
                className="hb-select"
              >
                {ship.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
              <HoldButton
                label={busy ? '…' : 'Ship'}
                holdLabel="Hold…"
                tone="ship"
                disabled={!!busy || !selectedShip}
                title={selectedShip?.hint || selectedShip?.label}
                onConfirm={async () => {
                  if (!selectedShip) return
                  await doRun(selectedShip)
                }}
              />
            </div>
          </div>
        )}

        {project.ownership && (
          <div className="hb-apps-ownership" data-ok={project.ownership.ok}>
            <ConsoleIcon name={project.ownership.ok ? 'shield' : 'contingency'} />
            <p>
              {project.ownership.ok
                ? `Ownership OK (${project.ownership.owner?.name || 'owner'})`
                : `Ownership: ${project.ownership.foreignCount} file${
                    project.ownership.foreignCount === 1 ? '' : 's'
                  } not owned by ${project.ownership.owner?.name || 'repo owner'}${
                    project.ownership.samples?.[0]
                      ? ` (e.g. ${project.ownership.samples[0]})`
                      : ''
                  }`}
            </p>
            <button
              type="button"
              disabled={!!busy}
              className="hb-btn hb-work-compact"
              title="Chown root-owned files back to the repo owner"
              onClick={() => {
                void (async () => {
                  setBusy('Fix ownership')
                  setMsg('')
                  try {
                    const r = await api.fixOwnership(project.id)
                    setMsg(
                      r.ok
                        ? `Ownership OK (repaired ${r.repair?.repaired || 0})`
                        : `Still foreign: ${r.ownership?.foreignCount || '?'}`,
                    )
                    await onRefresh()
                  } catch (e) {
                    setMsg(e instanceof Error ? e.message : String(e))
                  } finally {
                    setBusy('')
                  }
                })()
              }}
            >
              {busy === 'Fix ownership' ? '…' : 'Fix ownership'}
            </button>
          </div>
        )}

        {(busy || msg) && <p className="hb-work-feedback" role="status">{busy ? `Working… ${busy}` : msg}</p>}

        <WebGLPreview
          project={project}
          onBuildWebGL={
            unityBuild ? () => void doRun(unityBuild) : undefined
          }
        />
      </section>

      <CursorJobsPanel projectId={project.id} onRefresh={onRefresh} />

      {hotkeys.length > 0 && (
        <section className="hb-surface hb-work-panel hb-apps-shortcuts">
          <div>
            <h2>Shortcuts</h2>
            <p className="text-xs text-mute mt-1">
              Deploy, restart, and other one-tap commands — open Actions to run them.
            </p>
          </div>
          <button
            type="button"
            disabled={!!busy}
            onClick={() => setHotkeysOpen(true)}
            className="hb-btn hb-btn-ghost"
            aria-haspopup="dialog"
            aria-expanded={hotkeysOpen}
          >
            <ConsoleIcon name="list" />
            Actions
          </button>
        </section>
      )}

      {hotkeysOpen && (
        <div
          className="fixed inset-0 z-50 hb-overlay hb-dialog-overlay backdrop-blur-sm flex items-end sm:items-center justify-center"
          role="presentation"
          onClick={() => setHotkeysOpen(false)}
        >
          <div
            ref={hotkeysRef}
            className="hb-surface hb-dialog-panel w-full max-w-sm p-4 space-y-3"
            {...hotkeysProps}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="hb-panel-head">
              <h2>Shortcuts</h2>
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-work-compact"
                data-dialog-cancel
                onClick={() => setHotkeysOpen(false)}
              >
                Close
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {hotkeys.map((a) =>
                a.type === 'stop' || /restart/i.test(a.label) ? (
                  <HoldButton
                    key={a.id}
                    label={a.label}
                    holdLabel="Hold…"
                    holdMs={1200}
                    tone={a.type === 'stop' ? 'danger' : 'warn'}
                    disabled={!!busy}
                    className="!min-h-11 text-sm"
                    title={a.hint || `Hold to ${a.label}`}
                    onConfirm={() => {
                      setHotkeysOpen(false)
                      void (a.type === 'stop' ? doStop() : doRun(a))
                    }}
                  />
                ) : (
                  <button
                    key={a.id}
                    type="button"
                    disabled={!!busy}
                    title={a.hint || a.label}
                    onClick={() => {
                      setHotkeysOpen(false)
                      void doRun(a)
                    }}
                    className="hb-btn hb-btn-ghost !min-h-11 text-sm"
                  >
                    {a.label}
                  </button>
                ),
              )}
            </div>
          </div>
        </div>
      )}

      {[...groupBy(other)].map(([name, actions]) => (
        <section key={name} className="hb-surface hb-work-panel">
          <h2 className="capitalize">{name}</h2>
          <div className="hb-apps-extra">
            {actions.map((a) =>
              a.kind === 'ship' ? (
                <HoldButton
                  key={a.id}
                  label={a.label}
                  disabled={!!busy}
                  tone="ship"
                  onConfirm={() => doRun(a)}
                />
              ) : (
                <button
                  key={a.id}
                  type="button"
                  disabled={!!busy}
                  onClick={() => void doRun(a)}
                  className="hb-btn hb-btn-ghost"
                >
                  {a.label}
                </button>
              ),
            )}
          </div>
        </section>
      ))}

      <ExpoProjectPanel projectId={project.id} />

      <div className="hb-work-pair hb-apps-tools">
        <WebhookHealthPanel compact />
        <SelfQaPanel
          projectId={project.id}
          onRefresh={onRefresh}
          onOpenShell={(id) => onOpenShell(id)}
        />
      </div>

      <AddProjectWizard
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={(result) => {
          void handleAdded(result)
        }}
      />
    </div>
  )
}
