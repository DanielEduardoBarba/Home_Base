'use client'

import { useCallback, useEffect, useState } from 'react'
import {
  addFactoryBot,
  archiveFactoryFloor,
  createFactoryFloor,
  fetchFactoryFloor,
  fetchFactoryInstance,
  fetchFloors,
  restoreFactoryFloor,
  type FactoryFloor,
  type FactoryFloorDetail,
} from '../../lib/factoryApi'
import { FloorCreateDialog } from './FloorCreateDialog'
import { FloorList } from './FloorList'
import { FloorView } from './FloorView'
import { SpecDesignPanel } from './SpecDesignPanel'

export function FactoryScene({
  floorId,
  projects,
  onHome,
  onOpenFloor,
  onCloseFloor,
}: {
  floorId: string
  projects: Array<{ id: string; name: string }>
  onHome: () => void
  onOpenFloor: (id: string) => void
  onCloseFloor: () => void
}) {
  const [floors, setFloors] = useState<FactoryFloor[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [detail, setDetail] = useState<FactoryFloorDetail | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [instanceLocked, setInstanceLocked] = useState(false)
  const [error, setError] = useState('')
  const [listReady, setListReady] = useState(false)
  const [detailReady, setDetailReady] = useState(false)
  const [reloadToken, setReloadToken] = useState(0)

  const loadList = useCallback(async () => {
    const res = await fetchFloors(showArchived)
    setFloors(res.floors)
  }, [showArchived])

  const loadDetail = useCallback(async (id: string) => {
    const res = await fetchFactoryFloor(id)
    setDetail(res)
  }, [])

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
      void loadDetail(floorId)
        .then(() => {
          if (!cancelled) {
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
    void loadList()
      .then(() => {
        if (!cancelled) {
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
    return () => {
      cancelled = true
    }
  }, [floorId, loadDetail, loadList, reloadToken])

  return (
    <div className="hb-factory-page">
      <div className="flex items-center justify-between gap-2">
        <button type="button" className="text-sm" onClick={onHome}>
          Home
        </button>
        <h1 className="text-base font-semibold">Factory</h1>
        {!floorId ? (
          <button type="button" className="hb-btn" data-testid="factory-create" onClick={() => setCreateOpen(true)}>
            Create
          </button>
        ) : (
          <span />
        )}
      </div>
      {error ? (
        <p className="text-sm text-danger break-words" role="alert">
          {error}{' '}
          <button type="button" className="hb-btn text-sm" onClick={() => setReloadToken((n) => n + 1)}>
            Try again
          </button>
        </p>
      ) : null}
      {floorId && !detail && !detailReady ? (
        <p className="text-sm text-mute" role="status">
          Opening this Floor…
        </p>
      ) : null}
      {floorId && detail ? (
        <>
        <FloorView
          detail={detail}
          instanceLocked={instanceLocked}
          reloadToken={reloadToken}
          onBack={onCloseFloor}
          onArchive={() => {
            void archiveFactoryFloor(floorId).then(() => loadDetail(floorId))
          }}
          onRestore={() => {
            void restoreFactoryFloor(floorId).then(() => loadDetail(floorId))
          }}
          onAdd={async (role, name) => {
            await addFactoryBot(floorId, role, name)
            await loadDetail(floorId)
          }}
          onReload={() => setReloadToken((n) => n + 1)}
        />
        <SpecDesignPanel floorId={detail.floor.id} />
        </>
      ) : null}
      {!floorId ? (
        <>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
            />
            Show archived
          </label>
          {!listReady ? (
            <p className="text-sm text-mute" role="status">
              Loading Floors…
            </p>
          ) : error && floors.length === 0 ? null : (
            <FloorList
              floors={showArchived ? floors : floors.filter((f) => f.status !== 'archived')}
              onOpen={onOpenFloor}
            />
          )}
          {showArchived
            ? floors
                .filter((f) => f.status === 'archived')
                .map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className="hb-btn text-sm"
                    data-testid="floor-restore"
                    onClick={() => {
                      void restoreFactoryFloor(f.id).then(() => loadList())
                    }}
                  >
                    Restore {f.name}
                  </button>
                ))
            : null}
        </>
      ) : null}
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
