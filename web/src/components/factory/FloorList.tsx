'use client'

import type { FactoryFloor } from '../../lib/factoryApi'
import { etaText } from '../../lib/factoryLive'
import { formatStoredPercent } from '../../lib/factoryProgress'
import { stagePlain } from '../../lib/factorySimple'
import { stageCountLabel } from '../../lib/factoryView'
import { ConsoleIcon } from '../ConsoleIcon'
import { WorkspaceDrawing } from '../WorkspaceDrawing'
import { FloorBotFace } from './FloorBotFace'
import { useBotsWorking } from './FloorLive'

const FACES_SHOWN = 5

export function FloorList({
  floors,
  onOpen,
  onRestore,
}: {
  floors: FactoryFloor[]
  onOpen: (id: string) => void
  onRestore: (id: string) => void
}) {
  const working = useBotsWorking(floors.length > 0)
  if (!floors.length) {
    return (
      <div className="hb-factory-empty hb-empty hb-surface" data-testid="factory-empty">
        <WorkspaceDrawing kind="factory" />
        <h2>Start with one product</h2>
        <p>
          Choose <strong>New Floor</strong> and describe your idea. Your Floor Manager and team work
          here, separate from the Bots list.
        </p>
      </div>
    )
  }
  return (
    <div className="hb-factory-list" data-testid="factory-floor-list">
      <ul>
        {floors.map((floor) => {
          const percent = floor.progress?.percentVerified ?? 0
          const eta = etaText(floor.progress)
          const team = [...(floor.team || [])].sort(
            (a, b) => Number(working[b.id] === true) - Number(working[a.id] === true),
          )
          const busy = team.filter((bot) => working[bot.id]).length
          return (
            <li
              key={floor.id}
              className="hb-surface hb-floor-row"
              data-archived={floor.status === 'archived'}
            >
              <button
                type="button"
                data-testid="factory-floor-row"
                className="hb-floor-link"
                onClick={() => onOpen(floor.id)}
              >
                <span className="hb-floor-symbol">
                  <ConsoleIcon name="factory" />
                </span>
                <span className="min-w-0">
                  <span className="hb-floor-name">
                    <strong>{floor.name}</strong>
                    {floor.isDevcon1 && <span className="hb-tag">DevCon1</span>}
                    {floor.status === 'archived' && <span className="hb-tag">Archived</span>}
                    {floor.paused && floor.status !== 'archived' && (
                      <span className="hb-tag hb-tag--warn" data-testid="floor-row-paused">
                        Paused
                      </span>
                    )}
                    {floor.blocked && (
                      <span className="hb-tag hb-tag--danger" aria-label="Blocked">
                        Blocked
                      </span>
                    )}
                  </span>
                  <span className="hb-floor-stage-label" data-testid={`floor-stage-${floor.stage}`}>
                    {stagePlain(floor.stage)} · step {stageCountLabel(floor.stage)}
                  </span>
                  {team.length > 0 && (
                    <span className="hb-floor-row-faces" data-testid="floor-row-faces">
                      {team.slice(0, FACES_SHOWN).map((bot) => (
                        <FloorBotFace key={bot.id} bot={bot} size={22} live={working[bot.id] === true} />
                      ))}
                      <span>
                        {busy ? `${busy} working` : `${team.length} bot${team.length === 1 ? '' : 's'}`}
                      </span>
                    </span>
                  )}
                </span>
                <span className="hb-floor-progress">
                  <span className="flex justify-between gap-2 flex-wrap">
                    <span data-testid="floor-percent">{formatStoredPercent(percent)} verified</span>
                    <span className="text-mute" data-testid="floor-eta">
                      {eta}
                    </span>
                  </span>
                  <span className="hb-meter" aria-hidden>
                    <span style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
                  </span>
                </span>
                <span className="hb-floor-cost">
                  {floor.spend ? <span>Spend {floor.spend.tokens} tokens</span> : null}
                  {floor.spendCap && floor.spendCap.value != null ? (
                    <span>
                      Spend cap {floor.spendCap.value}
                      {floor.spendCap.unit ? ` ${floor.spendCap.unit}` : ''}
                    </span>
                  ) : null}
                </span>
                <ConsoleIcon name="next" />
              </button>
              {floor.status === 'archived' && (
                <button
                  type="button"
                  className="hb-btn hb-btn-sm"
                  data-testid="floor-restore"
                  aria-label={`Restore ${floor.name}`}
                  onClick={() => onRestore(floor.id)}
                >
                  Restore
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
