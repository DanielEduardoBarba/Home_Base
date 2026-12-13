'use client'

import { useEffect, useState } from 'react'
import { AccessibleDialog } from '../AccessibleDialog'
import {
  fetchFactoryLedger,
  patchFactorySettings,
  postFactoryDanGate,
  postFactorySignoff,
  registerFactoryItems,
  type FactoryFloorDetail,
  type FactoryLedgerEntry,
} from '../../lib/factoryApi'
import { etaLabel, stageLabel } from '../../lib/factoryView'
import { formatStoredPercent, settingsSurface, spendCapDisplay } from '../../lib/factoryProgress'
import { FloorSettingsMenu } from './FloorSettingsMenu'
import { FloorTeam } from './FloorTeam'
import { FactoryPhase5Panel } from './FactoryPhase5Panel'
import { LedgerPanel } from './LedgerPanel'
import { ProgressView } from './ProgressView'
import { SignoffDialog } from './SignoffDialog'

/** Sources with no producer yet — show label instead of a silent 0. */
const USAGE_SOURCES_WITHOUT_PRODUCER = ['grok', 'other'] as const
const NO_DATA_SOURCE_YET = 'no data source yet'

export function formatFloorSourceToken(
  source: 'cursor' | 'grok' | 'other' | 'unknown',
  tokens: number | string | undefined,
): string {
  if (typeof tokens === 'string') return tokens
  const n = typeof tokens === 'number' ? tokens : 0
  if (
    n === 0 &&
    (USAGE_SOURCES_WITHOUT_PRODUCER as readonly string[]).includes(source)
  ) {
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
  onBack,
  onArchive,
  onRestore,
  onAdd,
  onReload,
}: {
  detail: FactoryFloorDetail
  instanceLocked: boolean
  reloadToken: number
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
        if (!cancel) setLedgerError(err instanceof Error ? err.message : 'Could not load the ledger')
      })
    return () => {
      cancel = true
    }
  }, [floor.id, filter, reloadToken])

  return (
    <div className="flex flex-col gap-3 min-h-0 min-w-0 max-w-full">
      <header data-testid="floor-header" className="space-y-1 min-w-0">
        <button type="button" className="text-sm text-mute" onClick={onBack}>
          ← Floors
        </button>
        <h2 className="text-lg font-semibold flex items-center gap-2 min-w-0">
          {blocked ? <span className="hb-status-dot hb-status-dot--err shrink-0" aria-label="Blocked" /> : null}
          <span className="truncate">{floor.name}</span>
        </h2>
        <p className="text-sm text-mute break-words">{stageLabel(floor.stage)}</p>
        {needsYou ? (
          <p className="text-sm break-words" role="status" data-testid="floor-needs-you">
            Needs you. {needsYouMessage || 'claims ledger damaged'}
          </p>
        ) : null}
        <div className="h-2 rounded bg-black/10 overflow-hidden" aria-hidden>
          <div
            className="h-full bg-amber-700"
            style={{ width: `${Math.min(100, progress?.percentVerified ?? 0)}%` }}
          />
        </div>
        <p className="text-sm flex flex-wrap gap-x-3 gap-y-1">
          <span data-testid="floor-percent">{percent} verified</span>
          <span data-testid="floor-eta">{etaLabel(progress?.eta)}</span>
          <span>
            Spend {spend.tokens} tokens / {spend.turns} turns
          </span>
          {cap ? <span className="break-words">{cap.text}</span> : <span>No spend cap shown</span>}
          {cap?.over ? (
            <span className="text-warn break-words">Above the shown cap. This does not block the Floor.</span>
          ) : null}
        </p>
        <p className="text-sm flex flex-wrap gap-x-3 gap-y-1" data-testid="floor-code-quality">
          <span>Code quality {codeQuality?.status === 'needs_you' ? 'needs you' : 'pass'}</span>
          {jobUsage ? (
            <span className="font-mono text-xs" data-testid="floor-job-usage">
              Job tokens {jobUsage.totalTokens}
              {jobUsage.complete ? '' : ' (incomplete)'}
              {jobUsage.overCap.length ? ` · ${jobUsage.overCap.length} over cap` : ''}
              {jobUsage.bySourceDisplay || jobUsage.bySource ? (
                <span data-testid="floor-job-usage-by-source">
                  {' '}
                  · by source cursor{' '}
                  {formatFloorSourceToken(
                    'cursor',
                    jobUsage.bySourceDisplay?.cursor ?? jobUsage.bySource?.cursor,
                  )}{' '}
                  / grok{' '}
                  {formatFloorSourceToken(
                    'grok',
                    jobUsage.bySourceDisplay?.grok ?? jobUsage.bySource?.grok,
                  )}{' '}
                  / other{' '}
                  {formatFloorSourceToken(
                    'other',
                    jobUsage.bySourceDisplay?.other ?? jobUsage.bySource?.other,
                  )}{' '}
                  / unknown{' '}
                  {formatFloorSourceToken(
                    'unknown',
                    jobUsage.bySourceDisplay?.unknown ?? jobUsage.bySource?.unknown,
                  )}
                </span>
              ) : null}
            </span>
          ) : null}
          {codeQuality?.status === 'needs_you'
            ? codeQuality.reasons.slice(0, 4).map((reason) => (
                <span key={reason} className="text-warn break-words">
                  {reason}
                </span>
              ))
            : null}
        </p>
        <div className="relative flex flex-wrap gap-2">
          <button
            type="button"
            className="hb-btn"
            data-testid="floor-settings-open"
            onClick={() => setSettingsOpen((v) => !v)}
          >
            Settings
          </button>
          <button
            type="button"
            className="hb-btn"
            data-testid="floor-signoff-open"
            onClick={() => setSignoffOpen(true)}
          >
            Sign off
          </button>
          {usageOverride ? (
            <span className="text-sm text-mute" data-testid="floor-usage-override">
              Usage pause override on
            </span>
          ) : showUsageOverrideApprove ? (
            <button
              type="button"
              className="hb-btn"
              data-testid="floor-usage-override-approve"
              disabled={usageBusy}
              onClick={() => {
                void clickUsagePauseOverrideApprove(floor.id, {
                  onReload,
                  setBusy: setUsageBusy,
                })
              }}
            >
              Allow start over usage pause
            </button>
          ) : null}
          {floor.status === 'archived' ? (
            <button type="button" className="hb-btn" data-testid="floor-restore" onClick={onRestore}>
              Restore
            </button>
          ) : (
            <button type="button" className="hb-btn" data-testid="floor-archive" onClick={() => setArchiveAsk(true)}>
              Archive
            </button>
          )}
          <FloorSettingsMenu
            key={`${String(floor.settings?.auditorRetries)}:${String(floor.settings?.recursiveMaxRounds)}:${String(floor.settings?.defaultModel)}`}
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
        </div>
      </header>
      <div className="hb-factory-floor-grid">
        <div className="min-w-0 flex flex-col gap-3">
          <ProgressView
            progress={progress}
            team={team}
            entries={entries}
            spend={spend}
            spendCap={spendCap}
            blocked={blocked}
            onRegister={async (stage, label) => {
              await registerFactoryItems(floor.id, stage, label)
              onReload()
            }}
          />
          <FloorTeam team={team} onAdd={onAdd} />
          <FactoryPhase5Panel
            floorId={floor.id}
            settings={floor.settings || {}}
            reloadToken={reloadToken}
          />
        </div>
        <div className="min-w-0">
          {ledgerError ? (
            <p className="text-sm text-danger break-words" role="alert">
              {ledgerError}
            </p>
          ) : null}
          <LedgerPanel
            entries={entries}
            kind={filter.kind}
            stage={filter.stage}
            actor={filter.actor}
            onChange={setFilter}
          />
        </div>
      </div>
      <AccessibleDialog
        open={archiveAsk}
        onClose={() => setArchiveAsk(false)}
        title="Archive this Floor?"
        label="Archive this Floor"
      >
        <p className="text-sm break-words">
          Archive hides this Floor from the list. The ledger and the Floor Manager stay. You can restore it
          from Show archived.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            data-testid="floor-archive-confirm"
            onClick={() => {
              setArchiveAsk(false)
              onArchive()
            }}
          >
            Archive Floor
          </button>
          <button type="button" className="hb-btn" onClick={() => setArchiveAsk(false)}>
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
