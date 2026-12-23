'use client'

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { useBotChat } from '../../hooks/useBotChat'
import { useBotVoice } from '../../hooks/useBotVoice'
import { appendTranscript } from '../../lib/botVoice'
import type { SharedBrowser } from '../../hooks/useSharedBrowser'
import type {
  BotChatMode,
  BotChatParticipant,
  BotChatUtterance,
  BotPresenceForm,
  BotStep,
} from '../../lib/botChatTypes'
import { botHistoryLoadState } from '../../lib/botChatHistoryFlow'
import { applyMention, mentionOptions, mentionQueryAt } from '../../lib/botMentions'
import { fileToCompressedChatImage, formatMb } from '../../lib/chatImageCompress'
import { renderableImages } from '../../lib/chatMerge'
import { approvalActionsLocked } from '../../lib/approvalResolved'
import { chatImageSrc, type ChatImage } from '../../lib/chatTypes'
import { ATTACH_ACCEPT, fileSizeLabel, isAllowedAttachment, planDraftFiles, type DraftFile } from '../../lib/botChatFiles'
import { ChatMarkdown } from '../ChatMarkdown'
import { ConsoleIcon } from '../ConsoleIcon'
import { BotBrowserViewer, browserStateLabel } from './BotBrowserPanel'
import { BotMcpAuthCard } from './BotMcpAuthCard'
import { BotDraftCard } from './BotDraftCard'
import { BotPresenceBlob } from './BotPresenceBlob'
import { BotSudoCard } from './BotSudoCard'

const MAX_DRAFT_IMAGES = 4
const MAX_DRAFT_IMAGE_BYTES = 4 * 1024 * 1024

export type BotChatPanelProps = {
  projectId: string
  chatId: string
  cwd?: string
  participants: BotChatParticipant[]
  group?: boolean
  /** Resolved model from bot prefs (not shown in composer). */
  model: string
  chatMode: BotChatMode
  /** Presence blob for chat head (solo bot). */
  presence?: {
    id: string
    color: string
    form?: BotPresenceForm
  }
  title?: string
  subtitle?: string
  headActions?: React.ReactNode
  /** Mobile master/detail: back to roster. */
  onBack?: () => void
  /** Open a bot's profile (customize / files / memory / connectors). */
  onOpenBotProfile?: (botId: string, section?: 'connectors' | string) => void
  /** The bots' shared virtual browser (watch / take control). */
  browser?: SharedBrowser
  browserOpen?: boolean
  onBrowserOpenChange?: (open: boolean) => void
  /** Toggle the details side panel. */
  onToggleDetails?: () => void
  detailsOpen?: boolean
}

const STEP_GLYPH: Record<BotStep['kind'], string> = {
  shell: '$',
  edit: '✎',
  read: '≡',
  search: '⌕',
  browser: '◎',
  web: '↗',
  team: '⇄',
  memory: '◆',
  note: '“',
  tool: '•',
}

/** Why a bot spoke, when it was not simply answering you. */
const REASON_TAG: Record<string, string> = {
  mention: 'picked up a handoff',
  handover: 'picking up',
  reply: 'following up',
  peer: 'chiming in',
  review: 'review',
  wrapup: 'wrap-up',
  verify: 'double-check',
  followup: 'follow-up',
  update: 'progress',
  dm: 'after a private reply',
  discuss: 'responding to the team',
  ask: 'asking a teammate',
}

const PHASE_LABEL: Record<string, string> = {
  thinking: 'thinking',
  working: 'working',
  writing: 'writing',
  'double-checking': 'double-checking',
}

function shareDownloadUrl(projectId: string, path: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/bot-share/file?path=${encodeURIComponent(path)}`
}

/** Defense-in-depth: only http(s) may become an href (generic cards historically skipped sanitize). */
function safeHttpUrl(raw?: string): string | null {
  const s = String(raw || '').trim()
  if (!s) return null
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.toString()
  } catch {
    return null
  }
}

function BotShareCards({
  projectId,
  shares,
}: {
  projectId: string
  shares: NonNullable<BotChatUtterance['shares']>
}) {
  if (!shares.length) return null
  return (
    <div className="hb-botshare-list">
      {shares.map((s) => {
        if (s.kind === 'file' && s.path) {
          const href = shareDownloadUrl(projectId, s.path)
          const isImage = s.preview?.kind === 'image' || (s.mimeType || '').startsWith('image/')
          return (
            <div key={s.id} className="hb-botshare-card hb-botshare-card--file">
              {isImage ? (
                <a href={href} target="_blank" rel="noreferrer" className="hb-botshare-thumb">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={href} alt={s.name || 'shared image'} />
                </a>
              ) : null}
              {s.preview?.kind === 'text' && s.preview.text ? (
                <pre className="hb-botshare-textprev">{s.preview.text}</pre>
              ) : null}
              {s.preview?.kind === 'pdf' ? <div className="hb-botshare-pdf">PDF</div> : null}
              <div className="hb-botshare-meta">
                <span className="hb-botshare-name" title={s.name}>
                  {s.name || 'file'}
                </span>
                {s.size != null ? <span className="hb-botshare-size">{fileSizeLabel(s.size)}</span> : null}
                <a className="hb-botshare-dl" href={href} download={s.name || undefined}>
                  Download
                </a>
              </div>
            </div>
          )
        }
        if (s.kind === 'link') {
          const href = safeHttpUrl(s.url)
          if (!href) return null
          return (
            <div key={s.id} className="hb-botshare-card hb-botshare-card--link">
              <a href={href} target="_blank" rel="noopener noreferrer" className="hb-botshare-link">
                {s.title || href}
              </a>
              <span className="hb-botshare-host" title="Untrusted link — opened in a new tab">
                {s.host || 'link'} · untrusted
              </span>
            </div>
          )
        }
        const genericHref = safeHttpUrl(s.url)
        return (
          <div key={s.id} className="hb-botshare-card hb-botshare-card--generic">
            <strong>{s.title || s.name || s.kind}</strong>
            {s.text ? <p>{s.text}</p> : null}
            {genericHref ? (
              <a href={genericHref} target="_blank" rel="noopener noreferrer">
                Open
              </a>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

function clock(at?: number): string {
  if (!at) return ''
  try {
    return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  } catch {
    return ''
  }
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}

function namesList(names: string[]): string {
  if (names.length <= 1) return names[0] || ''
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** Live "Xm Ys" that ticks while a bot works. */
function Elapsed({ since }: { since?: number }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = window.setInterval(() => tick((n) => n + 1), 1000)
    return () => window.clearInterval(t)
  }, [])
  if (!since) return null
  return <span className="hb-botmsg-elapsed">{duration(Date.now() - since)}</span>
}

function ActivityTrail({
  steps,
  live,
  startedAt,
  endedAt,
}: {
  steps: BotStep[]
  live: boolean
  startedAt?: number
  endedAt?: number
}) {
  const [open, setOpen] = useState(false)
  const actions = steps.filter((s) => s.kind !== 'note')
  if (!steps.length) return null
  const failed = actions.filter((s) => s.status === 'error').length
  const current = live ? [...steps].reverse().find((s) => s.status === 'running') : undefined
  const took = !live && startedAt && endedAt && endedAt > startedAt ? duration(endedAt - startedAt) : ''
  const count = actions.length || steps.length
  const summary = current
    ? current.label
    : `${count} step${count === 1 ? '' : 's'}${took ? ` · ${took}` : ''}${failed ? ` · ${failed} failed` : ''}`
  return (
    <div className={`hb-botmsg-trail${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="hb-botmsg-trail-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="hb-botmsg-trail-caret" aria-hidden>
          ▸
        </span>
        <span className="hb-botmsg-trail-summary">{summary}</span>
        {current && count > 1 ? <span className="hb-botmsg-trail-count">{count}</span> : null}
      </button>
      {open ? (
        <ol className="hb-botmsg-steps">
          {steps.map((s) => (
            <li key={s.id} className={`is-${s.status} is-${s.kind}`}>
              <span className="hb-botmsg-step-glyph" aria-hidden>
                {STEP_GLYPH[s.kind] || '•'}
              </span>
              <span className="hb-botmsg-step-label">{s.label}</span>
              {s.status === 'error' ? <em>failed</em> : null}
              {s.status === 'stopped' ? <em>stopped</em> : null}
              {s.status === 'running' ? <em>running</em> : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/**
 * Bots-only chat surface. Must NOT import ChatPanel.
 *
 * Reads like a team messenger: your messages on the right, each bot's on the
 * left under its own name with a folded activity trail, live status while it
 * works, and hand-offs between bots shown as they happen.
 */
export function BotChatPanel({
  projectId,
  chatId,
  cwd,
  participants,
  group,
  model,
  chatMode,
  presence,
  title,
  subtitle,
  headActions,
  onBack,
  onOpenBotProfile,
  browser,
  browserOpen,
  onBrowserOpenChange,
  onToggleDetails,
  detailsOpen,
}: BotChatPanelProps) {
  const {
    utterances,
    running,
    workers,
    queued,
    error,
    setError,
    connState,
    pendingApprovals,
    draft,
    setDraft,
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
    historyDone,
    historyError,
    retryHistory,
  } = useBotChat({ projectId, chatId, cwd, participants, group, model, chatMode })

  const voice = useBotVoice({
    utterances,
    onTranscript: (text) => setDraft((d) => appendTranscript(d, text)),
  })
  const listRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [draftImages, setDraftImages] = useState<ChatImage[]>([])
  const [draftFiles, setDraftFiles] = useState<DraftFile[]>([])
  const [attachBusy, setAttachBusy] = useState(false)
  const [replyTo, setReplyTo] = useState<{ id: string; who: string; text: string } | null>(null)
  const [caret, setCaret] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState('')
  const [atBottom, setAtBottom] = useState(true)
  const [secretValue, setSecretValue] = useState('')
  const [emailEdit, setEmailEdit] = useState({ to: '', subject: '', body: '' })
  const [takeOver, setTakeOver] = useState(false)
  const stickRef = useRef(true)
  /** While opening a chat, ignore spurious onScroll(top) until history has painted. */
  const openStickUntilRef = useRef(0)
  const anchorRef = useRef<{ firstId: string; height: number }>({ firstId: '', height: 0 })

  const blob =
    presence ||
    (!group && participants[0]
      ? { id: participants[0].id, color: participants[0].color, form: participants[0].form }
      : null)

  const byId = useMemo(() => new Map(participants.map((p) => [p.id, p] as const)), [participants])

  const historyLoad = useMemo(
    () =>
      botHistoryLoadState({
        workspaceReady,
        connState,
        historyTotal,
        historyLoaded,
        historyDone,
        historyError,
      }),
    [workspaceReady, connState, historyTotal, historyLoaded, historyDone, historyError],
  )

  // ---- scrolling: follow the conversation only while the reader is at the bottom ----
  const scrollToBottomNow = useCallback(() => {
    const el = listRef.current
    if (!el) return
    stickRef.current = true
    el.scrollTop = el.scrollHeight
    setAtBottom(true)
  }, [])

  const onScroll = useCallback(() => {
    const el = listRef.current
    if (!el) return
    // Opening a long chat paints from the top first; ignore that until settle.
    if (Date.now() < openStickUntilRef.current) {
      stickRef.current = true
      setAtBottom(true)
      return
    }
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 140
    stickRef.current = near
    setAtBottom(near)
  }, [])

  const firstId = utterances[0]?.id || ''
  const lastUtterance = utterances[utterances.length - 1]
  const tailKey = `${utterances.length}:${lastUtterance?.id || ''}:${lastUtterance?.text.length || 0}:${
    lastUtterance?.steps?.length || 0
  }:${pendingApprovals.length}:${secretPrompt ? 1 : 0}:${emailPrompt ? 1 : 0}`

  useLayoutEffect(() => {
    const el = listRef.current
    if (!el) return
    const prev = anchorRef.current
    const opening = Date.now() < openStickUntilRef.current
    if (stickRef.current || opening) {
      stickRef.current = true
      el.scrollTop = el.scrollHeight
      if (opening) setAtBottom(true)
    } else if (prev.firstId && firstId !== prev.firstId && el.scrollHeight > prev.height) {
      // Older history was added above: keep what the reader is looking at in place.
      el.scrollTop += el.scrollHeight - prev.height
    }
    anchorRef.current = { firstId, height: el.scrollHeight }
  }, [tailKey, firstId])

  // Entering a bot/room chat → land on latest (bottom), same idea as Agent ChatPanel.
  useEffect(() => {
    stickRef.current = true
    setAtBottom(true)
    setReplyTo(null)
    setDraftImages([])
    anchorRef.current = { firstId: '', height: 0 }
    openStickUntilRef.current = Date.now() + 1200
    const id = window.requestAnimationFrame(() => {
      scrollToBottomNow()
      window.requestAnimationFrame(scrollToBottomNow)
    })
    return () => window.cancelAnimationFrame(id)
  }, [projectId, chatId, scrollToBottomNow])

  // History often arrives after the first paint — re-stick once it shows up.
  useEffect(() => {
    if (Date.now() >= openStickUntilRef.current) return
    if (!utterances.length && !historyLoaded) return
    scrollToBottomNow()
  }, [utterances.length, historyLoaded, historyDone, scrollToBottomNow])

  const jumpToLatest = () => {
    openStickUntilRef.current = 0
    scrollToBottomNow()
  }

  // ---- composer ----
  const mention = useMemo(() => {
    if (!group || participants.length < 2) return null
    const q = mentionQueryAt(draft, caret)
    if (!q) return null
    const options = mentionOptions(q.query, participants, { everyone: true })
    if (!options.length) return null
    return { ...q, options }
  }, [group, participants, draft, caret])
  const mentionOpen = !!mention && mentionDismissed !== `${mention.start}:${mention.query}`
  const mentionsId = useId()
  const activeMention = mentionOpen ? `${mentionsId}-${mentionIndex}` : undefined

  useEffect(() => {
    setMentionIndex(0)
  }, [mention?.query, mention?.start])

  useLayoutEffect(() => {
    if (activeMention) document.getElementById(activeMention)?.scrollIntoView({ block: 'nearest' })
  }, [activeMention])

  const pickMention = (insert: string) => {
    if (!mention) return
    const next = applyMention(draft, caret, mention.start, insert)
    setDraft(next.text)
    setCaret(next.caret)
    window.requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  const doSend = () => {
    if (attachBusy) return
    if (!draft.trim() && !draftImages.length && !draftFiles.length) return
    if (send(undefined, draftImages, replyTo?.id, draftFiles)) {
      setDraftImages([])
      setDraftFiles([])
      setReplyTo(null)
      setCaret(0)
      stickRef.current = true
      setAtBottom(true)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && mention) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const n = mention.options.length
        setMentionIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickMention(mention.options[Math.min(mentionIndex, mention.options.length - 1)]!.insert)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMentionDismissed(`${mention.start}:${mention.query}`)
        return
      }
    }
    if (e.key === 'Escape' && replyTo) {
      e.preventDefault()
      setReplyTo(null)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      doSend()
    }
  }

  // Grow the box with the message (up to a few lines). Empty state keeps CSS min-height (~2–3 lines).
  // Collapsing to "auto" relays out the whole page, so only do it when text was removed.
  const sizedLengthRef = useRef(0)
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    const shrank = draft.length <= sizedLengthRef.current
    sizedLengthRef.current = draft.length
    if (shrank) el.style.height = 'auto'
    else if (el.scrollHeight <= el.clientHeight) return
    const next = Math.min(Math.max(el.scrollHeight, 45), 168)
    el.style.height = `${next}px`
  }, [draft])

  const startReply = useCallback((u: BotChatUtterance) => {
    const id = u.replyTargetId || u.id
    setReplyTo({
      id,
      who: u.kind === 'human' ? 'You' : u.botName || 'Bot',
      text: u.text.replace(/\s+/g, ' ').trim().slice(0, 120),
    })
    inputRef.current?.focus()
  }, [])

  const attachDocs = (files: File[]) => {
    if (!files.length) return
    if (group) {
      setError("Files can be attached in a bot's own chat.")
      return
    }
    const plan = planDraftFiles(draftFiles, files)
    if (plan.errors.length) setError(plan.errors.join(' '))
    const picked = plan.accept.map((i) => files[i]!)
    if (!picked.length) return
    void (async () => {
      setAttachBusy(true)
      try {
        const read = await Promise.all(
          picked.map(
            (file) =>
              new Promise<DraftFile | null>((resolve) => {
                const r = new FileReader()
                r.onload = () => {
                  const url = String(r.result || '')
                  const i = url.indexOf('base64,')
                  resolve(i >= 0 ? { name: file.name, size: file.size, mimeType: file.type, data: url.slice(i + 7) } : null)
                }
                r.onerror = () => resolve(null)
                r.readAsDataURL(file)
              }),
          ),
        )
        const ok = read.filter((f): f is DraftFile => !!f)
        if (ok.length < picked.length) setError('Could not read one of the files.')
        setDraftFiles((prev) => [...prev, ...ok])
      } finally {
        setAttachBusy(false)
      }
    })()
  }

  const attach = (all: File[]) => {
    const docs = all.filter((f) => !f.type.startsWith('image/') && isAllowedAttachment(f.name))
    const files = all.filter((f) => !docs.includes(f))
    attachDocs(docs)
    if (!files.length) return
    void (async () => {
      setAttachBusy(true)
      try {
        const next = [...draftImages]
        for (const file of files) {
          if (next.length >= MAX_DRAFT_IMAGES) {
            setError(`At most ${MAX_DRAFT_IMAGES} images per message.`)
            break
          }
          if (!/^image\/(png|jpe?g|gif|webp)$/i.test(file.type)) {
            setError(
              group
                ? 'Only PNG, JPEG, GIF, or WebP images are supported here.'
                : 'Supported: PNG, JPEG, GIF, WebP images, plus PDF, text, CSV, JSON and Office files.',
            )
            continue
          }
          const result = await fileToCompressedChatImage(file, MAX_DRAFT_IMAGE_BYTES)
          if (!result?.image) {
            setError(
              file.size > MAX_DRAFT_IMAGE_BYTES
                ? 'Could not shrink that image enough to attach (4 MB max).'
                : 'Could not attach image.',
            )
            continue
          }
          if (result.toBytes < result.fromBytes && result.fromBytes > MAX_DRAFT_IMAGE_BYTES) {
            setError(`Shrunk ${formatMb(result.fromBytes)} → ${formatMb(result.toBytes)} to attach.`)
          }
          next.push(result.image)
        }
        setDraftImages(next)
      } finally {
        setAttachBusy(false)
      }
    })()
  }

  // ---- status ----
  const workingNames = useMemo(() => {
    if (!running) return [] as string[]
    if (group) {
      return workers
        .map((w) => byId.get(w.botId)?.name)
        .filter((n): n is string => !!n)
    }
    return participants[0] ? [participants[0].name] : []
  }, [running, group, workers, byId, participants])

  const soloPhase = !group
    ? [...utterances].reverse().find((u) => u.kind === 'bot' && u.status === 'working')?.phase
    : undefined

  const statusLine = !running
    ? ''
    : group
      ? workingNames.length
        ? `${namesList(workingNames)} ${workingNames.length === 1 ? 'is' : 'are'} working`
        : 'The team is working'
      : `${PHASE_LABEL[soloPhase || 'thinking'] || 'working'}…`

  const assist = pendingApprovals.find((a) => a.kind === 'browser_assist') || null
  const mcpAuthApprovals = pendingApprovals.filter((a) => a.kind === 'mcp_auth')
  const draftApprovals = pendingApprovals.filter((a) => a.kind === 'connector_send' && a.draft)
  const otherApprovals = pendingApprovals.filter(
    (a) =>
      a.kind !== 'browser_assist' &&
      a.kind !== 'mcp_auth' &&
      !(a.kind === 'connector_send' && a.draft),
  )
  const profileBotId = !group && participants[0] ? participants[0].id : undefined

  // Typing re-renders this panel on every key. The transcript is memoized so a
  // long room history is not rebuilt each time (callbacks go through a ref).
  const openProfileRef = useRef(onOpenBotProfile)
  openProfileRef.current = onOpenBotProfile
  const canOpenProfile = !!onOpenBotProfile
  const transcript = useMemo(
    () =>
      utterances.map((u) => {
        if (u.kind === 'note') {
          return (
            <div
              key={u.id}
              className={`hb-botmsg-note${u.noteKind === 'error' ? ' is-error' : ''}`}
              role="note"
            >
              {u.text}
            </div>
          )
        }

        // Grok-style: teammate handoffs/replies are compact cards, not chat bubbles
        // (keeps a single-bot DM looking 1:1 instead of a group thread).
        if (u.kind === 'teammate') {
          const who = u.botId ? byId.get(u.botId) : undefined
          const name = u.botName || who?.name || 'Teammate'
          const color = u.color || who?.color || '#64748b'
          const tag = u.reason === 'reply' ? 'replied' : 'handed off'
          return (
            <div
              key={u.id}
              className="hb-botmsg-teammate-card"
              role="note"
              aria-label={`${name} ${tag}`}
            >
              <div className="hb-botmsg-teammate-card-body">
                <div className="hb-botmsg-teammate-card-meta">
                  <span className="hb-botmsg-teammate-card-dot" style={{ background: color }} aria-hidden />
                  <strong style={{ color: `color-mix(in srgb, ${color} 28%, var(--hb-text))` }}>{name}</strong>
                  <span className="hb-botmsg-tag">{tag}</span>
                  {u.at ? <time>{clock(u.at)}</time> : null}
                  {who?.id && canOpenProfile ? (
                    <button
                      type="button"
                      className="hb-botmsg-teammate-card-open"
                      onClick={() => openProfileRef.current?.(who.id)}
                    >
                      Open
                    </button>
                  ) : null}
                </div>
                {u.text.trim() ? <p className="hb-botmsg-teammate-card-text">{u.text}</p> : null}
              </div>
            </div>
          )
        }

        if (u.kind === 'human') {
          const images = renderableImages(u.images)
          return (
            <div key={u.id} className={`hb-botmsg hb-botmsg--human is-${u.delivery || 'sent'}`}>
              <div className="hb-botmsg-meta">
                <span>{u.sourceLabel ? `You · ${u.sourceLabel}` : 'You'}</span>
                {u.at ? <time>{clock(u.at)}</time> : null}
              </div>
              <div className="hb-botmsg-bubble">
                {u.replyTo ? (
                  <div className="hb-botmsg-quote">
                    <strong>{u.replyTo.who}</strong>
                    <span>{u.replyTo.text}</span>
                  </div>
                ) : null}
                {images.length ? (
                  <div className="hb-botchat-attach-row">
                    {images.map((img, i) => (
                      <a
                        key={`${u.id}-img-${i}`}
                        href={chatImageSrc(img)}
                        target="_blank"
                        rel="noreferrer"
                        className="hb-botchat-attach-thumb"
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={chatImageSrc(img)} alt={img.name || 'attachment'} />
                      </a>
                    ))}
                  </div>
                ) : null}
                {u.files?.length ? (
                  <ul className="hb-botchat-files">
                    {u.files.map((f, i) => (
                      <li key={`${u.id}-file-${i}`} title={f.path || f.name}>
                        <span className="hb-botchat-file-name">{f.name}</span>
                        <span className="hb-botchat-file-size">{fileSizeLabel(f.size)}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {u.text && !(u.files?.length && u.text === '(file)') ? (
                  <p className="hb-botchat-human-text">{u.text}</p>
                ) : null}
              </div>
              {u.delivery === 'sending' ? (
                <div className="hb-botmsg-delivery">Sending…</div>
              ) : u.delivery === 'failed' ? (
                <div className="hb-botmsg-delivery is-failed" role="alert">
                  Not delivered
                  <button type="button" onClick={() => retrySend(u.id.replace(/^pending-/, ''))}>
                    Retry
                  </button>
                  <button type="button" onClick={() => discardSend(u.id.replace(/^pending-/, ''))}>
                    Discard
                  </button>
                </div>
              ) : null}
            </div>
          )
        }

        const who = u.botId ? byId.get(u.botId) : undefined
        const live = u.status === 'working'
        const name = u.botName || who?.name || title || 'Bot'
        const color = u.color || who?.color
        const tag = u.reason ? REASON_TAG[u.reason] : ''
        const hasShares = !!u.shares?.length
        const hasText = !!u.text.trim() || hasShares
        return (
          <div
            key={u.id}
            className={`hb-botmsg hb-botmsg--bot${live ? ' is-live' : ''}${
              u.status === 'error' ? ' is-error' : ''
            }`}
          >
            <div className="hb-botmsg-main">
              <div className="hb-botmsg-meta">
                <button
                  type="button"
                  className="hb-botmsg-avatar"
                  disabled={!who?.id || !canOpenProfile}
                  onClick={() => who?.id && openProfileRef.current?.(who.id)}
                  title={who ? `Open ${who.name}` : undefined}
                  aria-label={who ? `Open ${who.name}'s profile` : undefined}
                >
                  <BotPresenceBlob
                    id={u.botId || name}
                    color={color || '#64748b'}
                    form={who?.form}
                    size={20}
                    streaming={live}
                    phase={live ? (u.phase === 'thinking' ? 'thinking' : 'streaming') : 'idle'}
                  />
                </button>
                <strong style={color ? { color: `color-mix(in srgb, ${color} 22%, var(--hb-text))` } : undefined}>
                  {name}
                </strong>
                {tag ? <span className="hb-botmsg-tag">{tag}</span> : null}
                {u.status === 'interrupted' ? <span className="hb-botmsg-tag">stopped</span> : null}
                {u.verified && !live ? (
                  <span
                    className="hb-botmsg-tag is-verified"
                    title={`${name} re-checked this afterwards and it held up`}
                  >
                    ✓ double-checked
                  </span>
                ) : null}
                {u.at && !live ? <time>{clock(u.endedAt || u.at)}</time> : null}
              </div>
              <div className="hb-botmsg-bubble">
                {u.steps?.length ? (
                  <ActivityTrail
                    steps={u.steps}
                    live={live}
                    startedAt={u.startedAt}
                    endedAt={u.endedAt}
                  />
                ) : null}
                {u.text.trim() ? <ChatMarkdown text={u.text} projectId={projectId} /> : null}
                {hasShares ? <BotShareCards projectId={projectId} shares={u.shares!} /> : null}
                {live ? (
                  <p className="hb-botchat-thinking" aria-live="polite">
                    <span className="hb-botchat-thinking-label">
                      {PHASE_LABEL[u.phase || 'thinking'] || 'working'}
                    </span>
                    <span className="hb-botchat-thinking-dots" aria-hidden>
                      <i />
                      <i />
                      <i />
                    </span>
                    <Elapsed since={u.startedAt} />
                  </p>
                ) : null}
              </div>
              {!live && hasText ? (
                <div className="hb-botmsg-actions">
                  <button type="button" onClick={() => startReply(u)}>
                    Reply
                  </button>
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard?.writeText(u.text).catch(() => undefined)}
                  >
                    Copy
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        )
      }),
    [utterances, byId, projectId, title, canOpenProfile, startReply, retrySend, discardSend],
  )

  // A new email draft or secret request starts from what the bot proposed.
  useEffect(() => {
    if (emailPrompt) {
      setEmailEdit({ to: emailPrompt.to, subject: emailPrompt.subject, body: emailPrompt.body })
    }
  }, [emailPrompt])
  useEffect(() => {
    setSecretValue('')
  }, [secretPrompt?.id])

  const openBrowser = (control: boolean) => {
    setTakeOver(control)
    onBrowserOpenChange?.(true)
  }

  const submitSecretForm = (e: FormEvent) => {
    e.preventDefault()
    if (!secretValue || secretBusy) return
    submitSecret(secretValue)
    setSecretValue('')
  }

  const offline = connState !== 'live'
  const canSend = !attachBusy && (!!draft.trim() || draftImages.length > 0 || draftFiles.length > 0)

  return (
    <div className={`hb-botchat${group ? ' is-group' : ''}`}>
      <div className="hb-botchat-head">
        {onBack ? (
          <button
            type="button"
            className="hb-botchat-back"
            aria-label="Back to bots"
            title="Back"
            onClick={onBack}
          >
            <ConsoleIcon name="back" />
          </button>
        ) : null}
        <button
          type="button"
          className="hb-botchat-head-id"
          onClick={() => {
            if (!group && participants[0]) onOpenBotProfile?.(participants[0].id)
            else onToggleDetails?.()
          }}
          title={group ? 'Room details' : 'Open profile'}
          aria-haspopup={group ? undefined : 'dialog'}
          aria-expanded={group ? !!detailsOpen : undefined}
        >
          {blob ? (
            <BotPresenceBlob
              id={blob.id}
              color={blob.color}
              form={blob.form}
              streaming={running}
              phase={running ? (soloPhase === 'thinking' ? 'thinking' : 'streaming') : 'idle'}
              size={onBack ? 34 : 40}
            />
          ) : (
            <span className="hb-botchat-stack" aria-hidden>
              {participants.slice(0, 3).map((p) => (
                <BotPresenceBlob
                  key={p.id}
                  id={p.id}
                  color={p.color}
                  form={p.form}
                  size={24}
                  streaming={workers.some((w) => w.botId === p.id)}
                  phase={workers.some((w) => w.botId === p.id) ? 'thinking' : 'idle'}
                />
              ))}
            </span>
          )}
          <span className="hb-botchat-head-text">
            <strong>{title || participants.map((p) => p.name).join(' · ') || 'Bot'}</strong>
            <span className={running ? 'is-live' : undefined}>
              {running ? statusLine : subtitle || (group ? `${participants.length} bots` : '')}
            </span>
          </span>
        </button>
        <div className="hb-botchat-head-actions">
          {browser ? (
            <button
              type="button"
              className={`hb-bots-icon-btn hb-bots-icon-btn--sm${
                browser.status.askPending ? ' is-on' : browser.status.running ? ' is-live' : ''
              }`}
              title={`Shared browser · ${browserStateLabel(browser.status)}`}
              aria-label={`Shared browser: ${browserStateLabel(browser.status)}`}
              onClick={() => openBrowser(Boolean(browser.status.askPending))}
            >
              <svg className="hb-glyph" viewBox="0 0 24 24" aria-hidden>
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 9h18M6.5 6.5h.1m3 0h.1" />
              </svg>
              <span className="hb-botchat-action-label">Browser</span>
            </button>
          ) : null}
          {onToggleDetails ? (
            <button
              type="button"
              className={`hb-bots-icon-btn hb-bots-icon-btn--sm${detailsOpen ? ' is-live' : ''}`}
              title="Details"
              aria-label="Toggle details"
              aria-pressed={!!detailsOpen}
              onClick={onToggleDetails}
            >
              <ConsoleIcon name="list" />
              <span className="hb-botchat-action-label">Details</span>
            </button>
          ) : null}
          {headActions}
        </div>
      </div>

      <div className="hb-botchat-list" ref={listRef} onScroll={onScroll}>
        {historyLoad.error ? (
          <div className="hb-chat-load hb-chat-load-error" role="status">
            <span className="hb-chat-load-label">{historyLoad.label}</span>
            <button type="button" className="hb-chat-load-retry" onClick={retryHistory}>
              Retry
            </button>
          </div>
        ) : historyLoad.show ? (
          <div
            className="hb-chat-load"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={historyLoad.pct}
            aria-label={historyLoad.label}
          >
            <div className="hb-chat-load-track">
              <div className="hb-chat-load-fill" style={{ width: `${historyLoad.pct}%` }} />
            </div>
            <span className="hb-chat-load-label">{historyLoad.label}</span>
          </div>
        ) : null}

        {!utterances.length && workspaceReady ? (
          <div className="hb-botchat-empty">
            <ConsoleIcon name={group ? 'team' : 'agent'} />
            {group ? (
              <>
                <h2>Message the team</h2>
                <p>
                  Let the lead assign the task, or use <kbd>@</kbd> to address a bot directly.
                  Each bot replies under its own name.
                </p>
              </>
            ) : (
              <>
                <h2>Chat with {participants[0]?.name || 'this bot'}</h2>
                <p>Ask a question or describe a task. Include any files your bot will need.</p>
              </>
            )}
          </div>
        ) : null}

        {transcript}

        {assist ? (
          <div className="hb-botchat-card hb-botchat-card--assist" role="dialog" aria-label="A bot needs you">
            <strong>
              {browser?.status.driver?.name
                ? `${browser.status.driver.name} needs you in the browser`
                : 'A bot needs you in the browser'}
            </strong>
            <p>{assist.detail || 'Finish this step in the shared browser, then hand it back.'}</p>
            <p className="hb-botchat-card-hint">
              Sign in on the page itself — never type a password into this chat.
            </p>
            {assist.resolveError ? (
              <p className="hb-bots-error" role="alert">
                {assist.resolveError}
              </p>
            ) : null}
            <div className="hb-botchat-card-actions">
              <button type="button" className="hb-btn hb-btn-primary hb-btn-sm" onClick={() => openBrowser(true)}>
                Take over
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-btn-sm"
                disabled={approvalActionsLocked(assist)}
                onClick={() => resolveApproval(assist.id, true)}
              >
                I&apos;m done, continue
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-btn-sm"
                disabled={approvalActionsLocked(assist)}
                onClick={() => resolveApproval(assist.id, false)}
              >
                Skip
              </button>
            </div>
          </div>
        ) : null}

        {mcpAuthApprovals.map((ap) => (
          <BotMcpAuthCard
            key={ap.id}
            approval={ap}
            botId={ap.connector?.botId || profileBotId}
            onResolve={resolveApproval}
            onOpenConnectors={
              onOpenBotProfile && (ap.connector?.botId || profileBotId)
                ? () => onOpenBotProfile(ap.connector?.botId || profileBotId!, 'connectors')
                : undefined
            }
          />
        ))}

        {draftApprovals.map((ap) => (
          <BotDraftCard key={ap.id} approval={ap} onResolve={resolveApproval} />
        ))}

        {otherApprovals.map((ap) => {
          const isPrefs = ap.kind === 'bot_run_prefs'
          const isMode = ap.kind === 'mode_switch'
          return (
            <div key={ap.id} className="hb-botchat-card hb-botchat-card--approve" role="dialog">
              <strong>
                {isPrefs ? 'Approve this change?' : isMode ? 'Switch mode?' : 'Allow this action?'}
              </strong>
              <p>{ap.detail || ap.tool}</p>
              {ap.resolveError ? (
                <p className="hb-bots-error" role="alert">
                  {ap.resolveError}
                </p>
              ) : null}
              <div className="hb-botchat-card-actions">
                <button
                  type="button"
                  className="hb-btn hb-btn-primary hb-btn-sm"
                  disabled={approvalActionsLocked(ap)}
                  onClick={() => resolveApproval(ap.id, true)}
                >
                  {isMode ? 'Switch' : 'Approve'}
                </button>
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost hb-btn-sm"
                  disabled={approvalActionsLocked(ap)}
                  onClick={() => resolveApproval(ap.id, false)}
                >
                  {isMode ? 'Stay' : 'Deny'}
                </button>
              </div>
            </div>
          )
        })}

        {secretPrompt ? (
          <form className="hb-botchat-card hb-botchat-card--secret" onSubmit={submitSecretForm}>
            <strong>Secure value · {secretPrompt.label}</strong>
            <p>
              {secretPrompt.prompt ||
                'This goes straight into the page in the shared browser.'}
            </p>
            <p className="hb-botchat-card-hint">
              Never shown to the bot and never saved in this chat.
            </p>
            <input
              type={secretPrompt.kind === 'text' ? 'text' : 'password'}
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder={secretPrompt.kind === 'text' ? 'Enter value' : 'Enter password or key'}
              aria-label={secretPrompt.label}
              autoFocus
            />
            <div className="hb-botchat-card-actions">
              <button
                type="submit"
                className="hb-btn hb-btn-primary hb-btn-sm"
                disabled={secretBusy || !secretValue}
              >
                {secretBusy ? 'Filling…' : 'Fill and continue'}
              </button>
              <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={denySecret}>
                Cancel
              </button>
            </div>
          </form>
        ) : null}

        {emailPrompt ? (
          <form
            className="hb-botchat-card hb-botchat-card--email"
            onSubmit={(e) => {
              e.preventDefault()
              if (!emailBusy) approveEmail(emailEdit)
            }}
          >
            <strong>Email draft · needs your approval</strong>
            <label>
              To
              <input
                type="email"
                value={emailEdit.to}
                onChange={(e) => setEmailEdit((p) => ({ ...p, to: e.target.value }))}
                required
              />
            </label>
            <label>
              Subject
              <input
                value={emailEdit.subject}
                onChange={(e) => setEmailEdit((p) => ({ ...p, subject: e.target.value }))}
                required
              />
            </label>
            <label>
              Message
              <textarea
                rows={6}
                value={emailEdit.body}
                onChange={(e) => setEmailEdit((p) => ({ ...p, body: e.target.value }))}
                required
              />
            </label>
            <div className="hb-botchat-card-actions">
              <button type="submit" className="hb-btn hb-btn-primary hb-btn-sm" disabled={emailBusy}>
                {emailBusy ? 'Sending…' : 'Send'}
              </button>
              <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={denyEmail}>
                Discard
              </button>
            </div>
          </form>
        ) : null}

        {sudoNote && !sudoPrompt ? (
          <p className="hb-botchat-sudo-note" role="status">
            {sudoNote}
          </p>
        ) : null}
      </div>

      {sudoPrompt ? (
        <BotSudoCard
          prompt={sudoPrompt}
          busy={sudoBusy}
          onSubmit={submitSudo}
          onAllowSaved={allowSavedSudo}
          onDeny={denySudo}
        />
      ) : null}

      {error ? (
        <div className="hb-botchat-error" role="alert">
          {error}
          <button type="button" onClick={() => setError('')}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="hb-botchat-composer">
        {!atBottom ? (
          <button type="button" className="hb-botchat-jump" onClick={jumpToLatest}>
            <ConsoleIcon name="down" /> Latest
          </button>
        ) : null}
        {mentionOpen && mention ? (
          <ul id={mentionsId} className="hb-botchat-mentions" role="listbox" aria-label="Mention a bot">
            {mention.options.map((o, i) => (
              <li key={o.key} id={`${mentionsId}-${i}`} role="option" aria-selected={i === mentionIndex}>
                <button
                  type="button"
                  tabIndex={-1}
                  className={i === mentionIndex ? 'is-active' : undefined}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    pickMention(o.insert)
                  }}
                >
                  {o.botId ? (
                    <BotPresenceBlob
                      id={o.botId}
                      color={o.color || '#64748b'}
                      form={byId.get(o.botId)?.form}
                      size={20}
                    />
                  ) : (
                    <span className="hb-botchat-mentions-all" aria-hidden>
                      @
                    </span>
                  )}
                  <span>{o.label}</span>
                  {o.hint ? <em>{o.hint}</em> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {replyTo ? (
          <div className="hb-botchat-replying">
            <span>
              Replying to <strong>{replyTo.who}</strong>
              {replyTo.text ? `: ${replyTo.text}` : ''}
            </span>
            <button type="button" aria-label="Cancel reply" onClick={() => setReplyTo(null)}>
              ×
            </button>
          </div>
        ) : null}

        {draftImages.length ? (
          <div className="hb-botchat-attach-row hb-botchat-attach-row--draft">
            {draftImages.map((img, i) => (
              <button
                key={`draft-${i}`}
                type="button"
                className="hb-botchat-attach-thumb"
                title="Remove"
                onClick={() => setDraftImages((prev) => prev.filter((_, j) => j !== i))}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={chatImageSrc(img)} alt={img.name || 'attachment'} />
              </button>
            ))}
          </div>
        ) : null}

        {draftFiles.length ? (
          <ul className="hb-botchat-files hb-botchat-files--draft">
            {draftFiles.map((f, i) => (
              <li key={`draft-file-${i}`}>
                <span className="hb-botchat-file-name">{f.name}</span>
                <span className="hb-botchat-file-size">{fileSizeLabel(f.size)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${f.name}`}
                  onClick={() => setDraftFiles((prev) => prev.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="hb-botchat-input-row">
          <input
            ref={fileRef}
            type="file"
            accept={group ? 'image/png,image/jpeg,image/gif,image/webp,image/*' : `image/png,image/jpeg,image/gif,image/webp,image/*,${ATTACH_ACCEPT}`}
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files || [])
              e.target.value = ''
              attach(files)
            }}
          />
          <textarea
            ref={inputRef}
            className="hb-botchat-input"
            rows={1}
            value={draft}
            aria-label={group ? 'Message the team' : `Message ${participants[0]?.name || 'bot'}`}
            aria-autocomplete={group ? 'list' : undefined}
            aria-controls={mentionOpen ? mentionsId : undefined}
            aria-activedescendant={activeMention}
            placeholder={group ? 'Message…' : `Message ${participants[0]?.name || 'bot'}…`}
            onChange={(e) => {
              setDraft(e.target.value)
              setCaret(e.target.selectionStart ?? e.target.value.length)
              setMentionDismissed('')
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files || []).filter(
                (f) => f.type.startsWith('image/') || (!group && isAllowedAttachment(f.name)),
              )
              if (files.length) {
                e.preventDefault()
                attach(files)
              }
            }}
          />
          <button
            type="button"
            className="hb-botchat-attach-btn"
            disabled={attachBusy || draftImages.length >= MAX_DRAFT_IMAGES}
            title={group ? 'Attach image' : 'Attach image or file'}
            aria-label={group ? 'Attach image' : 'Attach image or file'}
            onClick={() => fileRef.current?.click()}
          >
            <ConsoleIcon name="add" />
          </button>
          {voice.micSupported ? (
            <button
              type="button"
              className={`hb-botchat-attach-btn hb-botchat-mic${voice.listening ? ' is-listening' : ''}`}
              aria-pressed={voice.listening}
              title={voice.listening ? 'Stop dictation' : 'Dictate (speech to text)'}
              aria-label={voice.listening ? 'Stop dictation' : 'Dictate message'}
              onClick={voice.toggleMic}
            >
              <svg className="hb-glyph" viewBox="0 0 24 24" aria-hidden>
                {voice.listening ? (
                  <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" />
                ) : (
                  <path d="M9 6a3 3 0 1 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3m-3 0h6" />
                )}
              </svg>
            </button>
          ) : null}
          {voice.ttsSupported ? (
            <button
              type="button"
              className={`hb-botchat-readaloud${voice.readAloud ? ' is-on' : ''}`}
              aria-pressed={voice.readAloud}
              aria-label="Read aloud"
              title={voice.readAloud ? 'Stop reading replies aloud' : 'Read new replies aloud'}
              onClick={voice.toggleReadAloud}
            >
              <svg className="hb-glyph" viewBox="0 0 24 24" aria-hidden>
                <path d="M3 9h4l5-5v16l-5-5H3zM16 9a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" />
              </svg>
              <span>{voice.readAloud ? 'Read aloud on' : 'Read aloud'}</span>
            </button>
          ) : null}
          {running ? (
            <button
              type="button"
              className="hb-btn hb-btn-ghost hb-botchat-stop"
              onClick={cancel}
              title={group ? 'Stop every bot in this room' : 'Stop this turn'}
            >
              Stop
            </button>
          ) : null}
          <button
            type="button"
            className="hb-btn hb-btn-primary hb-botchat-send"
            disabled={!canSend}
            onClick={doSend}
            title={running ? 'Send now — it redirects the work in progress' : 'Send'}
          >
            Send
          </button>
        </div>
        <p className={`hb-botchat-composer-hint${offline ? ' is-offline' : ''}`} role="status">
          {voice.listening ? 'Listening… ' : voice.micError ? `${voice.micError} ` : ''}
          {offline
            ? connState === 'auth'
              ? 'Signed out — sign in again to continue'
              : connState === 'connecting'
                ? 'Connecting…'
                : 'Reconnecting… messages will send once you are back online'
            : running
              ? queued > 0
                ? 'Your message is next — the current turn is wrapping up'
                : `${statusLine} · you can keep typing to redirect`
              : draftImages.length
                ? `${draftImages.length} image${draftImages.length === 1 ? '' : 's'} attached`
                : ''}
        </p>
      </div>

      {browser && browserOpen ? (
        <BotBrowserViewer
          browser={browser}
          assist={assist ? { id: assist.id, detail: assist.detail } : null}
          onResolveAssist={(id, done) => resolveApproval(id, done)}
          startInControl={takeOver}
          onClose={() => {
            setTakeOver(false)
            onBrowserOpenChange?.(false)
          }}
        />
      ) : null}
    </div>
  )
}
