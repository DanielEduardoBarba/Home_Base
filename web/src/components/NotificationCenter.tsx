import { useCallback, useEffect, useState } from 'react'
import { useAccessibleDialog } from '../lib/useAccessibleDialog'
import { api } from '../lib/api'
import { useNotify } from '../lib/NotifyContext'
import type { NotificationItem } from '../lib/types'
import { ConsoleIcon } from './ConsoleIcon'
import { HoldButton } from './HoldButton'
import { LoadState } from './LoadState'

const PAGE = 25

function levelDot(level: string): string {
  if (level === 'error') return 'bg-danger'
  if (level === 'warn') return 'bg-warn'
  if (level === 'success') return 'bg-ok'
  return 'bg-accent'
}

function AlertRow({
  n,
  onRead,
}: {
  n: NotificationItem
  onRead?: (id: string) => void
}) {
  return (
    <article
      className={`hb-surface p-3 ${n.category === 'security' ? 'hb-notify-security' : ''}`}
      data-unread={!n.read}
    >
      <div className="flex items-start gap-2">
        <span className={`mt-1 w-2 h-2 rounded-full shrink-0 ${levelDot(n.level)}`} />
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-sm">
            <span className="sr-only">{n.level}: </span>
            {n.title}
          </div>
          {n.body && <p className="text-mute text-[13px] leading-relaxed mt-1 whitespace-pre-wrap">{n.body}</p>}
          <div className="text-[11px] font-mono text-mute mt-2">
            {n.category} · {new Date(n.ts).toLocaleString()}
          </div>
        </div>
        {!n.read && onRead && (
          <button
            type="button"
            onClick={() => onRead(n.id)}
            className="hb-back-link text-accent shrink-0 px-2"
            aria-label={`Mark as read: ${n.title}`}
          >
            Read
          </button>
        )}
      </div>
    </article>
  )
}

function HistoryDrawer() {
  const { historyOpen, closeHistory } = useNotify()
  const [items, setItems] = useState<NotificationItem[]>([])
  const [total, setTotal] = useState(0)
  const [offset, setOffset] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [flash, setFlash] = useState('')

  const load = useCallback(async () => {
    if (!historyOpen) return
    setError('')
    setLoadError('')
    try {
      const data = await api.notifications({
        offset,
        limit: PAGE,
        history: true,
      })
      setItems(data.items)
      setTotal(data.total)
      setLoaded(true)
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [historyOpen, offset])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!historyOpen) setOffset(0)
  }, [historyOpen])

  async function clearOld() {
    try {
      await api.clearRead()
      setFlash('Cleared history')
      setTimeout(() => setFlash(''), 2000)
      if (offset) setOffset(0)
      else void load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const pages = Math.max(1, Math.ceil(total / PAGE))
  const page = Math.floor(offset / PAGE) + 1
  const { ref: historyRef, dialogProps: historyProps } = useAccessibleDialog<HTMLElement>({
    open: historyOpen,
    onClose: closeHistory,
    label: 'Alert history',
  })

  return (
    <>
      <div
        className="hb-drawer-backdrop"
        data-open={historyOpen}
        onClick={closeHistory}
        aria-hidden={!historyOpen}
        {...(!historyOpen ? { inert: true } : {})}
      />
      <aside
        ref={historyRef}
        className="hb-drawer"
        data-open={historyOpen}
        {...historyProps}
        {...(historyOpen ? { 'aria-label': 'Alert history' } : {})}
      >
        <div className="hb-drawer-head">
          <div>
            <h2>History</h2>
            <p className="text-xs text-mute mt-0.5">Read alerts</p>
          </div>
          <button type="button" className="text-mute text-sm px-2 py-1" data-dialog-cancel onClick={closeHistory}>
            Close
          </button>
        </div>
        <div className="px-3 py-2 flex items-center gap-2 border-b border-line/70">
          <HoldButton
            label="Clear history"
            holdLabel="hold to clear…"
            holdMs={1000}
            tone="danger"
            onConfirm={() => void clearOld()}
          />
          {flash && <p className="text-ok text-xs font-mono" role="status">{flash}</p>}
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5">
          {error && <p className="hb-state-error" role="alert">{error}</p>}
          <LoadState
            loaded={loaded}
            error={loadError}
            isEmpty={!items.length}
            label="Loading alerts…"
            errorTitle="Couldn’t load alerts."
            onRetry={() => void load()}
            empty={
              <div className="hb-empty">
                <ConsoleIcon name="archive" />
                No read alerts yet
              </div>
            }
          />
          {items.map((n) => (
            <AlertRow key={n.id} n={n} />
          ))}
        </div>
        <div className="shrink-0 border-t border-line/80 px-3 py-2.5 flex items-center justify-between text-xs font-mono text-mute">
          <button
            type="button"
            disabled={offset <= 0}
            onClick={() => setOffset((o) => Math.max(0, o - PAGE))}
            className="disabled:opacity-30 px-2.5 py-1.5 rounded-lg hover:bg-panel-2"
          >
            Prev
          </button>
          <span>
            {page}/{pages} · {total}
          </span>
          <button
            type="button"
            disabled={offset + PAGE >= total}
            onClick={() => setOffset((o) => o + PAGE)}
            className="disabled:opacity-30 px-2.5 py-1.5 rounded-lg hover:bg-panel-2"
          >
            Next
          </button>
        </div>
      </aside>
    </>
  )
}

export function NotificationCenter() {
  const {
    inboxOpen,
    closeInbox,
    inbox,
    unread,
    markOne,
    markAll,
    openHistory,
    unlockAudio,
  } = useNotify()

  const { ref: inboxRef, dialogProps: inboxProps } = useAccessibleDialog<HTMLDivElement>({
    open: inboxOpen,
    onClose: closeInbox,
    label: 'Notifications',
  })

  return (
    <>
      <div
        className="hb-inbox-backdrop"
        data-open={inboxOpen}
        onClick={closeInbox}
        aria-hidden={!inboxOpen}
        {...(!inboxOpen ? { inert: true } : {})}
      />
      <div
        ref={inboxRef}
        className="hb-inbox-panel"
        data-open={inboxOpen}
        {...inboxProps}
        {...(inboxOpen ? { 'aria-label': 'Notifications' } : {})}
      >
        <div className="hb-inbox-head">
          <div className="flex items-center gap-2 min-w-0">
            <h2>Alerts</h2>
            {unread > 0 && (
              <span className="hb-tag">
                {unread}<span className="sr-only"> unread</span>
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              className="text-accent font-semibold px-2 py-1"
              onClick={() => {
                unlockAudio()
                openHistory()
              }}
            >
              History
            </button>
            <button type="button" className="text-mute text-sm px-2 py-1" data-dialog-cancel onClick={closeInbox}>
              Close
            </button>
          </div>
        </div>

        {unread > 0 && (
          <div className="px-3 flex items-center border-b border-line/70">
            <button
              type="button"
              onClick={() => void markAll()}
              className="text-accent text-sm font-semibold px-2 min-h-11"
            >
              Mark all read
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5">
          {!inbox.length && (
            <div className="hb-empty">
              <ConsoleIcon name="bell" />
              <h3 className="hb-empty-title">Inbox empty</h3>
              <p>New alerts appear here. Open History to review read alerts.</p>
            </div>
          )}
          {inbox.map((n) => (
            <AlertRow key={n.id} n={n} onRead={(id) => void markOne(id)} />
          ))}
        </div>
      </div>
      <HistoryDrawer />
    </>
  )
}
