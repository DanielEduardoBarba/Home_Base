'use client'

import type { FactoryFloorDetail } from '../../lib/factoryApi'
import { etaLabel, stageLabel } from '../../lib/factoryView'
import { FloorTeam } from './FloorTeam'

export function FloorView({
  detail,
  onBack,
  onArchive,
  onRestore,
  onAdd,
}: {
  detail: FactoryFloorDetail
  onBack: () => void
  onArchive: () => void
  onRestore: () => void
  onAdd: (role: string, name: string) => Promise<void>
}) {
  const { floor, progress, spend, spendCap, blocked, team } = detail
  const percent = progress?.percentVerified ?? 0
  return (
    <div className="flex flex-col gap-3 min-h-0">
      <header data-testid="floor-header" className="space-y-1">
        <button type="button" className="text-sm text-mute" onClick={onBack}>
          ← Floors
        </button>
        <h2 className="text-lg font-semibold flex items-center gap-2">
          {blocked ? <span className="hb-status-dot hb-status-dot--err" aria-label="Blocked" /> : null}
          {floor.name}
        </h2>
        <p className="text-sm text-mute" data-testid={`floor-stage-${floor.stage}`}>
          {stageLabel(floor.stage)}
        </p>
        <div className="h-2 rounded bg-black/10 overflow-hidden" aria-hidden>
          <div className="h-full bg-amber-700" style={{ width: `${Math.min(100, percent)}%` }} />
        </div>
        <p className="text-sm flex flex-wrap gap-x-3">
          <span data-testid="floor-percent">{percent}%</span>
          <span data-testid="floor-eta">{etaLabel(progress?.eta)}</span>
          <span>
            Spend {spend.tokens} tokens / {spend.turns} turns
          </span>
          {spendCap && spendCap.value != null ? (
            <span>
              Spend cap {spendCap.value}
              {spendCap.unit ? ` ${spendCap.unit}` : ''}
            </span>
          ) : null}
        </p>
      </header>
      <FloorTeam team={team} onAdd={onAdd} />
      <div className="flex gap-2">
        {floor.status === 'archived' ? (
          <button type="button" className="hb-btn" data-testid="floor-restore" onClick={onRestore}>
            Restore
          </button>
        ) : (
          <button type="button" className="hb-btn" data-testid="floor-archive" onClick={onArchive}>
            Archive
          </button>
        )}
      </div>
    </div>
  )
}
