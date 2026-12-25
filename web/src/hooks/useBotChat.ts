'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyApprovalResolved,
  applyServerPendingApprovals,
  approvalActionsLocked,
  armApprovalNoticeClear,
  isApprovalExpiryNotice,
} from '../lib/approvalResolved'
import { api, wsUrl } from '../lib/api'
import { parseApprovalDraft } from '../lib/botDraftCard'
import type { ChatImage, ChatTab, PendingApproval } from '../lib/chatTypes'
import { filesPrompt, type DraftFile } from '../lib/botChatFiles'
import type {
  BotChatMode,
  BotChatParticipant,
  BotStep,
  BotWireMsg,
} from '../lib/botChatTypes'
import { normalizeBotChatMode } from '../lib/botChatTypes'
import {
  ackPendingMessage,
  applyBotStepRow,
  applyBotText,
  applyRoomStep,
  countBotConvo,
  dropPendingMessage,
  failPendingMessage,
  mergeBotWindow,
  prependBotHistory,
  removeBotMessage,
  settleBotMessages,
  upsertBotMessage,
} from '../lib/botChatStore'
import { projectBotChatMessages } from '../lib/projectBotChatMessages'
import { connectWithReconnect, type WsConnState } from '../lib/wsReconnect'
import { clearChatDraft, readChatDraft, writeChatDraft } from '../lib/uiPrefs'
import {
  HISTORY_LOAD_ERROR,
  HISTORY_PAGE_TIMEOUT_MS,
  createHistoryBackfillState,
  historyBackoffMs,
  historyBackfillBegin,
  historyBackfillChannelLost,
  historyBackfillPageArrived,
  historyBackfillRetryRequested,
  historyBackfillShouldRequest,
  historyBackfillTimedOut,
  resolveBotHistoryProgress,
} from '../lib/botHistoryBackfill'

export type UseBotChatOpts = {
  projectId: string
  chatId: string
  cwd?: string
  participants: BotChatParticipant[]
  group?: boolean
  /** Resolved model for sends (bot.model || botsDefaultModel || auto). */
  model: string
  chatMode: BotChatMode
  /** Floor page: open this Floor bot through the factory socket, not the Bots inbox. */
  factoryFloor?: { floorId: string; botId: string }
}

/** A bot that is working right now in this chat. */
export type BotWorker = { botId: string; msgId?: string; phase: string; since: number }

export type BotSudoPrompt = { id: string; command: string; prompt: string; hasVault: boolean }
export type BotSecretPrompt = { id: string; label: string; prompt: string; kind: 'password' | 'text' }
export type BotEmailPrompt = { id: string; to: string; subject: string; body: string }

/** How long an optimistic bubble may wait for the server before it is flagged. */
const SEND_ACK_MS = 12_000
/** Brief hold before showing idle, so a queued or double-check run does not flicker. */
const IDLE_SETTLE_MS = 450
/** While a run is live, this long without any event triggers a resync. */
const STALE_RESYNC_MS = 45_000

function newClientId(): string {
  return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Bots chat connection. The server is the source of truth: stream events name
 * the server message they belong to, snapshots are authoritative, and "is the
 * bot working" always comes from the server — so the view can lag, but it can
 * never get stuck thinking, double a reply, or lose a message silently.
 */
export function useBotChat(opts: UseBotChatOpts) {
  const { projectId, chatId, cwd, participants, group, model, chatMode, factoryFloor } = opts

  const [messages, setMessages] = useState<BotWireMsg[]>([])
  const [running, setRunning] = useState(false)
  const [workers, setWorkers] = useState<BotWorker[]>([])
  const [queued, setQueued] = useState(0)
  const [error, setError] = useState('')
  const [connState, setConnState] = useState<WsConnState>('connecting')
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([])
  /** Cards taken off the list on click, so a refused resolve can put them back. */
  const removedApprovalsRef = useRef(new Map<string, PendingApproval>())
  const pendingApprovalsRef = useRef(pendingApprovals)
  pendingApprovalsRef.current = pendingApprovals
  /** Clears the expiry toast / error line; the card keeps its own resolveError. */
  const expiryNoticeTimer = useRef<{ id: number | null }>({ id: null })
  const [draft, setDraft] = useState('')
  const [sudoPrompt, setSudoPrompt] = useState<BotSudoPrompt | null>(null)
  const [sudoBusy, setSudoBusy] = useState(false)
  const [sudoNote, setSudoNote] = useState('')
  const [secretPrompt, setSecretPrompt] = useState<BotSecretPrompt | null>(null)
  const [secretBusy, setSecretBusy] = useState(false)
  const [emailPrompt, setEmailPrompt] = useState<BotEmailPrompt | null>(null)
  const [emailBusy, setEmailBusy] = useState(false)
  const [historyFrom, setHistoryFrom] = useState(0)
  const [historyTotal, setHistoryTotal] = useState<number | null>(null)
  const [historyDone, setHistoryDone] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [historyTries, setHistoryTries] = useState(0)
  const [workspaceReady, setWorkspaceReady] = useState(false)

  const wsRef = useRef<WebSocket | null>(null)
  const chatIdRef = useRef(chatId)
  const projectIdRef = useRef(projectId)
  const messagesRef = useRef<BotWireMsg[]>([])
  const runningRef = useRef(false)
  const draftRef = useRef(draft)
  const draftChatRef = useRef({ projectId: '', chatId: '' })
  const idleTimerRef = useRef<number | null>(null)
  const ackTimersRef = useRef(new Map<string, number>())
  /** Sends the server has not confirmed yet (clientId → sent at). */
  const unackedRef = useRef(new Map<string, number>())
  const lastEventAtRef = useRef(Date.now())
  const historyFlightRef = useRef(false)
  const historyKeyRef = useRef('')
  const historyBackfillRef = useRef(createHistoryBackfillState())
  const queuedRef = useRef(0)

  const applyBackfillState = (next: ReturnType<typeof createHistoryBackfillState>) => {
    historyBackfillRef.current = next
    setHistoryError(next.error)
    setHistoryTries(next.tries)
  }

  chatIdRef.current = chatId
  projectIdRef.current = projectId
  messagesRef.current = messages
  runningRef.current = running
  // Typing updates draftRef directly. Copying React draft back on every render
  // would wipe keys that have not been committed to state.
  queuedRef.current = queued

  const sendWs = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }, [])

  const markRunning = useCallback(() => {
    if (idleTimerRef.current != null) {
      window.clearTimeout(idleTimerRef.current)
      idleTimerRef.current = null
    }
    if (!runningRef.current) {
      runningRef.current = true
      setRunning(true)
    }
  }, [])

  /** Go idle after a short hold — a follow-on run cancels it by calling markRunning. */
  const markIdleSoon = useCallback(() => {
    if (idleTimerRef.current != null) window.clearTimeout(idleTimerRef.current)
    idleTimerRef.current = window.setTimeout(() => {
      idleTimerRef.current = null
      // A message queued behind the turn that just ended is about to start.
      if (queuedRef.current > 0) return
      runningRef.current = false
      setRunning(false)
      setWorkers([])
      setMessages((prev) => settleBotMessages(prev))
    }, IDLE_SETTLE_MS)
  }, [])

  const clearAckTimer = useCallback((clientId: string) => {
    const t = ackTimersRef.current.get(clientId)
    if (t != null) window.clearTimeout(t)
    ackTimersRef.current.delete(clientId)
    unackedRef.current.delete(clientId)
  }, [])

  const armAckTimer = useCallback(
    (clientId: string) => {
      const prev = ackTimersRef.current.get(clientId)
      if (prev != null) window.clearTimeout(prev)
      unackedRef.current.set(clientId, Date.now())
      ackTimersRef.current.set(
        clientId,
        window.setTimeout(() => {
          ackTimersRef.current.delete(clientId)
          unackedRef.current.delete(clientId)
          // Never confirmed: say so on the bubble instead of pretending it went,
          // and ask the server what is really going on (clears a false "working").
          setMessages((prev) => failPendingMessage(prev, clientId))
          sendWs({ type: 'workspace' })
        }, SEND_ACK_MS),
      )
    },
    [sendWs],
  )

  const applyTab = useCallback(
    (tab: ChatTab) => {
      if (tab.id !== chatIdRef.current) return
      const incoming = (tab.messages || []) as unknown as BotWireMsg[]
      setMessages((prev) => {
        const merged = mergeBotWindow(prev, incoming)
        // Anything the snapshot confirmed no longer needs its ack timer.
        for (const m of incoming) if (m.clientId) clearAckTimer(m.clientId)
        const loaded = countBotConvo(merged)
        if (typeof tab.historyTotal === 'number' && Number.isFinite(tab.historyTotal)) {
          const p = resolveBotHistoryProgress({
            loaded,
            serverTotal: tab.historyTotal,
            done: typeof tab.historyFrom === 'number' && tab.historyFrom === 0,
          })
          setHistoryTotal(p.historyTotal)
          setHistoryFrom(p.historyFrom)
          setHistoryDone(p.historyDone)
        }
        return merged
      })
      setWorkspaceReady(true)
      if (tab.running) {
        markRunning()
        return
      }
      // A snapshot taken just before the server registered our send must not
      // flip the view to idle; once the send is confirmed, snapshots rule.
      if (unackedRef.current.size > 0) return
      if (runningRef.current) markIdleSoon()
    },
    [clearAckTimer, markIdleSoon, markRunning],
  )

  // Chat switch: reset everything that belongs to the previous chat.
  useEffect(() => {
    const prev = draftChatRef.current
    if (prev.projectId && prev.chatId && (prev.projectId !== projectId || prev.chatId !== chatId)) {
      writeChatDraft(prev.projectId, prev.chatId, draftRef.current)
    }
    draftChatRef.current = { projectId, chatId }
    for (const t of ackTimersRef.current.values()) window.clearTimeout(t)
    ackTimersRef.current.clear()
    unackedRef.current.clear()
    if (idleTimerRef.current != null) window.clearTimeout(idleTimerRef.current)
    idleTimerRef.current = null
    runningRef.current = false
    queuedRef.current = 0
    setMessages([])
    setRunning(false)
    setWorkers([])
    setQueued(0)
    historyFlightRef.current = false
    historyKeyRef.current = ''
    historyBackfillRef.current = createHistoryBackfillState()
    setHistoryFrom(0)
    setHistoryTotal(null)
    setHistoryDone(false)
    setHistoryError(null)
    setHistoryTries(0)
    setWorkspaceReady(false)
    if (expiryNoticeTimer.current.id != null) {
      window.clearTimeout(expiryNoticeTimer.current.id)
      expiryNoticeTimer.current.id = null
    }
    setError('')
    setPendingApprovals([])
    const restored = projectId && chatId ? readChatDraft(projectId, chatId) : ''
    draftRef.current = restored
    setDraft(restored)
    setSudoPrompt(null)
    setSudoBusy(false)
    setSudoNote('')
    setSecretPrompt(null)
    setSecretBusy(false)
    setEmailPrompt(null)
    setEmailBusy(false)
  }, [projectId, chatId])

  useEffect(
    () => () => {
      for (const t of ackTimersRef.current.values()) window.clearTimeout(t)
      if (idleTimerRef.current != null) window.clearTimeout(idleTimerRef.current)
      if (expiryNoticeTimer.current.id != null) window.clearTimeout(expiryNoticeTimer.current.id)
    },
    [],
  )

  // Drafts are written on blur, chat switch, hide, and unmount — not on every key.
  useEffect(() => {
    const flush = () => {
      const { projectId: pid, chatId: cid } = draftChatRef.current
      if (pid && cid) writeChatDraft(pid, cid, draftRef.current)
    }
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      flush()
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onHide)
    }
  }, [])

  // Askpass can land a pending file before the WS frame — poll so the sudo
  // card appears even when the global gate is suppressed or delayed.
  useEffect(() => {
    const pull = () => {
      void api
        .sudoStatus()
        .then((s) => {
          if (s.askpassWaiting && s.pending) {
            setSudoPrompt({
              id: String(s.pending.id || ''),
              command: String(s.pending.command || '').trim(),
              prompt: String(s.pending.prompt || '[sudo] password required'),
              hasVault: Boolean(s.cached || s.persistent || s.sessionCached),
            })
          } else {
            setSudoPrompt(null)
            setSudoBusy(false)
          }
        })
        .catch(() => undefined)
    }
    pull()
    const t = window.setInterval(pull, 1500)
    return () => window.clearInterval(t)
  }, [])

  useEffect(() => {
    if (!projectId || !chatId) return
    const handle = connectWithReconnect({
      url: () =>
        wsUrl(
          factoryFloor
            ? `/ws/factory-floor-chat?floor=${encodeURIComponent(factoryFloor.floorId)}&bot=${encodeURIComponent(factoryFloor.botId)}`
            : `/ws/cursor?project=${encodeURIComponent(projectId)}`,
        ),
      onState: (state) => {
        setConnState(state)
        if (state !== 'live' && historyBackfillRef.current.inFlight) {
          applyBackfillState(historyBackfillChannelLost(historyBackfillRef.current))
          historyFlightRef.current = false
          historyKeyRef.current = ''
        }
      },
      onOpen: (ws) => {
        wsRef.current = ws
        lastEventAtRef.current = Date.now()
        try {
          ws.send(JSON.stringify({ type: 'select', chatId }))
          // Every (re)connect starts from the server's own picture of the chat.
          ws.send(JSON.stringify({ type: 'workspace' }))
        } catch {
          /* ignore */
        }
      },
      onMessage: (ev) => {
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(ev.data as string) as Record<string, unknown>
        } catch {
          return
        }
        const type = String(msg.type || '')
        if (type === 'pong') return
        lastEventAtRef.current = Date.now()
        const msgChat = String(msg.chatId || '')
        const forUs = !msgChat || msgChat === chatIdRef.current

        if (type === 'workspace') {
          const tabs = (Array.isArray(msg.tabs) ? msg.tabs : []) as ChatTab[]
          const tab = tabs.find((t) => t.id === chatIdRef.current)
          if (tab) applyTab(tab)
          else setWorkspaceReady(true)
          if (Array.isArray(msg.pendingApprovals)) {
            const incoming = msg.pendingApprovals as PendingApproval[]
            setPendingApprovals((prev) => applyServerPendingApprovals(prev, incoming))
          }
          if (msg.configured === false) setError('Cursor key missing on this server.')
          return
        }

        if (type === 'tab') {
          const tab = msg.tab as ChatTab | undefined
          if (tab?.id) applyTab(tab)
          return
        }

        if (type === 'history' && forUs) {
          historyFlightRef.current = false
          historyKeyRef.current = ''
          applyBackfillState(historyBackfillPageArrived(historyBackfillRef.current))
          const batch = (Array.isArray(msg.messages) ? msg.messages : []) as BotWireMsg[]
          const total = Number(msg.total)
          setMessages((prev) => {
            const next = prependBotHistory(prev, batch)
            const loaded = countBotConvo(next)
            const p = resolveBotHistoryProgress({
              loaded,
              serverTotal: Number.isFinite(total) ? total : undefined,
              done: Boolean(msg.done),
              emptyOrRepeat: next === prev,
            })
            setHistoryTotal(p.historyTotal)
            setHistoryFrom(p.historyFrom)
            setHistoryDone(p.historyDone)
            return next
          })
          return
        }

        if (type === 'approval') {
          const rawConn =
            msg.connector && typeof msg.connector === 'object'
              ? (msg.connector as Record<string, unknown>)
              : null
          const missingSecrets = Array.isArray(rawConn?.missingSecrets)
            ? [
                ...new Set(
                  (rawConn.missingSecrets as unknown[])
                    .map((s) => String(s || '').trim().toUpperCase())
                    .filter(Boolean),
                ),
              ]
            : undefined
          const ap: PendingApproval = {
            id: String(msg.id || ''),
            kind: String(msg.kind || 'tool'),
            tool: String(msg.tool || 'tool'),
            detail: String(msg.detail || ''),
            command: msg.command ? String(msg.command) : undefined,
            cwd: msg.cwd ? String(msg.cwd) : undefined,
            chatId: msg.chatId ? String(msg.chatId) : undefined,
            createdAt: typeof msg.createdAt === 'number' ? msg.createdAt : Date.now() / 1000,
            ...(parseApprovalDraft(msg.draft) ? { draft: parseApprovalDraft(msg.draft) } : {}),
            ...(rawConn
              ? {
                  connector: {
                    botId: rawConn.botId ? String(rawConn.botId) : undefined,
                    connectorId: rawConn.connectorId ? String(rawConn.connectorId) : undefined,
                    connectorName: rawConn.connectorName ? String(rawConn.connectorName) : undefined,
                    transport: rawConn.transport ? String(rawConn.transport) : undefined,
                    ...(missingSecrets?.length ? { missingSecrets } : {}),
                  },
                }
              : {}),
          }
          if (ap.id) {
            setPendingApprovals((prev) => (prev.some((p) => p.id === ap.id) ? prev : [...prev, ap]))
          }
          return
        }
        if (type === 'approval-resolved' || type === 'approval-ack') {
          const id = String(msg.id || '')
          setPendingApprovals((prev) => {
            const removed = id ? removedApprovalsRef.current.get(id) : undefined
            const applied = applyApprovalResolved(prev, msg, removed)
            if (applied.notice) setError(applied.notice)
            else {
              if (id) removedApprovalsRef.current.delete(id)
              setError((cur) => (isApprovalExpiryNotice(cur) ? '' : cur))
            }
            armApprovalNoticeClear(
              applied.notice,
              setError,
              expiryNoticeTimer.current,
              (fn, ms) => window.setTimeout(fn, ms),
              (t) => window.clearTimeout(t),
            )
            return applied.pending
          })
          return
        }

        if (type === 'sudo-request') {
          setSudoPrompt({
            id: String(msg.id || ''),
            command: String(msg.command || msg.detail || '').trim(),
            prompt: String(msg.prompt || '[sudo] password required'),
            hasVault: Boolean(msg.hasPersistent || msg.hasSession || msg.cached),
          })
          setSudoBusy(false)
          setSudoNote('')
          return
        }
        if (type === 'sudo-ack') {
          setSudoBusy(false)
          if (msg.ok) {
            setSudoPrompt(null)
            setSudoNote(
              msg.cleared
                ? 'sudo vault cleared'
                : msg.denied
                  ? 'sudo denied'
                  : msg.allowed
                    ? 'sudo allowed'
                    : 'sudo password accepted',
            )
          } else {
            setError(String(msg.error || 'sudo failed'))
          }
          return
        }

        // Secure value for the shared browser — typed here, never stored in chat.
        if (type === 'browser-secret-request') {
          setSecretPrompt({
            id: String(msg.id || ''),
            label: String(msg.label || 'Secret'),
            prompt: String(msg.prompt || ''),
            kind: String(msg.kind || 'password') === 'text' ? 'text' : 'password',
          })
          setSecretBusy(false)
          return
        }
        if (type === 'browser-secret-ack') {
          setSecretBusy(false)
          if (msg.ok || msg.denied || msg.timedOut) setSecretPrompt(null)
          else setError(String(msg.error || 'Could not fill the secure value'))
          return
        }
        if (type === 'browser-email-request') {
          setEmailPrompt({
            id: String(msg.id || ''),
            to: String(msg.to || ''),
            subject: String(msg.subject || ''),
            body: String(msg.body || ''),
          })
          setEmailBusy(false)
          return
        }
        if (type === 'browser-email-ack') {
          setEmailBusy(false)
          if (msg.ok || msg.denied || msg.timedOut) setEmailPrompt(null)
          else setError(String(msg.error || 'Email was not sent'))
          return
        }

        if (!forUs) return

        if (type === 'send-ack') {
          const clientId = String(msg.clientId || '')
          if (clientId) {
            clearAckTimer(clientId)
            setMessages((prev) => ackPendingMessage(prev, clientId, msg.msgId ? String(msg.msgId) : undefined))
          }
          return
        }

        // ---- Team rooms: every bot owns its own server message ----
        if (type === 'room-msg') {
          const row = msg.msg as BotWireMsg | undefined
          if (!row?.id) return
          if (row.clientId) clearAckTimer(row.clientId)
          setMessages((prev) => upsertBotMessage(prev, row, msg.before ? String(msg.before) : undefined))
          return
        }
        if (type === 'room-delta') {
          const msgId = String(msg.msgId || '')
          if (!msgId) return
          const replace = msg.replace === true
          const text = String(replace ? msg.text ?? '' : msg.append ?? '')
          setMessages((prev) =>
            prev.some((m) => m.id === msgId) ? applyBotText(prev, { msgId, text, replace }) : prev,
          )
          return
        }
        if (type === 'room-step') {
          const step = msg.step as BotStep | undefined
          if (step?.id) setMessages((prev) => applyRoomStep(prev, String(msg.msgId || ''), step))
          return
        }
        if (type === 'room-remove') {
          setMessages((prev) => removeBotMessage(prev, String(msg.msgId || '')))
          return
        }
        if (type === 'room-state') {
          const list = (Array.isArray(msg.working) ? msg.working : []) as BotWorker[]
          setWorkers(list)
          if (msg.busy) markRunning()
          else if (runningRef.current && unackedRef.current.size === 0) markIdleSoon()
          return
        }

        // ---- One-to-one chats ----
        if (type === 'run') {
          markRunning()
          return
        }
        if (type === 'queued') {
          const waiting = Math.max(0, Number(msg.position) || 0)
          queuedRef.current = waiting
          setQueued(waiting)
          // Something is waiting for its turn, so the chat is still busy.
          if (waiting > 0) markRunning()
          return
        }
        if (type === 'text-delta' || type === 'text' || type === 'text-snapshot') {
          const msgId = String(msg.msgId || '')
          const text = String(msg.text || '')
          if (!msgId || !text) return
          markRunning()
          setMessages((prev) =>
            applyBotText(prev, {
              msgId,
              role: msg.role ? String(msg.role) : undefined,
              text,
              replace: type === 'text-snapshot',
            }),
          )
          return
        }
        if (type === 'tool-delta' || type === 'task-delta') {
          markRunning()
          const step = msg.step as BotStep | undefined
          const msgId = String(msg.msgId || '')
          if (step?.id && msgId) setMessages((prev) => applyBotStepRow(prev, msgId, step))
          return
        }
        if (
          type === 'thinking-delta' ||
          type === 'thinking-snapshot' ||
          type === 'thinking-completed' ||
          type === 'todo-delta' ||
          type === 'plan-delta' ||
          type === 'status-delta' ||
          type === 'shell-delta' ||
          type === 'file'
        ) {
          markRunning()
          return
        }

        if (type === 'done' || type === 'cancelled') {
          // The authoritative snapshot follows; hold briefly in case a queued
          // message or the double-check pass starts right behind this run.
          if (unackedRef.current.size === 0) markIdleSoon()
          return
        }

        if (type === 'error') {
          const clientId = String(msg.clientId || '')
          const forHistory =
            historyFlightRef.current &&
            (String(msg.request || msg.kind || '') === 'history' ||
              /history/i.test(String(msg.error || msg.message || '')))
          if (forHistory) {
            historyFlightRef.current = false
            historyKeyRef.current = ''
            applyBackfillState({
              ...historyBackfillRef.current,
              inFlight: false,
              error: HISTORY_LOAD_ERROR,
            })
          }
          if (clientId) {
            clearAckTimer(clientId)
            setMessages((prev) => failPendingMessage(prev, clientId))
          }
          if (!forHistory) setError(String(msg.error || msg.message || 'Run failed'))
          if (unackedRef.current.size === 0) markIdleSoon()
        }
      },
    })

    return () => {
      handle.dispose()
      wsRef.current = null
    }
  }, [projectId, chatId, factoryFloor?.floorId, factoryFloor?.botId, applyTab, clearAckTimer, markIdleSoon, markRunning])

  // A live run that goes quiet gets a resync instead of an endless spinner.
  useEffect(() => {
    if (!running) return
    const t = window.setInterval(() => {
      if (connState !== 'live') return
      if (Date.now() - lastEventAtRef.current < STALE_RESYNC_MS) return
      lastEventAtRef.current = Date.now()
      // Whatever we believed was queued is stale by now; the snapshot decides.
      queuedRef.current = 0
      setQueued(0)
      sendWs({ type: 'workspace' })
    }, 10_000)
    return () => window.clearInterval(t)
  }, [running, connState, sendWs])

  const utterances = useMemo(
    () => projectBotChatMessages(messages, { participants, group, running }),
    [messages, participants, group, running],
  )

  // Progressive backfill of older history. Timeouts retry (with backoff) twice,
  // then surface historyError; a dropped socket retries on reconnect.
  useEffect(() => {
    const loadedNow = () => countBotConvo(messagesRef.current)
    if (workspaceReady && (historyDone || historyFrom <= 0)) {
      if (!historyDone && historyFrom <= 0) {
        setHistoryDone(true)
        const loaded = loadedNow()
        if (typeof historyTotal === 'number' && loaded < historyTotal) setHistoryTotal(loaded)
      }
      return
    }
    if (
      workspaceReady &&
      typeof historyTotal === 'number' &&
      loadedNow() >= historyTotal
    ) {
      setHistoryFrom(0)
      setHistoryDone(true)
      setHistoryTotal(loadedNow())
      return
    }
    if (
      !historyBackfillShouldRequest(historyBackfillRef.current, {
        ready: workspaceReady,
        live: connState === 'live',
        done: historyDone,
      })
    ) {
      return
    }
    const oldest = messagesRef.current.find((m) => m.id && !m.pending)
    if (!oldest?.id) {
      setHistoryFrom(0)
      setHistoryDone(true)
      return
    }
    const key = `${chatIdRef.current}:${oldest.id}`
    const delay = historyBackoffMs(historyBackfillRef.current.tries)
    let timeoutTimer: number | undefined
    const startTimer = window.setTimeout(() => {
      if (historyBackfillRef.current.error || historyBackfillRef.current.inFlight) return
      historyKeyRef.current = key
      applyBackfillState(historyBackfillBegin(historyBackfillRef.current))
      historyFlightRef.current = true
      const ok = sendWs({
        type: 'history',
        chatId: chatIdRef.current,
        beforeId: oldest.id,
        limit: 40,
      })
      if (!ok) {
        applyBackfillState(historyBackfillChannelLost(historyBackfillRef.current))
        historyFlightRef.current = false
        historyKeyRef.current = ''
        return
      }
      timeoutTimer = window.setTimeout(() => {
        if (historyKeyRef.current !== key) return
        historyFlightRef.current = false
        historyKeyRef.current = ''
        applyBackfillState(historyBackfillTimedOut(historyBackfillRef.current))
      }, HISTORY_PAGE_TIMEOUT_MS)
    }, delay)
    return () => {
      window.clearTimeout(startTimer)
      if (timeoutTimer != null) window.clearTimeout(timeoutTimer)
    }
  }, [
    workspaceReady,
    connState,
    historyFrom,
    historyTotal,
    historyDone,
    historyError,
    historyTries,
    sendWs,
  ])

  const transmit = useCallback(
    (row: { clientId: string; text: string; images?: ChatImage[]; replyTo?: string; files?: DraftFile[] }) => {
      const ok = sendWs({
        type: 'send',
        prompt: row.text,
        model: String(model || 'auto').trim() || 'auto',
        mode: normalizeBotChatMode(chatMode),
        chatId: chatIdRef.current,
        cwd: cwd || undefined,
        queueIfBusy: true,
        clientId: row.clientId,
        ...(row.replyTo ? { replyTo: row.replyTo } : {}),
        ...(row.images?.length ? { images: row.images } : {}),
        ...(row.files?.length ? { files: row.files.map((f) => ({ name: f.name, data: f.data })) } : {}),
      })
      if (ok) armAckTimer(row.clientId)
      return ok
    },
    [armAckTimer, chatMode, cwd, model, sendWs],
  )

  const send = useCallback(
    (text?: string, images?: ChatImage[], replyTo?: string, files?: DraftFile[]) => {
      const imgs = Array.isArray(images) ? images.filter((i) => i?.data) : []
      const docs = Array.isArray(files) ? files.filter((f) => f?.data) : []
      let prompt = String(text ?? draftRef.current).trim()
      if (!prompt && imgs.length) {
        prompt =
          imgs.length === 1
            ? 'Please look at the attached image.'
            : `Please look at the ${imgs.length} attached images.`
      }
      if (!prompt && docs.length) prompt = filesPrompt(docs.length)
      if (!prompt) return false
      const clientId = newClientId()
      if (!transmit({ clientId, text: prompt, images: imgs, replyTo, files: docs })) {
        setError('Not connected — your message is still in the box. Try again in a moment.')
        return false
      }
      draftRef.current = ''
      setDraft('')
      clearChatDraft(projectIdRef.current, chatIdRef.current)
      setError('')
      setMessages((prev) => [
        ...prev,
        {
          id: `pending-${clientId}`,
          role: 'user',
          text: prompt,
          at: Date.now(),
          source: 'web',
          clientId,
          pending: true,
          ...(replyTo ? { replyTo } : {}),
          ...(imgs.length ? { images: imgs } : {}),
          ...(docs.length ? { uploadFiles: docs } : {}),
        },
      ])
      // Optimistic only until the server answers; it confirms or corrects.
      markRunning()
      return true
    },
    [markRunning, transmit],
  )

  /** Resend a bubble the server never confirmed (same id, so it cannot double). */
  const retrySend = useCallback(
    (clientId: string) => {
      const row = messagesRef.current.find((m) => m.pending && m.clientId === clientId)
      if (!row) return
      if (
        !transmit({
          clientId,
          text: String(row.text || ''),
          images: row.images,
          replyTo: row.replyTo,
          files: row.uploadFiles,
        })
      ) {
        setError('Still not connected — try again in a moment.')
        return
      }
      setError('')
      setMessages((prev) =>
        prev.map((m) => (m.pending && m.clientId === clientId ? { ...m, failed: false } : m)),
      )
      markRunning()
    },
    [markRunning, transmit],
  )

  const discardSend = useCallback(
    (clientId: string) => {
      clearAckTimer(clientId)
      setMessages((prev) => dropPendingMessage(prev, clientId))
    },
    [clearAckTimer],
  )

  const cancel = useCallback(() => {
    sendWs({ type: 'cancel', chatId: chatIdRef.current })
  }, [sendWs])

  const resolveApproval = useCallback(
    (id: string, allow: boolean) => {
      if (approvalActionsLocked(pendingApprovalsRef.current.find((p) => p.id === id))) return
      if (!sendWs({ type: 'approve', id, allow })) {
        setError('Not connected — the approval was not sent. Try again.')
        return
      }
      setPendingApprovals((prev) => {
        const card = prev.find((p) => p.id === id)
        if (card) removedApprovalsRef.current.set(id, card)
        return prev.filter((p) => p.id !== id)
      })
    },
    [sendWs],
  )

  const submitSudo = useCallback(
    (password: string, remember: boolean) => {
      const pw = String(password || '')
      if (!pw) return
      setSudoBusy(true)
      const ok = sendWs({
        type: 'sudo',
        password: pw,
        persistent: remember,
        id: sudoPrompt?.id || undefined,
        chatId: chatIdRef.current,
      })
      if (ok) return
      // WS down — REST vault still arms askpass for deploy/PTY.
      void api
        .setSudo(pw, { persistent: remember })
        .then(() => {
          setSudoBusy(false)
          setSudoPrompt(null)
          setSudoNote('sudo password accepted')
        })
        .catch((e) => {
          setSudoBusy(false)
          setError(e instanceof Error ? e.message : String(e))
        })
    },
    [sendWs, sudoPrompt?.id],
  )

  const allowSavedSudo = useCallback(() => {
    setSudoBusy(true)
    if (sendWs({ type: 'sudo_allow', id: sudoPrompt?.id || undefined })) return
    void api
      .allowSudo(sudoPrompt?.id || undefined)
      .then((r) => {
        setSudoBusy(false)
        if (r.ok === false) setError(r.error || 'No saved password')
        else setSudoPrompt(null)
      })
      .catch((e) => {
        setSudoBusy(false)
        setError(e instanceof Error ? e.message : String(e))
      })
  }, [sendWs, sudoPrompt?.id])

  const denySudo = useCallback(() => {
    if (!sendWs({ type: 'sudo_deny', id: sudoPrompt?.id || undefined })) {
      void api.denySudo(sudoPrompt?.id || undefined).catch(() => undefined)
    }
    setSudoPrompt(null)
    setSudoBusy(false)
  }, [sendWs, sudoPrompt?.id])

  const submitSecret = useCallback(
    (value: string) => {
      if (!secretPrompt || !value) return
      setSecretBusy(true)
      if (!sendWs({ type: 'browser_secret', id: secretPrompt.id, secret: value })) {
        setSecretBusy(false)
        setError('Not connected — the value was not sent. Try again.')
      }
    },
    [secretPrompt, sendWs],
  )

  const denySecret = useCallback(() => {
    sendWs({ type: 'browser_secret_deny', id: secretPrompt?.id || undefined })
    setSecretPrompt(null)
    setSecretBusy(false)
  }, [secretPrompt?.id, sendWs])

  const approveEmail = useCallback(
    (edit: { to: string; subject: string; body: string }) => {
      if (!emailPrompt) return
      setEmailBusy(true)
      if (!sendWs({ type: 'browser_email_approve', id: emailPrompt.id, ...edit })) {
        setEmailBusy(false)
        setError('Not connected — the email was not sent. Try again.')
      }
    },
    [emailPrompt, sendWs],
  )

  const denyEmail = useCallback(() => {
    sendWs({ type: 'browser_email_deny', id: emailPrompt?.id || undefined })
    setEmailPrompt(null)
    setEmailBusy(false)
  }, [emailPrompt?.id, sendWs])

  const retryHistory = useCallback(() => {
    applyBackfillState(historyBackfillRetryRequested())
    setHistoryDone(false)
    historyFlightRef.current = false
    historyKeyRef.current = ''
  }, [])

  const historyLoaded = countBotConvo(messages)

  return {
    utterances,
    rawMessages: messages,
    /** The server says a bot is working in this chat. */
    running,
    /** Team rooms: which bots are working, and on what. */
    workers,
    /** Operator messages waiting behind the current turn. */
    queued,
    error,
    setError,
    connState,
    pendingApprovals,
    draft,
    setDraft: (next: string | ((prev: string) => string)) => {
      setDraft((prev) => {
        const value = typeof next === 'function' ? next(prev) : next
        draftRef.current = value
        return value
      })
    },
    noteDraft: (text: string) => {
      draftRef.current = text
    },
    flushDraft: () => {
      const pid = projectIdRef.current
      const cid = chatIdRef.current
      if (pid && cid) writeChatDraft(pid, cid, draftRef.current)
    },
    send,
    retrySend,
    discardSend,
    cancel,
    resolveApproval,
    sudoPrompt,
    sudoBusy,
    sudoNote,
    submitSudo,
    allowSavedSudo,
    denySudo,
    secretPrompt,
    secretBusy,
    submitSecret,
    denySecret,
    emailPrompt,
    emailBusy,
    approveEmail,
    denyEmail,
    workspaceReady,
    historyTotal,
    historyLoaded,
    historyFrom,
    historyDone,
    historyError,
    retryHistory,
  }
}
