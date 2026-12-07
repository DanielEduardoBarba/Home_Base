'use client'

import type { FactoryFloor } from '../../lib/factoryApi'
import { etaLabel, stageLabel } from '../../lib/factoryView'

export function FloorList({
  floors,
  onOpen,
}: {
  floors: FactoryFloor[]
  onOpen: (id: string) => void
}) {
  if (!floors.length) {
    return (
      <p className="text-sm text-mute px-1" data-testid="factory-empty">
        No Floors yet. A Floor is one product: a team, a ledger, and progress. Create one to add a Floor
        Manager. Those bots stay out of the Bots list.
      </p>
    )
  }
  return (
    <div className="hb-factory-list" data-testid="factory-floor-list">
      <ul className="flex flex-col gap-2">
        {floors.map((floor) => {
          const percent = floor.progress?.percentVerified ?? 0
          const eta = etaLabel(floor.progress?.eta)
          return (
            <li key={floor.id}>
              <button
                type="button"
                data-testid="factory-floor-row"
                className="w-full text-left hb-surface px-3 py-2 flex flex-col gap-1"
                onClick={() => onOpen(floor.id)}
              >
                <span className="flex items-center gap-2 min-w-0">
                  {floor.blocked ? (
                    <span className="hb-status-dot hb-status-dot--err shrink-0" aria-label="Blocked" />
                  ) : null}
                  <span className="font-medium truncate">{floor.name}</span>
                  {floor.isDevcon1 ? (
                    <span className="text-[10px] uppercase tracking-wide text-mute">DevCon1</span>
                  ) : null}
                  {floor.status === 'archived' ? (
                    <span className="text-[10px] uppercase tracking-wide text-mute">Archived</span>
                  ) : null}
                </span>
                <span className="text-xs text-mute" data-testid={`floor-stage-${floor.stage}`}>
                  {stageLabel(floor.stage)}
                </span>
                <span className="h-1.5 rounded bg-black/10 overflow-hidden" aria-hidden>
                  <span className="block h-full bg-amber-700" style={{ width: `${Math.min(100, percent)}%` }} />
                </span>
                <span className="text-xs text-mute flex flex-wrap gap-x-3">
                  <span data-testid="floor-percent">{percent}%</span>
                  <span data-testid="floor-eta">{eta}</span>
                  {floor.spend ? <span>Spend {floor.spend.tokens} tokens</span> : null}
                  {floor.spendCap && floor.spendCap.value != null ? (
                    <span>
                      Spend cap {floor.spendCap.value}
                      {floor.spendCap.unit ? ` ${floor.spendCap.unit}` : ''}
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
