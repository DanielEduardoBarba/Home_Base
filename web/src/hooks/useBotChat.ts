'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, wsUrl } from '../lib/api'
import { mergeChatMessages } from '../lib/chatMerge'
import type { ChatMsg, ChatTab, PendingApproval } from '../lib/chatTypes'
import type { BotChatMode, BotChatParticipant } from '../lib/botChatTypes'
import { normalizeBotChatMode } from '../lib/botChatTypes'
import { projectBotChatMessages } from '../lib/projectBotChatMessages'
import {
  connectWithReconnect,
  type WsConnState,
} from '../lib/wsReconnect'
import {
  clearChatDraft,
  readChatDraft,
  writeChatDraft,
} from '../lib/uiPrefs'
import { countableBotMessages } from '../lib/botChatHistoryFlow'

export type UseBotChatOpts = {
  projectId: string
  chatId: string
  cwd?: string
  participants: BotChatParticipant[]
  group?: boolean
  /** Resolved model for sends (bot.model || botsDefaultModel || auto). */
  model: string
  chatMode: BotChatMode
}

export function useBotChat(opts: UseBotChatOpts) {
  const {
    projectId,
    chatId,
    cwd,
    participants,
    group,
    model,
    chatMode,
  } = opts

  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [streaming, setStreaming] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'thinking' | 'streaming' | 'busy' | 'error'>(
    'idle',
  )
  const [error, setError] = useState('')
  const [connState, setConnState] = useState<WsConnState>('connecting')
  const [pendingApprovals, setPendingApprovals] = useState<PendingApproval[]>([])
  const [draft, setDraft] = useState('')
  const [sudoPrompt, setSudoPrompt] = useState<{
    id: string
    command: string
    prompt: string
    hasVault: boolean
  } | null>(null)
  const [sudoBusy, setSudoBusy] = useState(false)
  const [sudoNote, setSudoNote] = useState('')

  const wsRef = useRef<WebSocket | null>(null)
  const chatIdRef = useRef(chatId)
  const projectIdRef = useRef(projectId)
  const messagesRef = useRef<ChatMsg[]>([])
  const streamingRef = useRef(false)
  const draftRef = useRef(draft)
  const draftChatRef = useRef({ projectId: '', chatId: '' })
  /** Ignore tab.running=false briefly after send — snapshot can race before the server marks running. */
  const ignoreIdleUntilRef = useRef(0)
  /** Ignore stale done/cancelled from the previous turn that land right after a new send. */
  const ignoreDoneUntilRef = useRef(0)
  const historyFromRef = useRef(0)
  const historyFlightRef = useRef(false)
  const historyKeyRef = useRef('')
  const [historyFrom, setHistoryFrom] = useState(0)
  const [historyTotal, setHistoryTotal] = useState<number | null>(null)
  const [workspaceReady, setWorkspaceReady] = useState(false)

  chatIdRef.current = chatId
  projectIdRef.current = projectId
  messagesRef.current = messages
  streamingRef.current = streaming
  draftRef.current = draft
  historyFromRef.current = historyFrom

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

  const applyTabMessages = useCallback((tab: ChatTab) => {
    if (tab.id !== chatIdRef.current) return
    setMessages((prev) => {
      const merged = mergeChatMessages(prev, tab.messages || [])
      const loaded = countableBotMessages(merged).length
      if (typeof tab.historyTotal === 'number' && Number.isFinite(tab.historyTotal)) {
        const total = Math.max(0, tab.historyTotal)
        setHistoryTotal(total)
        if (loaded >= total) setHistoryFrom(0)
        else if (typeof tab.historyFrom === 'number' && Number.isFinite(tab.historyFrom)) {
          setHistoryFrom(Math.max(0, tab.historyFrom))
        }
      } else if (typeof tab.historyFrom === 'number' && Number.isFinite(tab.historyFrom)) {
        setHistoryFrom(Math.max(0, tab.historyFrom))
      }
      return merged
    })
    setWorkspaceReady(true)
    const running = !!tab.running
    if (running) {
      setStreaming(true)
      setPhase((p) => (p === 'idle' || p === 'error' ? 'busy' : p))
      return
    }
    // Keep optimistic busy after send until done/cancel or grace expires.
    if (streamingRef.current && Date.now() < ignoreIdleUntilRef.current) {
      return
    }
    setStreaming(false)
    setPhase((p) => (p === 'error' ? p : 'idle'))
  }, [])

  // Persist / restore composer drafts per bot or group chat (same store as Agent).
  useEffect(() => {
    const prev = draftChatRef.current
    if (
      prev.projectId &&
      prev.chatId &&
      (prev.projectId !== projectId || prev.chatId !== chatId)
    ) {
      writeChatDraft(prev.projectId, prev.chatId, draftRef.current)
    }
    draftChatRef.current = { projectId, chatId }
    setMessages([])
    setStreaming(false)
    setPhase('idle')
    ignoreIdleUntilRef.current = 0
    ignoreDoneUntilRef.current = 0
    historyFlightRef.current = false
    historyKeyRef.current = ''
    setHistoryFrom(0)
    setHistoryTotal(null)
    setWorkspaceReady(false)
    setError('')
    setPendingApprovals([])
    setDraft(projectId && chatId ? readChatDraft(projectId, chatId) : '')
    setSudoPrompt(null)
    setSudoBusy(false)
    setSudoNote('')
  }, [projectId, chatId])

  // Keep localStorage in sync while typing (survives scene switches / remounts).
  useEffect(() => {
    if (!projectId || !chatId) return
    writeChatDraft(projectId, chatId, draft)
  }, [projectId, chatId, draft])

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

  // Askpass can land a pending file before the WS frame — poll fast so Bots
  // composer sudo appears even when GlobalSudoGate is suppressed or delayed.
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
      url: () => wsUrl(`/ws/cursor?project=${encodeURIComponent(projectId)}`),
      onState: setConnState,
      onOpen: (ws) => {
        wsRef.current = ws
        try {
          ws.send(JSON.stringify({ type: 'select', chatId }))
          ws.send(JSON.stringify({ type: 'workspace' }))
        } catch {
          /* ignore */
        }
      },
      onMessage: (ev) => {
        try {
          const msg = JSON.parse(ev.data as string)
          if (msg.type === 'pong') return
          const msgChat = String(msg.chatId || '')
          const forUs = !msgChat || msgChat === chatIdRef.current

          if (msg.type === 'workspace') {
            const tabs = (Array.isArray(msg.tabs) ? msg.tabs : []) as ChatTab[]
            const tab = tabs.find((t) => t.id === chatIdRef.current)
            if (tab) applyTabMessages(tab)
            if (Array.isArray(msg.pendingApprovals)) {
              setPendingApprovals(msg.pendingApprovals as PendingApproval[])
            }
            if (msg.configured === false) {
              setError('Cursor key missing on this server.')
            }
            return
          }

          if (msg.type === 'tab' && msg.tab?.id) {
            applyTabMessages(msg.tab as ChatTab)
            return
          }

          if (msg.type === 'history' && forUs) {
            historyFlightRef.current = false
            historyKeyRef.current = ''
            const batch = (Array.isArray(msg.messages) ? msg.messages : []) as ChatMsg[]
            const total = Number(msg.total)
            // Match Agent ChatPanel: empty/dup batches must clear historyFrom or
            // remote phones stick on "Earlier messages · N of M" forever.
            setMessages((prev) => {
              const have = new Set(prev.map((m) => m.id))
              const older = batch.filter((m) => m.id && !have.has(m.id))
              if (!older.length) {
                const loaded = countableBotMessages(prev).length
                setHistoryTotal(
                  Number.isFinite(total)
                    ? Math.max(0, total)
                    : loaded,
                )
                setHistoryFrom(0)
                return prev
              }
              const next = [...older, ...prev]
              const loaded = countableBotMessages(next).length
              const resolvedTotal = Number.isFinite(total)
                ? Math.max(0, total)
                : loaded
              setHistoryTotal(resolvedTotal)
              setHistoryFrom(
                msg.done || loaded >= resolvedTotal
                  ? 0
                  : Math.max(0, resolvedTotal - loaded),
              )
              return next
            })
            return
          }

          if (msg.type === 'approval') {
            const ap: PendingApproval = {
              id: String(msg.id || ''),
              kind: String(msg.kind || 'tool'),
              tool: String(msg.tool || 'tool'),
              detail: String(msg.detail || ''),
              command: msg.command ? String(msg.command) : undefined,
              cwd: msg.cwd ? String(msg.cwd) : undefined,
              chatId: msg.chatId ? String(msg.chatId) : undefined,
              createdAt:
                typeof msg.createdAt === 'number' ? msg.createdAt : Date.now() / 1000,
            }
            if (ap.id) {
              setPendingApprovals((prev) =>
                prev.some((p) => p.id === ap.id) ? prev : [...prev, ap],
              )
            }
            return
          }

          if (msg.type === 'approval-resolved' || msg.type === 'approval-ack') {
            const id = String(msg.id || '')
            if (id) setPendingApprovals((prev) => prev.filter((p) => p.id !== id))
            return
          }

          if (msg.type === 'sudo-request') {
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

          if (msg.type === 'sudo-ack') {
            setSudoBusy(false)
            if (msg.ok) {
              setSudoPrompt(null)
              setSudoNote(
                msg.cleared
                  ? 'sudo vault cleared'
                  : msg.denied
                    ? 'sudo denied'
                    : msg.allowed
                      ? `sudo allowed · askpass=${msg.fedAskpass ? 'armed' : 'idle'}`
                      : `sudo vaulted · ttl=${msg.ttlSec || '?'}s pty=${!!msg.fedSession} askpass=${msg.fedAskpass ? 'armed' : 'idle'}`,
              )
            } else {
              setError(String(msg.error || 'sudo failed'))
            }
            return
          }

          if (!forUs) return

          if (msg.type === 'run') {
            setStreaming(true)
            setPhase('busy')
            return
          }

          if (
            msg.type === 'text-delta' ||
            msg.type === 'text' ||
            msg.type === 'text-snapshot'
          ) {
            const chunk = String(msg.text || '')
            if (!chunk) return
            setStreaming(true)
            setPhase('streaming')
            const replace = msg.type === 'text-snapshot'
            const textRole = (['ask', 'debug', 'plan', 'assistant'].includes(
              String(msg.role || ''),
            )
              ? String(msg.role)
              : 'assistant') as ChatMsg['role']
            setMessages((prev) => {
              const messages = prev.slice()
              for (let i = messages.length - 1; i >= 0; i--) {
                if (messages[i]!.role === 'thinking' && messages[i]!.streaming) {
                  messages[i] = { ...messages[i]!, streaming: false }
                  break
                }
              }
              const last = messages[messages.length - 1]
              const canContinue = !!last && last.role === textRole && !!last.streaming
              if (canContinue && last) {
                messages[messages.length - 1] = {
                  ...last,
                  text: replace ? chunk : `${last.text || ''}${chunk}`,
                  streaming: true,
                  at: Date.now(),
                }
              } else {
                for (let i = 0; i < messages.length; i++) {
                  const m = messages[i]!
                  if (
                    (m.role === 'assistant' ||
                      m.role === 'ask' ||
                      m.role === 'debug' ||
                      m.role === 'plan') &&
                    m.streaming
                  ) {
                    messages[i] = { ...m, streaming: false }
                  }
                }
                messages.push({
                  id: `a-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                  role: textRole,
                  text: chunk,
                  streaming: true,
                  at: Date.now(),
                })
              }
              return messages
            })
            return
          }

          if (
            msg.type === 'thinking-delta' ||
            msg.type === 'thinking-snapshot' ||
            msg.type === 'thinking-completed'
          ) {
            setStreaming(true)
            setPhase('thinking')
            // Keep thinking in raw transcript for merge, but projection hides it.
            if (msg.type !== 'thinking-completed') {
              const chunk = String(msg.text || '')
              if (!chunk) return
              const replace = msg.type === 'thinking-snapshot'
              setMessages((prev) => {
                const messages = prev.slice()
                let idx = -1
                for (let i = messages.length - 1; i >= 0; i--) {
                  if (messages[i]!.role === 'thinking' && messages[i]!.streaming) {
                    idx = i
                    break
                  }
                }
                if (idx < 0) {
                  messages.push({
                    id: `th-${Date.now().toString(36)}`,
                    role: 'thinking',
                    text: chunk,
                    streaming: true,
                    at: Date.now(),
                  })
                } else {
                  const cur = messages[idx]!
                  messages[idx] = {
                    ...cur,
                    text: replace ? chunk : `${cur.text || ''}${chunk}`,
                    streaming: true,
                    at: Date.now(),
                  }
                }
                return messages
              })
            }
            return
          }

          if (
            msg.type === 'tool-delta' ||
            msg.type === 'todo-delta' ||
            msg.type === 'plan-delta' ||
            msg.type === 'task-delta' ||
            msg.type === 'status-delta' ||
            msg.type === 'file'
          ) {
            setStreaming(true)
            setPhase('busy')
            return
          }

          if (msg.type === 'done' || msg.type === 'cancelled') {
            // Stale completion from the previous turn can land right after a new send.
            if (Date.now() < ignoreDoneUntilRef.current) return
            ignoreIdleUntilRef.current = 0
            setStreaming(false)
            setPhase('idle')
            setMessages((prev) =>
              prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
            )
            return
          }

          if (msg.type === 'error') {
            if (Date.now() < ignoreDoneUntilRef.current) return
            ignoreIdleUntilRef.current = 0
            setStreaming(false)
            setPhase('error')
            setError(String(msg.error || msg.message || 'Run failed'))
            setMessages((prev) =>
              prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
            )
          }
        } catch {
          /* ignore bad frames */
        }
      },
    })

    return () => {
      handle.dispose()
      wsRef.current = null
    }
  }, [projectId, chatId, applyTabMessages])

  const utterances = useMemo(
    () =>
      projectBotChatMessages(messages, {
        participants,
        group,
      }),
    [messages, participants, group],
  )

  // Agent-style progressive backfill (flight keyed by oldest id — no unbounded hammering).
  useEffect(() => {
    if (!workspaceReady || connState !== 'live') return
    if (historyFrom <= 0) return
    const loaded = countableBotMessages(messagesRef.current).length
    if (typeof historyTotal === 'number' && loaded >= historyTotal) {
      setHistoryFrom(0)
      return
    }
    const oldest = messagesRef.current.find(
      (m) => m.id && m.id !== 'hb-history-trim' && m.id !== 'hb-wire-trim' && !/-r\d+$/.test(m.id),
    )
    if (!oldest?.id) {
      setHistoryFrom(0)
      return
    }
    const key = `${chatIdRef.current}:${oldest.id}`
    if (historyKeyRef.current === key || historyFlightRef.current) return
    historyKeyRef.current = key
    historyFlightRef.current = true
    const ok = sendWs({
      type: 'history',
      chatId: chatIdRef.current,
      beforeId: oldest.id,
      limit: 40,
    })
    if (!ok) {
      historyFlightRef.current = false
      historyKeyRef.current = ''
      return
    }
    const timer = window.setTimeout(() => {
      if (historyKeyRef.current === key) {
        historyFlightRef.current = false
        historyKeyRef.current = ''
      }
    }, 8000)
    return () => window.clearTimeout(timer)
  }, [workspaceReady, connState, historyFrom, historyTotal, messages, sendWs])

  const send = useCallback(
    (
      text?: string,
      images?: Array<{ mimeType: string; data: string; name?: string }>,
    ) => {
      const imgs = Array.isArray(images) ? images.filter((i) => i?.data) : []
      let prompt = String(text ?? draft).trim()
      if (!prompt && imgs.length) {
        prompt =
          imgs.length === 1
            ? 'Please look at the attached image.'
            : `Please look at the ${imgs.length} attached images.`
      }
      if (!prompt && !imgs.length) return false
      const mode = normalizeBotChatMode(chatMode)
      const modelId = String(model || 'auto').trim() || 'auto'
      const ok = sendWs({
        type: 'send',
        prompt,
        model: modelId,
        mode,
        chatId: chatIdRef.current,
        cwd: cwd || undefined,
        queueIfBusy: true,
        ...(imgs.length ? { images: imgs } : {}),
      })
      if (ok) {
        setDraft('')
        clearChatDraft(projectIdRef.current, chatIdRef.current)
        // Keep thinking cast up: ignore stale done + tab.running=false races.
        ignoreDoneUntilRef.current = Date.now() + 2000
        ignoreIdleUntilRef.current = Date.now() + 25_000
        setStreaming(true)
        setPhase('busy')
        setError('')
        setMessages((prev) => [
          ...prev,
          {
            id: `pending-${Date.now().toString(36)}`,
            role: 'user',
            text: prompt,
            at: Date.now(),
            source: 'web',
            ...(imgs.length ? { images: imgs } : {}),
          },
        ])
      } else {
        setError('Not connected — try again in a moment')
      }
      return ok
    },
    [draft, chatMode, model, cwd, sendWs],
  )

  const cancel = useCallback(() => {
    sendWs({ type: 'cancel', chatId: chatIdRef.current })
  }, [sendWs])

  const resolveApproval = useCallback(
    (id: string, allow: boolean) => {
      sendWs({ type: 'approve', id, allow })
      setPendingApprovals((prev) => prev.filter((p) => p.id !== id))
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
          setSudoNote('sudo vaulted via API')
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

  const historyLoaded = countableBotMessages(messages).length

  return {
    utterances,
    rawMessages: messages,
    streaming,
    phase,
    error,
    setError,
    connState,
    pendingApprovals,
    draft,
    setDraft,
    send,
    cancel,
    resolveApproval,
    sudoPrompt,
    sudoBusy,
    sudoNote,
    submitSudo,
    allowSavedSudo,
    denySudo,
    workspaceReady,
    historyTotal,
    historyLoaded,
    historyFrom,
  }
}
