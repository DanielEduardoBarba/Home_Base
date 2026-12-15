'use client'

import { useEffect, useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import { ConsoleIcon } from '../ConsoleIcon'
import { HomeIconButton } from '../HomeGlyph'
import { SectionJump } from '../SectionJump'
import {
  fetchFactoryLedger,
  patchFactorySettings,
  postFactoryDanGate,
  postFactorySignoff,
  registerFactoryItems,
  type FactoryFloorDetail,
  type FactoryLedgerEntry,
} from '../../lib/factoryApi'
import { etaLabel, stageCountLabel, stageTitle } from '../../lib/factoryView'
import { phase5Visible } from '../../lib/factoryPhase5'
import { formatStoredPercent, settingsSurface, spendCapDisplay } from '../../lib/factoryProgress'
import { FloorSettingsMenu } from './FloorSettingsMenu'
import { FloorTeam } from './FloorTeam'
import { FactoryPhase5Panel } from './FactoryPhase5Panel'
import { LedgerPanel } from './LedgerPanel'
import { Criteria, FloorActivity, ProgressView } from './ProgressView'
import { SignoffDialog } from './SignoffDialog'
import { SpecDesignPanel } from './SpecDesignPanel'

/** Sources with no producer yet — show label instead of a silent 0. */
const USAGE_SOURCES_WITHOUT_PRODUCER = ['grok', 'other'] as const
const NO_DATA_SOURCE_YET = 'no data source yet'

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
}) {
  const {
    floor,
    progress,
    spend,
    spendCap,
    blocked,
    needsYou,
    needsYouMessage,
    team,
    jobUsage,
    codeQuality,
    usageOverride,
    usageStartGated,
  } = detail
  const showUsageOverrideApprove = !usageOverride && usageStartGated !== false
  const percent = formatStoredPercent(progress?.percentVerified ?? 0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [signoffOpen, setSignoffOpen] = useState(false)
  const [usageBusy, setUsageBusy] = useState(false)
  const [presentation, setPresentation] = useState<'sheet' | 'popover'>('sheet')
  const [entries, setEntries] = useState<FactoryLedgerEntry[]>([])
  const [filter, setFilter] = useState({ kind: '', stage: '', actor: '' })
  const [ledgerError, setLedgerError] = useState('')
  const [archiveAsk, setArchiveAsk] = useState(false)
  const cap = spendCapDisplay(spendCap, spend.tokens)
  const archived = floor.status === 'archived'
  const showProving = phase5Visible(floor.settings || {})
  const sections = [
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

  return (
    <div className="hb-floor">
      <header data-testid="floor-header" className="hb-floor-head">
        <div className="hb-floor-nav">
          {onHome && <HomeIconButton onClick={onHome} />}
          <button type="button" className="hb-back-link mr-auto" onClick={onBack}>
            <ConsoleIcon name="previous" /> Floors
          </button>
          <SectionJump label="Jump to" sections={sections} />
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
        />
        <div className="hb-floor-name">
          <h1>{floor.name}</h1>
          {floor.isDevcon1 && <span className="hb-tag">DevCon1</span>}
          {blocked && (
            <span className="hb-tag hb-tag--danger" aria-label="Blocked">
              Blocked
            </span>
          )}
          {archived && <span className="hb-tag">Archived</span>}
        </div>
        {needsYou && (
          <p className="hb-state-error" role="status" data-testid="floor-needs-you">
            Needs you. {needsYouMessage || 'claims ledger damaged'}
          </p>
        )}
        {codeQuality?.status === 'needs_you' && (
          <div className="hb-floor-warning">
            <strong>Code quality needs you</strong>
            {codeQuality.reasons.slice(0, 4).map((reason) => (
              <p key={reason}>{reason}</p>
            ))}
          </div>
        )}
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
        {usageOverride ? (
          <span className="hb-floor-warning" data-testid="floor-usage-override">
            Usage pause override on
          </span>
        ) : showUsageOverrideApprove ? (
          <button
            type="button"
            className="hb-btn hb-btn-warn justify-self-start"
            data-testid="floor-usage-override-approve"
            disabled={usageBusy}
            onClick={() => {
              void clickUsagePauseOverrideApprove(floor.id, { onReload, setBusy: setUsageBusy })
            }}
          >
            Allow start over usage pause
          </button>
        ) : null}
      </header>
      <div className="hb-factory-floor-grid">
        <Criteria
          progress={progress}
          onSignoff={() => setSignoffOpen(true)}
          onRegister={async (stage, label) => {
            await registerFactoryItems(floor.id, stage, label)
            onReload()
          }}
        />
        <FloorTeam team={team} entries={entries} onAdd={onAdd} />
      </div>
      {ledgerError && (
        <p className="hb-state-error" role="alert">
          {ledgerError}
        </p>
      )}
      <LedgerPanel
        entries={entries}
        kind={filter.kind}
        stage={filter.stage}
        actor={filter.actor}
        onChange={setFilter}
      />
      <SpecDesignPanel floorId={floor.id} />
      {showProving && (
        <details className="hb-surface hb-disclosure" id="floor-proving">
          <summary>
            <ConsoleIcon name="shield" /> Final proving &amp; change lanes
          </summary>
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
      <footer className="hb-floor-actions" id="floor-actions" tabIndex={-1}>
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
      </footer>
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
