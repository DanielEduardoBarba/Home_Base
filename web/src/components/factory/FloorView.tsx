'use client'

import { useEffect, useRef, useState } from 'react'
import { api } from '../../lib/api'
import { AccessibleDialog } from '../AccessibleDialog'
import { ConsoleIcon } from '../ConsoleIcon'
import { HomeIconButton } from '../HomeGlyph'
import { SectionJump } from '../SectionJump'
import {
  fetchFactoryLedger,
  patchFactorySettings,
  pauseFactoryFloor,
  decideOwnerApproval,
  postFactoryDanGate,
  postFactoryFloorStart,
  postFactoryFloorWorkspace,
  postFactorySignoff,
  registerFactoryItems,
  resumeFactoryFloor,
  type FactoryFloorDetail,
  type FactoryLedgerEntry,
} from '../../lib/factoryApi'
import { etaLabel, filterFactoryTargets, stageCountLabel, stageTitle } from '../../lib/factoryView'
import { phase5Visible } from '../../lib/factoryPhase5'
import { formatStoredPercent, settingsSurface, spendCapDisplay } from '../../lib/factoryProgress'
import {
  stagePlain,
  builtSoFar,
  floorStatus,
  needsYouItems,
  useFactoryMode,
  type FactoryMode,
  type NeedsYouItem,
} from '../../lib/factorySimple'
import { idleReason } from '../../lib/factoryLive'
import { ActivityFeed, StageTrack, WorkingNow, useFloorLive } from './FloorLive'
import { FloorChat } from './FloorChat'
import { FloorSettingsMenu } from './FloorSettingsMenu'
import { FloorSimpleSettings } from './FloorSimpleSettings'
import { FloorTeam } from './FloorTeam'
import { FactoryPhase5Panel } from './FactoryPhase5Panel'
import { LedgerPanel } from './LedgerPanel'
import { Criteria, FloorActivity, ProgressView } from './ProgressView'
import { SignoffDialog } from './SignoffDialog'
import { SpecDesignPanel } from './SpecDesignPanel'

/** Sources with no producer yet — show label instead of a silent 0. */
const USAGE_SOURCES_WITHOUT_PRODUCER = ['grok', 'other'] as const
const NO_DATA_SOURCE_YET = 'no data source yet'

export const PAUSED_NOTICE = 'This Floor is paused. Resume to continue.'

/** Pause stops new work; a step already running finishes and still uses usage. */
export function pausedDetail(stepRunning: boolean): string {
  return stepRunning
    ? 'The step already running will finish and still uses usage. Nothing new starts.'
    : 'Nothing runs on this Floor while it is paused, including messages to its bots.'
}

export function formatFloorSourceToken(
  source: 'cursor' | 'grok' | 'other' | 'unknown',
  tokens: number | string | undefined,
): string {
  if (typeof tokens === 'string') return tokens
  const n = typeof tokens === 'number' ? tokens : 0
  if (n === 0 && (USAGE_SOURCES_WITHOUT_PRODUCER as readonly string[]).includes(source)) {
    return NO_DATA_SOURCE_YET
  }
  return String(n)
}

/** Allow start over usage pause — posts the Dan usage gate, then reloads. */
export async function clickUsagePauseOverrideApprove(
  floorId: string,
  opts: {
    onReload: () => void
    setBusy?: (busy: boolean) => void
    post?: typeof postFactoryDanGate
  },
): Promise<void> {
  opts.setBusy?.(true)
  try {
    await (opts.post ?? postFactoryDanGate)(floorId, 'usage')
    opts.onReload()
  } catch {
    /* ignore — button stays available */
  } finally {
    opts.setBusy?.(false)
  }
}

export function FloorView({
  detail,
  instanceLocked,
  reloadToken,
  onHome,
  onBack,
  onArchive,
  onRestore,
  onAdd,
  onReload,
  mode: forcedMode,
}: {
  detail: FactoryFloorDetail
  instanceLocked: boolean
  reloadToken: number
  onHome?: () => void
  onBack: () => void
  onArchive: () => void
  onRestore: () => void
  onAdd: (role: string, name: string) => Promise<void>
  onReload: () => void
  /** Fixes the mode (tests). Otherwise the per-browser choice, simple by default. */
  mode?: FactoryMode
}) {
  const {
    floor,
    progress,
    spend,
    spendCap,
    blocked,
    team,
    jobUsage,
    codeQuality,
    usageOverride,
  } = detail
  const [mode, setMode] = useFactoryMode(forcedMode)
  const advanced = mode === 'advanced'
  const percent = formatStoredPercent(progress?.percentVerified ?? 0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [signoffOpen, setSignoffOpen] = useState(false)
  const [usageBusy, setUsageBusy] = useState(false)
  const [presentation, setPresentation] = useState<'sheet' | 'popover'>('sheet')
  const [entries, setEntries] = useState<FactoryLedgerEntry[]>([])
  const [filter, setFilter] = useState({ kind: '', stage: '', actor: '' })
  const [ledgerError, setLedgerError] = useState('')
  const [archiveAsk, setArchiveAsk] = useState(false)
  const [gateAsk, setGateAsk] = useState<NeedsYouItem | null>(null)
  const ownerNoteRef = useRef<HTMLTextAreaElement | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const cap = spendCapDisplay(spendCap, spend.tokens)
  const archived = floor.status === 'archived'
  const paused = detail.paused === true
  const showProving = phase5Visible(floor.settings || {})
  const needs = needsYouItems(detail)
  const status = floorStatus(detail, needs.length)
  const built = builtSoFar(progress, entries)
  const live = useFloorLive(floor.id, onReload)
  const running = detail.work?.state === 'running'
  const [folders, setFolders] = useState<Array<{ id: string; name: string }> | null>(null)
  const [folder, setFolder] = useState('')

  // A finished job does not always write to the ledger, so ask while one runs.
  const reloadRef = useRef(onReload)
  reloadRef.current = onReload
  useEffect(() => {
    if (!running) return
    const t = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') reloadRef.current()
    }, 8000)
    return () => window.clearInterval(t)
  }, [running])

  function chooseFolder() {
    setFolder('')
    void run(async () => {
      const res = await api.projects()
      setFolders(filterFactoryTargets(res.projects).map((p) => ({ id: p.id, name: p.name })))
    })
  }
  const idle = idleReason(detail, needs)
  const sections = [
    { id: 'floor-chat', name: 'Chat & activity' },
    { id: 'floor-progress', name: 'Progress' },
    { id: 'floor-criteria', name: 'Criteria & sign-off' },
    { id: 'floor-team', name: `Team (${team.length})` },
    { id: 'floor-log', name: 'Ledger' },
    { id: 'floor-design', name: 'Spec, design & playground' },
    ...(showProving ? [{ id: 'floor-proving', name: 'Final proving & change lanes' }] : []),
    { id: 'floor-activity', name: 'Health, activity & job usage' },
    { id: 'floor-actions', name: archived ? 'Restore Floor' : 'Archive Floor' },
  ]

  useEffect(() => {
    const apply = () => setPresentation(settingsSurface(window.innerWidth))
    apply()
    window.addEventListener('resize', apply)
    return () => window.removeEventListener('resize', apply)
  }, [])

  useEffect(() => {
    let cancel = false
    void fetchFactoryLedger(floor.id, filter)
      .then((res) => {
        if (!cancel) {
          setEntries(res.entries)
          setLedgerError('')
        }
      })
      .catch((err: unknown) => {
        if (!cancel)
          setLedgerError(err instanceof Error ? err.message : 'Could not load the ledger')
      })
    return () => {
      cancel = true
    }
  }, [floor.id, filter, reloadToken])

  async function run(action: () => Promise<unknown>) {
    setActionBusy(true)
    setActionError('')
    try {
      await action()
      onReload()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Refused')
    } finally {
      setActionBusy(false)
    }
  }

  function onIdleAction() {
    switch (idle.action) {
      case 'start':
        void run(() => postFactoryFloorStart(floor.id))
        break
      case 'workspace':
        chooseFolder()
        break
      case 'resume':
        void run(() => resumeFactoryFloor(floor.id))
        break
      case 'restore':
        onRestore()
        break
      case 'dan_gate':
        if (idle.item) setGateAsk(idle.item)
        break
      case 'signoff':
        setSignoffOpen(true)
        break
      case 'usage':
        void clickUsagePauseOverrideApprove(floor.id, { onReload, setBusy: setUsageBusy })
        break
      case 'advanced':
        setMode('advanced')
        break
      default:
        onReload()
    }
  }

  const pauseButton = archived ? null : paused ? (
    <button
      type="button"
      className="hb-btn hb-btn-primary"
      data-testid="floor-resume"
      disabled={actionBusy}
      onClick={() => void run(() => resumeFactoryFloor(floor.id))}
    >
      Resume
    </button>
  ) : (
    <button
      type="button"
      className="hb-btn"
      data-testid="floor-pause"
      disabled={actionBusy}
      title="Stop all work on this Floor until you resume it"
      onClick={() => void run(() => pauseFactoryFloor(floor.id))}
    >
      Pause
    </button>
  )

  const usageButton = (
    <button
      type="button"
      className="hb-btn hb-btn-warn"
      data-testid="floor-usage-override-approve"
      disabled={usageBusy}
      onClick={() => {
        void clickUsagePauseOverrideApprove(floor.id, { onReload, setBusy: setUsageBusy })
      }}
    >
      Allow start over usage pause
    </button>
  )

  const floorActions = (
    <div className="hb-floor-actions" id="floor-actions" tabIndex={-1}>
      <div>
        <h2>Floor actions</h2>
        <p className="text-sm text-mute">
          {archived
            ? 'Return this Floor to the active list.'
            : 'Archiving keeps the ledger and Floor Manager.'}
        </p>
      </div>
      {archived ? (
        <button type="button" className="hb-btn" data-testid="floor-restore" onClick={onRestore}>
          Restore
        </button>
      ) : (
        <button
          type="button"
          className="hb-btn"
          data-testid="floor-archive"
          onClick={() => setArchiveAsk(true)}
        >
          <ConsoleIcon name="archive" /> Archive
        </button>
      )}
    </div>
  )

  return (
    <div className="hb-floor" data-mode={mode}>
      <header data-testid="floor-header" className="hb-floor-head">
        <div className="hb-floor-nav">
          {onHome && <HomeIconButton onClick={onHome} />}
          <button type="button" className="hb-back-link mr-auto" onClick={onBack}>
            <ConsoleIcon name="previous" /> Floors
          </button>
          {advanced && <SectionJump label="Jump to" sections={sections} />}
          <div className="hb-floor-mode" role="group" aria-label="View">
            <button
              type="button"
              className="hb-btn hb-btn-sm"
              aria-pressed={!advanced}
              data-testid="floor-mode-simple"
              onClick={() => setMode('simple')}
            >
              Simple
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-sm"
              aria-pressed={advanced}
              data-testid="floor-mode-advanced"
              onClick={() => setMode('advanced')}
            >
              Advanced
            </button>
          </div>
          {pauseButton}
          <button
            type="button"
            className="hb-btn"
            data-testid="floor-settings-open"
            aria-expanded={settingsOpen}
            aria-haspopup={presentation === 'sheet' ? 'dialog' : undefined}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <ConsoleIcon name="settings" /> Settings
          </button>
        </div>
        <FloorSettingsMenu
          open={settingsOpen}
          presentation={presentation}
          onClose={() => setSettingsOpen(false)}
          floorIsDevcon1={floor.isDevcon1}
          instanceLocked={instanceLocked}
          settings={floor.settings || {}}
          spendCap={spendCap}
          spendTokens={spend.tokens}
          onPatch={async (body) => {
            await patchFactorySettings(floor.id, body)
            onReload()
          }}
          simpleBody={
            advanced ? undefined : (
              <FloorSimpleSettings
                floorId={floor.id}
                settings={floor.settings || {}}
                preset={detail.preset}
                onApplied={onReload}
                onAdvanced={() => setMode('advanced')}
              />
            )
          }
        />
        <div className="hb-floor-name">
          <h1>{floor.name}</h1>
          {floor.isDevcon1 && <span className="hb-tag">DevCon1</span>}
          {paused && <span className="hb-tag hb-tag--warn">Paused</span>}
          {blocked && (
            <span className="hb-tag hb-tag--danger" aria-label="Blocked">
              Blocked
            </span>
          )}
          {archived && <span className="hb-tag">Archived</span>}
        </div>
        {paused && (
          <div className="hb-floor-warning hb-floor-paused" role="status" data-testid="floor-paused-notice">
            <span>
              {PAUSED_NOTICE} {pausedDetail(running)}
            </span>
            {pauseButton}
          </div>
        )}
        {actionError && (
          <p className="hb-state-error" role="alert">
            {actionError}
          </p>
        )}
        <WorkingNow
          team={team}
          live={live}
          idle={idle}
          idleBusy={actionBusy || usageBusy}
          onIdleAction={onIdleAction}
          step={
            running
              ? { label: stagePlain(floor.stage), since: detail.work?.startedAt, paused }
              : undefined
          }
        />
        <div className="hb-floor-status hb-surface" data-tone={status.tone} data-testid="floor-status">
          <strong role="status" aria-live="polite">
            {status.headline}
          </strong>
          <StageTrack stage={floor.stage} progress={progress} now={live.now || undefined} />
        </div>
        <ActivityFeed team={team} live={live} />
        <FloorChat
          floorId={floor.id}
          team={team}
          paused={paused}
          work={detail.work}
          workspaceProjectId={floor.workspaceProjectId}
          stage={floor.stage}
        />
        {usageOverride && (
          <span className="hb-floor-warning" data-testid="floor-usage-override">
            Usage pause override on
          </span>
        )}
        {detail.ownerApproval &&
          (detail.ownerApproval.status === 'pending' || detail.ownerApproval.status === 'rejected') && (
          <section
            className="hb-floor-needs hb-surface"
            data-testid="floor-owner-approval"
            aria-label="Owner spec approval"
          >
            <h2 className="hb-label">Owner approval</h2>
            <p className="text-sm break-words">
              The spec stage needs your approval before this Floor can move on.
              {detail.ownerApproval.status === 'rejected'
                ? ' You rejected this request. You can still approve it.'
                : ''}
            </p>
            <p className="text-xs text-mute">
              Request {detail.ownerApproval.id} · {detail.ownerApproval.stage} · project{' '}
              {detail.ownerApproval.projectId}
            </p>
            <label className="block text-xs text-mute mt-2">
              Note (optional)
              <textarea
                ref={ownerNoteRef}
                className="hb-input mt-1 w-full"
                data-testid="floor-owner-approval-note"
                rows={2}
                defaultValue=""
              />
            </label>
            <div className="flex flex-wrap gap-2 mt-2">
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                data-testid="floor-owner-approval-approve"
                disabled={actionBusy}
                onClick={() =>
                  void run(() =>
                    decideOwnerApproval(
                      detail.ownerApproval!.id,
                      'approve',
                      ownerNoteRef.current?.value.trim() || undefined,
                    ),
                  )
                }
              >
                Approve spec
              </button>
              <button
                type="button"
                className="hb-btn"
                data-testid="floor-owner-approval-reject"
                disabled={actionBusy || detail.ownerApproval.status === 'rejected'}
                onClick={() =>
                  void run(() =>
                    decideOwnerApproval(
                      detail.ownerApproval!.id,
                      'reject',
                      ownerNoteRef.current?.value.trim() || undefined,
                    ),
                  )
                }
              >
                Reject spec
              </button>
            </div>
          </section>
        )}
        {needs.length > 0 && (
          <section className="hb-floor-needs hb-surface" data-testid="floor-needs-you" aria-label="Needs you">
            <h2 className="hb-label">Needs you</h2>
            <ul>
              {needs.map((item) => (
                <li key={item.id} data-testid={`floor-need-${item.id}`}>
                  <div className="min-w-0">
                    <strong>{item.title}</strong>
                    <p className="text-sm break-words">
                      {item.id === 'ledger' ? `Needs you. ${item.body}` : item.body}
                    </p>
                    {item.note && <p className="text-xs text-mute">{item.note}</p>}
                  </div>
                  {item.action === 'usage' ? (
                    usageButton
                  ) : item.action === 'dan_gate' ? (
                    <button
                      type="button"
                      className="hb-btn hb-btn-primary"
                      data-testid={`floor-gate-${item.gate}`}
                      disabled={actionBusy}
                      onClick={() => setGateAsk(item)}
                    >
                      Review &amp; approve
                    </button>
                  ) : item.action === 'signoff' ? (
                    <button type="button" className="hb-btn" onClick={() => setSignoffOpen(true)}>
                      Record sign-off
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        )}
        {advanced && (
          <div className="hb-floor-overview hb-surface" id="floor-progress" tabIndex={-1}>
            <div className="hb-floor-metrics">
              <div>
                <h2 className="hb-label">Progress</h2>
                <strong data-testid="floor-percent">{percent} verified</strong>
                <span className="hb-meter" aria-hidden>
                  <span
                    style={{ width: `${Math.min(100, Math.max(0, progress.percentVerified))}%` }}
                  />
                </span>
              </div>
              <div>
                <span className="hb-label">Current stage</span>
                <strong>{stageTitle(floor.stage)}</strong>
                <span>{stageCountLabel(floor.stage)}</span>
              </div>
              <div>
                <span className="hb-label">ETA</span>
                <strong data-testid="floor-eta">{etaLabel(progress.eta)}</strong>
              </div>
              <div>
                <span className="hb-label">Spend</span>
                <strong>
                  {spend.tokens} tokens · {spend.turns} turns
                </strong>
                <span>{cap ? cap.text : 'No spend cap shown'}</span>
              </div>
            </div>
            {cap?.over && (
              <p className="hb-floor-warning">Above the shown cap. This does not block the Floor.</p>
            )}
            <ProgressView progress={progress} stage={floor.stage} />
          </div>
        )}
      </header>
      {!advanced && (
        <>
          <section className="hb-floor-built hb-surface" data-testid="floor-built" aria-label="Built so far">
            <h2 className="hb-label">Built so far</h2>
            {built.verifiedCount === 0 && built.stagesDone.length === 0 && built.merges === 0 ? (
              <p className="text-sm text-mute">Nothing verified yet. Checks show here as they pass.</p>
            ) : (
              <>
                <p className="text-sm">
                  {built.verifiedCount} check{built.verifiedCount === 1 ? '' : 's'} verified
                  {built.stagesDone.length ? ` · done: ${built.stagesDone.join(', ')}` : ''}
                  {built.merges ? ` · ${built.merges} merge${built.merges === 1 ? '' : 's'}` : ''}
                  {built.deploys ? ` · ${built.deploys} deploy${built.deploys === 1 ? '' : 's'}` : ''}
                </p>
                {built.verified.length > 0 && (
                  <ul className="text-sm">
                    {built.verified.map((label, i) => (
                      <li key={`${label}-${i}`}>{label}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            <p className="text-xs text-mute">
              Spend {spend.tokens} tokens · {spend.turns} turns{cap ? ` · ${cap.text}` : ''}
            </p>
          </section>
          <section className="hb-floor-asked hb-surface" aria-label="What you asked for">
            <h2 className="hb-label">What you asked for</h2>
            <p className="text-sm break-words whitespace-pre-wrap">{floor.idea}</p>
            {floor.wantToSee && (
              <>
                <h3 className="hb-label mt-2">What you want to see</h3>
                <p className="text-sm break-words whitespace-pre-wrap" data-testid="floor-want">
                  {floor.wantToSee}
                </p>
              </>
            )}
          </section>
          <p className="text-sm text-mute">
            Team, ledger, spec, design and health are in{' '}
            <button type="button" className="hb-link" onClick={() => setMode('advanced')}>
              Advanced
            </button>
            .
          </p>
          <details className="hb-surface hb-disclosure" data-testid="floor-more">
            <summary>More</summary>
            {floorActions}
          </details>
        </>
      )}
      {ledgerError && advanced && (
        <p className="hb-state-error" role="alert">
          {ledgerError}
        </p>
      )}
      {advanced && (
        <>
          <p className="hb-floor-hint">
            Criteria are the checks each stage must pass; QA or Ops record sign-offs. Team lists the
            bots working this Floor.
          </p>
          <div className="hb-factory-floor-grid">
            <Criteria
              progress={progress}
              onSignoff={() => setSignoffOpen(true)}
              onRegister={async (stage, label) => {
                await registerFactoryItems(floor.id, stage, label)
                onReload()
              }}
            />
            <FloorTeam
              team={team}
              entries={entries}
              working={Object.fromEntries(
                Object.entries(live.activity).map(([id, act]) => [id, act.working]),
              )}
              onAdd={onAdd}
            />
          </div>
          <p className="hb-floor-hint">
            The ledger is the Floor&apos;s record: every claim, sign-off and setting change, in order.
          </p>
          <LedgerPanel
            entries={entries}
            kind={filter.kind}
            stage={filter.stage}
            actor={filter.actor}
            onChange={setFilter}
          />
          <p className="hb-floor-hint">The spec, the design and a style playground for the screens.</p>
          <SpecDesignPanel floorId={floor.id} />
          {showProving && (
            <details className="hb-surface hb-disclosure" id="floor-proving">
              <summary>
                <ConsoleIcon name="shield" /> Final proving &amp; change lanes
              </summary>
              <p className="hb-floor-hint">
                Final proving re-checks the finished product; change lanes carry later fixes.
              </p>
              <FactoryPhase5Panel
                floorId={floor.id}
                settings={floor.settings || {}}
                reloadToken={reloadToken}
              />
            </details>
          )}
          <details className="hb-surface hb-disclosure" id="floor-activity">
            <summary>
              <ConsoleIcon name="progress" /> Health &amp; activity
              <span className="hb-tag" data-testid="floor-code-quality">
                Code quality {codeQuality?.status === 'needs_you' ? 'needs you' : 'pass'}
              </span>
            </summary>
            <p className="hb-floor-hint">Recent work, token use per job, and the code-quality result.</p>
            {codeQuality?.status === 'needs_you' && (
              <div className="hb-floor-warning">
                <strong>Code quality needs you</strong>
                {codeQuality.reasons.slice(0, 4).map((reason) => (
                  <p key={reason}>{reason}</p>
                ))}
              </div>
            )}
            {jobUsage && (
              <p className="font-mono text-xs mb-3" data-testid="floor-job-usage">
                Job tokens {jobUsage.totalTokens}
                {jobUsage.complete ? '' : ' (incomplete)'}
                {jobUsage.overCap.length ? ` · ${jobUsage.overCap.length} over cap` : ''}
                {jobUsage.bySourceDisplay || jobUsage.bySource ? (
                  <span data-testid="floor-job-usage-by-source">
                    {' · by source '}
                    {(['cursor', 'grok', 'other', 'unknown'] as const)
                      .map(
                        (source) =>
                          `${source} ${formatFloorSourceToken(source, jobUsage.bySourceDisplay?.[source] ?? jobUsage.bySource?.[source])}`,
                      )
                      .join(' / ')}
                  </span>
                ) : null}
              </p>
            )}
            <FloorActivity progress={progress} entries={entries} blocked={blocked} />
          </details>
          <footer>{floorActions}</footer>
        </>
      )}
      <AccessibleDialog
        open={gateAsk !== null}
        onClose={() => setGateAsk(null)}
        title={gateAsk?.title || 'Approve'}
        label={gateAsk?.title || 'Approve'}
        confirm
      >
        <p className="text-sm break-words">{gateAsk?.body}</p>
        <p className="text-xs text-mute break-words">
          This records your approval in the Floor ledger. It approves only this one step. Work then
          continues until something else needs you, and uses your Cursor usage.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="floor-gate-confirm"
            disabled={actionBusy}
            onClick={() => {
              const gate = gateAsk?.gate as 'brief' | 'spec' | 'plan' | undefined
              setGateAsk(null)
              if (gate) void run(() => postFactoryDanGate(floor.id, gate))
            }}
          >
            Approve
          </button>
          <button type="button" className="hb-btn" data-dialog-cancel onClick={() => setGateAsk(null)}>
            Cancel
          </button>
        </div>
      </AccessibleDialog>
      <AccessibleDialog
        open={folders !== null}
        onClose={() => setFolders(null)}
        title="Where should this Floor build?"
        label="Choose a project folder"
      >
        <p className="text-sm">The bots write their work into this project. You can start it next.</p>
        <select
          className="hb-input"
          aria-label="Project folder"
          data-testid="floor-folder-select"
          value={folder}
          onChange={(e) => setFolder(e.target.value)}
        >
          <option value="">Choose a project…</option>
          {(folders || []).map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="floor-folder-save"
            disabled={!folder || actionBusy}
            onClick={() => {
              setFolders(null)
              void run(() => postFactoryFloorWorkspace(floor.id, folder))
            }}
          >
            Use this folder
          </button>
          <button type="button" className="hb-btn" data-dialog-cancel onClick={() => setFolders(null)}>
            Cancel
          </button>
        </div>
      </AccessibleDialog>
      <AccessibleDialog
        open={archiveAsk}
        onClose={() => setArchiveAsk(false)}
        title="Archive this Floor?"
        label="Archive this Floor"
        confirm
      >
        <p className="text-sm break-words">
          Archive hides this Floor from the list. The ledger and the Floor Manager stay. You can
          restore it from Show archived.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="hb-btn hb-btn-warn"
            data-testid="floor-archive-confirm"
            onClick={() => {
              setArchiveAsk(false)
              onArchive()
            }}
          >
            Archive Floor
          </button>
          <button
            type="button"
            className="hb-btn"
            data-dialog-cancel
            onClick={() => setArchiveAsk(false)}
          >
            Cancel
          </button>
        </div>
      </AccessibleDialog>
      <SignoffDialog
        open={signoffOpen}
        items={progress.items || []}
        onClose={() => setSignoffOpen(false)}
        onSubmit={async (body) => {
          await postFactorySignoff(floor.id, body)
          onReload()
        }}
      />
    </div>
  )
}
