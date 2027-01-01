'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  addFactoryBot,
  archiveFactoryFloor,
  createFactoryFloor,
  fetchFactoryFloor,
  fetchFactoryInstance,
  fetchFloors,
  fetchCursorApprovals,
  fetchOwnerApprovals,
  type CursorApprovalCard,
  type FactoryOwnerApproval,
  restoreFactoryFloor,
  type FactoryFloor,
  type FactoryFloorDetail,
} from '../../lib/factoryApi'
import { useSceneRefresh } from '../../lib/sceneRefresh'
import { ConsoleIcon } from '../ConsoleIcon'
import { HomeIconButton } from '../HomeGlyph'
import { FloorBotsView } from './FloorBotsView'
import { FloorCreateDialog } from './FloorCreateDialog'
import { FloorList } from './FloorList'
import { FloorView } from './FloorView'
import { SpecReview } from './SpecReview'

function reviewIdFromRest(rest: string): string {
  return rest.startsWith('review/') ? rest.slice('review/'.length) : ''
}

function botIdFromRest(rest: string): string {
  if (rest === 'bots') return ''
  return rest.startsWith('bots/') ? rest.slice('bots/'.length) : ''
}

export function FactoryScene({
  floorId,
  factoryRest = '',
  projects,
  onHome,
  onOpenFloor,
  onFactoryRest,
  onCloseFloor,
}: {
  floorId: string
  factoryRest?: string
  projects: Array<{ id: string; name: string }>
  onHome: () => void
  onOpenFloor: (id: string) => void
  onFactoryRest?: (rest: string) => void
  onCloseFloor: () => void
}) {
  const [floors, setFloors] = useState<FactoryFloor[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [detail, setDetail] = useState<FactoryFloorDetail | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [instanceLocked, setInstanceLocked] = useState(false)
  const [error, setError] = useState('')
  const [listReady, setListReady] = useState(false)
  const [ownerApprovals, setOwnerApprovals] = useState<FactoryOwnerApproval[]>([])
  const [cursorCards, setCursorCards] = useState<CursorApprovalCard[]>([])
  const [detailReady, setDetailReady] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)
  const reload = () => setReloadToken((n) => n + 1)
  useSceneRefresh(reload)

  const loadList = useCallback(async () => {
    const res = await fetchFloors(showArchived)
    setFloors(res.floors)
  }, [showArchived])

  useEffect(() => {
    let cancelled = false
    void fetchFactoryInstance()
      .then((inst) => {
        if (!cancelled) setInstanceLocked(inst.isDevcon1Instance)
      })
      .catch(() => {
        if (!cancelled) setInstanceLocked(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    if (floorId) {
      setDetailReady(false)
      void fetchFactoryFloor(floorId)
        .then((res) => {
          if (!cancelled) {
            setDetail(res)
            setError('')
            setDetailReady(true)
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setDetail(null)
            setDetailReady(true)
            setError(err instanceof Error ? err.message : 'Could not open Floor')
          }
        })
      return () => {
        cancelled = true
      }
    }
    setDetail(null)
    setDetailReady(false)
    void fetchFloors(showArchived)
      .then((res) => {
        if (!cancelled) {
          setFloors(res.floors)
          setError('')
          setListReady(true)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setListReady(true)
          setError(err instanceof Error ? err.message : 'Could not load Floors')
        }
      })
    void fetchOwnerApprovals()
      .then((res) => {
        if (!cancelled) {
          setOwnerApprovals(
            res.requests.filter((row) => row.status === 'pending' || row.status === 'rejected'),
          )
        }
      })
      .catch(() => {
        if (!cancelled) setOwnerApprovals([])
      })
    void fetchCursorApprovals()
      .then((res) => {
        if (!cancelled) {
          setCursorCards((res.pending || []).filter((card) => card.kind === 'factory_spec_approve'))
        }
      })
      .catch(() => {
        if (!cancelled) setCursorCards([])
      })
    return () => {
      cancelled = true
    }
  }, [floorId, showArchived, reloadToken])

  const visibleFloors = showArchived ? floors : floors.filter((f) => f.status !== 'archived')
  const current = floorId && detail?.floor.id === floorId ? detail : null
  const reviewId = reviewIdFromRest(factoryRest)
  const botsOpen = factoryRest === 'bots' || factoryRest.startsWith('bots/')
  const selectedBotId = botIdFromRest(factoryRest)
  const openReview = (id: string, floor?: string) => {
    if (floor) onOpenFloor(floor)
    onFactoryRest?.(`review/${id}`)
  }

  async function changeArchive(id: string, restore: boolean) {
    try {
      await (restore ? restoreFactoryFloor(id) : archiveFactoryFloor(id))
      reload()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update Floor')
    }
  }

  return (
    <div className="hb-factory-page" key={floorId}>
      <div className="hb-console-page hb-enter">
        {reviewId ? (
          <SpecReview
            approvalId={reviewId}
            onHome={onHome}
            onBack={() => {
              if (floorId) onFactoryRest?.('')
              else onCloseFloor()
            }}
            onDecided={reload}
          />
        ) : botsOpen && current ? (
          <FloorBotsView
            floorId={floorId}
            floorName={current.floor.name}
            team={current.team}
            selectedBotId={selectedBotId}
            paused={current.paused === true}
            onHome={onHome}
            onBack={() => onFactoryRest?.('')}
            onSelectBot={(botId) => onFactoryRest?.(botId ? `bots/${botId}` : 'bots')}
          />
        ) : (
          <>
        {!current && !reviewId && (
          <header className="hb-area-head">
            <HomeIconButton onClick={onHome} />
            <h1>Factory</h1>
            {floorId ? (
              <button type="button" className="hb-btn" onClick={onCloseFloor}>
                <ConsoleIcon name="back" /> Floors
              </button>
            ) : (
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                data-testid="factory-create"
                onClick={() => setCreateOpen(true)}
              >
                <ConsoleIcon name="add" /> New Floor
              </button>
            )}
          </header>
        )}
        {error && (
          <p
            className="hb-state-error flex flex-wrap gap-2 items-center justify-between"
            role="alert"
          >
            {error}
            <button type="button" className="hb-btn hb-btn-sm" onClick={reload}>
              Try again
            </button>
          </p>
        )}
        {floorId && !current && !detailReady && (
          <p className="hb-empty" role="status">
            Opening this Floor…
          </p>
        )}
        {current && (
          <FloorView
            detail={current}
            instanceLocked={instanceLocked}
            reloadToken={reloadToken}
            onHome={onHome}
            onBack={onCloseFloor}
            onArchive={() => void changeArchive(floorId, false)}
            onRestore={() => void changeArchive(floorId, true)}
            onAdd={async (role, name) => {
              await addFactoryBot(floorId, role, name)
              reload()
            }}
            onReload={reload}
            onOpenBots={() => onFactoryRest?.('bots')}
            onReviewSpec={(id) => openReview(id, floorId)}
          />
        )}
        {!floorId && (ownerApprovals.length > 0 || cursorCards.length > 0) && (
          <section className="hb-surface p-3.5 space-y-2" data-testid="factory-owner-approvals">
            <h2 className="hb-label">Owner approvals</h2>
            <ul className="space-y-2">
              {ownerApprovals.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm">
                    Spec approval for floor {row.floorId} · {row.status}
                  </span>
                  <button
                    type="button"
                    className="hb-btn hb-btn-sm"
                    data-testid={`factory-owner-approval-review-${row.id}`}
                    onClick={() => openReview(row.id, row.floorId)}
                  >
                    Review spec
                  </button>
                </li>
              ))}
              {cursorCards.map((card) => (
                <li key={card.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm">{card.detail || 'Pending spec approval'}</span>
                  <button
                    type="button"
                    className="hb-btn hb-btn-sm"
                    data-testid={`factory-spec-card-review-${card.id}`}
                    onClick={() => {
                      if (card.specFloor && card.requestId) {
                        openReview(card.requestId, card.specFloor)
                        return
                      }
                      const match = ownerApprovals.find((row) => card.detail.includes(row.floorId))
                      if (match) openReview(match.id, match.floorId)
                    }}
                  >
                    Review spec
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {!floorId && (
          <>
            <div className="hb-factory-list-head">
              <h2 className="hb-label">Floors {listReady && `· ${visibleFloors.length}`}</h2>
              <label className="hb-factory-check">
                <input
                  type="checkbox"
                  checked={showArchived}
                  onChange={(e) => setShowArchived(e.target.checked)}
                />
                Show archived
              </label>
            </div>
            {!listReady ? (
              <p className="hb-empty" role="status">
                Loading Floors…
              </p>
            ) : error && floors.length === 0 ? null : (
              <FloorList
                floors={visibleFloors}
                onOpen={onOpenFloor}
                onRestore={(id) => void changeArchive(id, true)}
              />
            )}
          </>
        )}
          </>
        )}
      </div>
      <FloorCreateDialog
        key={createOpen ? 'open' : 'closed'}
        open={createOpen}
        instanceLocked={instanceLocked}
        projects={projects}
        onClose={() => setCreateOpen(false)}
        onCreate={async (body) => {
          const created = await createFactoryFloor(body)
          await loadList()
          onOpenFloor(created.floor.id)
        }}
      />
    </div>
  )
}
