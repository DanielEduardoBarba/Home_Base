'use client'

import dynamic from 'next/dynamic'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { focusableElements, trapTabKey } from '../lib/accessibleDialog'
import { api } from '../lib/api'
import {
  BOT_CHAT_MODES,
  BOT_PRESENCE_FORMS,
  normalizeBotChatMode,
  type BotChatMode,
  type BotPresenceForm,
} from '../lib/botChatTypes'
import { useNotify } from '../lib/NotifyContext'
import { useSharedBrowser } from '../hooks/useSharedBrowser'
import {
  activityToastCandidates,
  botSeenKey,
  groupSeenKey,
  isUnread,
  slimActivity,
  sortSectionRosterByActivity,
  type BotsActivitySlice,
} from '../lib/botsRosterActivity'
import type {
  BotGroup,
  BotMemoryItem,
  BotProfile,
  BotRoutine,
  BotSection,
  BotsActivity,
  BotsSettings,
  Project,
} from '../lib/types'
import { BotsSettings as BotsSettingsPanel } from './BotsSettings'
import { ConsoleIcon } from './ConsoleIcon'
import { HomeIconButton } from './HomeGlyph'
import { LoadState } from './LoadState'
import { BotConnectorsPanel } from './bots/BotConnectorsPanel'
import { BotTriggersPanel } from './bots/BotTriggersPanel'
import { BotWorkersPanel } from './bots/BotWorkersPanel'
import { BotSpendPanel } from './bots/BotSpendPanel'
import { BotTranscriptGrantsPanel } from './bots/BotTranscriptGrantsPanel'
import { duplicateNotice, normalizeSlugInput } from '../lib/botCloneView'
import { BotDetailsPanel } from './bots/BotDetailsPanel'
import { BotPresenceBlob } from './bots/BotPresenceBlob'

const BotChatPanel = dynamic(
  () => import('./bots/BotChatPanel').then((m) => m.BotChatPanel),
  { ssr: false },
)

const FilesTab = dynamic(() => import('./FilesTab').then((m) => m.FilesTab), {
  ssr: false,
})

const SIDEBAR_WIDTH_KEY = 'hb-bots-sidebar-width'
const SELECTION_KEY = 'hb-bots-selection'
const COMPACT_KEY = 'hb-bots-compact'
const DETAILS_KEY = 'hb-bots-details'
const SEEN_KEY = 'hb-bots-seen'
/** Sidebar width when collapsed to avatars only. */
const SIDEBAR_COMPACT = 64

function readFlag(key: string, fallback: boolean): boolean {
  if (typeof window === 'undefined') return fallback
  try {
    const v = window.localStorage.getItem(key)
    return v == null ? fallback : v === '1'
  } catch {
    return fallback
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    window.localStorage.setItem(key, on ? '1' : '0')
  } catch {
    /* ignore */
  }
}

/**
 * When each chat was last looked at — drives the unread dot in the roster.
 * `__init` is the first time Bots was opened on this device: anything older
 * counts as read, so a fresh browser does not light up every row.
 */
function readSeen(): Record<string, number> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = JSON.parse(window.localStorage.getItem(SEEN_KEY) || '{}') as Record<string, number>
    if (raw && typeof raw === 'object' && raw.__init) return raw
  } catch {
    /* fall through to a fresh map */
  }
  const fresh = { __init: Date.now() }
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(fresh))
  } catch {
    /* ignore */
  }
  return fresh
}

/** "now", "5m", "3h", "Tue" — compact last-activity stamp for a roster row. */
function shortWhen(at?: number): string {
  if (!at) return ''
  const diff = Date.now() - at
  if (diff < 60_000) return 'now'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`
  try {
    return new Date(at).toLocaleDateString([], { weekday: 'short' })
  } catch {
    return ''
  }
}
/** Match .hb-bots mobile breakpoint — roster OR full-screen chat (Grok-style). */
const BOTS_NARROW_MQ = '(max-width: 900px)'
const SIDEBAR_MIN = 200
const SIDEBAR_MAX = 480
const SIDEBAR_DEFAULT = 280

function readSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_DEFAULT
  let raw: string | null = null
  try {
    raw = window.localStorage.getItem(SIDEBAR_WIDTH_KEY)
  } catch {
    raw = null
  }
  // Nothing saved yet → the default (Number(null) is 0, which would clamp to the minimum).
  const n = raw == null || raw === '' ? NaN : Number(raw)
  if (!Number.isFinite(n)) return SIDEBAR_DEFAULT
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(n)))
}

function readStoredSelection(): Selection {
  if (typeof window === 'undefined') return { kind: 'none' }
  try {
    const raw = window.localStorage.getItem(SELECTION_KEY)
    if (!raw) return { kind: 'none' }
    const parsed = JSON.parse(raw) as Selection
    if (parsed?.kind === 'bot' && typeof parsed.botId === 'string') {
      return { kind: 'bot', botId: parsed.botId }
    }
    if (parsed?.kind === 'group' && typeof parsed.groupId === 'string') {
      return { kind: 'group', groupId: parsed.groupId }
    }
  } catch {
    /* ignore */
  }
  return { kind: 'none' }
}

function writeStoredSelection(next: Selection) {
  if (typeof window === 'undefined') return
  try {
    if (next.kind === 'none') window.localStorage.removeItem(SELECTION_KEY)
    else window.localStorage.setItem(SELECTION_KEY, JSON.stringify(next))
  } catch {
    /* ignore */
  }
}

function resolveClientBotModel(
  bot: { model?: string } | null | undefined,
  botsDefaultModel: string,
): string {
  const own = String(bot?.model || '').trim()
  if (own && own.toLowerCase() !== 'auto') return own
  const master = String(botsDefaultModel || 'auto').trim() || 'auto'
  if (master && master.toLowerCase() !== 'auto') return master
  return 'auto'
}

type Selection =
  | { kind: 'none' }
  | { kind: 'bot'; botId: string }
  | { kind: 'group'; groupId: string }

type Drawer = 'none' | 'create' | 'group' | 'section' | 'profile' | 'settings'
/** Grok-style profile panes — one stable sheet; switch via dropdown (not bottom buttons). */
type ProfileSection =
  | 'overview'
  | 'customize'
  | 'routines'
  | 'connectors'
  | 'triggers'
  | 'workers'
  | 'memory'
  | 'workspace'
  | 'control'

const PROFILE_SECTIONS: { id: ProfileSection; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'customize', label: 'Customize' },
  { id: 'routines', label: 'Routines' },
  { id: 'connectors', label: 'Connectors' },
  { id: 'triggers', label: 'Triggers' },
  { id: 'workers', label: 'Workers' },
  { id: 'memory', label: 'Memory' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'control', label: 'Computer use' },
]

function RosterDrawing() {
  return (
    <svg className="hb-drawing hb-bots-drawing" viewBox="0 0 252 132" fill="none" stroke="currentColor" strokeLinejoin="round" aria-hidden>
      <g opacity=".36">
        <path d="M32 36h188M32 100h188M90 8v116m72-116v116" strokeDasharray="3 4" />
        <path d="M123 67H67L49 49H22m107 18h56l18 18h27M60 88h16m-8-8v16m108-50h16m-8-8v16" />
        <circle cx="126" cy="67" r="57" />
      </g>
      <path d="M84 55h-6v24h6m84-24h6v24h-6M126 36V22" strokeWidth="2" />
      <circle cx="126" cy="20" r="4" fill="currentColor" />
      <rect x="84" y="36" width="84" height="64" rx="16" fill="var(--hb-panel)" strokeWidth="1.5" />
      <rect x="84" y="36" width="84" height="64" rx="16" fill="var(--hb-accent-soft)" />
      <rect x="94" y="48" width="64" height="36" rx="11" fill="var(--hb-field)" strokeOpacity=".55" />
      <path d="M114 62v8m24-8v8" strokeWidth="5" strokeLinecap="round" />
      <path d="M119 92h14" strokeWidth="2" strokeLinecap="round" />
      <g fill="var(--hb-field)">
        <circle cx="22" cy="49" r="4" /><circle cx="230" cy="85" r="4" />
        <path d="M20 81h28v18h-9l-7 6v-6H20zM204 33h28v18h-7v6l-7-6h-14z" />
      </g>
      <path d="M28 90h.1m6 0h.1m6 0h.1M212 42h.1m6 0h.1m6 0h.1" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Home Base Bots — roster sidebar (sections + seatmates + groups) and
 * dedicated Cursor chat per bot/group. Unique HB product surface.
 */
export function HomeBotsTab({
  projects,
  onSelect,
  onHome,
  onGoArea,
  onProjectsMaybeChanged,
}: {
  projects: Project[]
  onSelect: (id: string) => void
  onHome: () => void
  /** Jump to Vision / Agent / Settings from Computer use / Workspace. */
  onGoArea?: (area: 'vision' | 'agent' | 'settings' | 'homework') => void
  /** Called after create/delete so the parent can reload projects.json. */
  onProjectsMaybeChanged?: () => void
}) {
  const { unlockAudio, ping } = useNotify()
  const [sections, setSections] = useState<BotSection[]>([])
  const [bots, setBots] = useState<BotProfile[]>([])
  const [groups, setGroups] = useState<BotGroup[]>([])
  const [root, setRoot] = useState('')
  const [botsDefaultModel, setBotsDefaultModel] = useState('auto')
  const [showHidden, setShowHidden] = useState(false)
  const [selection, setSelection] = useState<Selection>(() => readStoredSelection())
  const [selectionReady, setSelectionReady] = useState(false)
  const [rosterError, setRosterError] = useState('')
  const [drawer, setDrawer] = useState<Drawer>('none')
  const [profileSection, setProfileSection] = useState<ProfileSection>('overview')
  const [workspaceCopied, setWorkspaceCopied] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [memory, setMemory] = useState<{ bot: BotMemoryItem[]; shared: BotMemoryItem[] } | null>(
    null,
  )
  const [routines, setRoutines] = useState<BotRoutine[]>([])
  const [routineName, setRoutineName] = useState('Health check')
  const [routineCron, setRoutineCron] = useState('*/15 * * * *')
  const [routineShell, setRoutineShell] = useState('curl -sf http://127.0.0.1:8080/api/health')
  const [routineWake, setRoutineWake] = useState('preflight_fail')
  const [routinePrompt, setRoutinePrompt] = useState(
    'Preflight failed — diagnose and report what broke.',
  )
  const [modelOptions, setModelOptions] = useState<{ id: string; label?: string }[]>([
    { id: 'auto', label: 'auto' },
  ])
  const [sessionModel, setSessionModel] = useState('auto')
  const [sessionMode, setSessionMode] = useState<BotChatMode>('agent')
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT)
  const [narrow, setNarrow] = useState(false)
  /** Phone/tablet: list scene vs pushed chat scene (desktop ignores). */
  const [mobileScene, setMobileScene] = useState<'roster' | 'chat'>('roster')
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const resizingRef = useRef(false)
  const searchRef = useRef<HTMLInputElement>(null)

  const [primaryBotId, setPrimaryBotId] = useState<string | null>(null)
  const [hiddenCount, setHiddenCount] = useState(0)
  const [activity, setActivity] = useState<BotsActivity>({ bots: {}, groups: {} })
  const [botsSettings, setBotsSettings] = useState<BotsSettings | null>(null)
  const [search, setSearch] = useState('')
  const [compact, setCompact] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [browserOpen, setBrowserOpen] = useState(false)
  const [seen, setSeen] = useState<Record<string, number>>({})
  /** Roster row menu, anchored to where it was opened (fixed coordinates). */
  const [rowMenu, setRowMenu] = useState<{
    kind: 'bot' | 'group'
    id: string
    x: number
    y: number
  } | null>(null)

  /** Last activity snapshot for toast diffs (null until first poll seeds). */
  const activityPrevRef = useRef<BotsActivitySlice | null>(null)
  const toastSeenRef = useRef(seen)
  const botsRef = useRef(bots)
  const groupsRef = useRef(groups)
  const narrowRef = useRef(narrow)
  const mobileSceneRef = useRef(mobileScene)
  const selectionRef = useRef(selection)

  // Frames stream only while the viewer or the details panel is showing them.
  const browser = useSharedBrowser(browserOpen || detailsOpen)

  toastSeenRef.current = seen
  botsRef.current = bots
  groupsRef.current = groups
  narrowRef.current = narrow
  mobileSceneRef.current = mobileScene
  selectionRef.current = selection

  useEffect(() => {
    setSidebarWidth(readSidebarWidth())
    setCompact(readFlag(COMPACT_KEY, false))
    setDetailsOpen(readFlag(DETAILS_KEY, false))
    setSeen(readSeen())
  }, [])

  const toggleCompact = useCallback(() => {
    setCompact((c) => {
      writeFlag(COMPACT_KEY, !c)
      return !c
    })
  }, [])

  const toggleDetails = useCallback(() => {
    setDetailsOpen((d) => {
      writeFlag(DETAILS_KEY, !d)
      return !d
    })
  }, [])

  const markSeen = useCallback((key: string) => {
    setSeen((prev) => {
      const next = { ...prev, [key]: Date.now() }
      try {
        window.localStorage.setItem(SEEN_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mq = window.matchMedia(BOTS_NARROW_MQ)
    const sync = () => setNarrow(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    if (!createMenuOpen && !rowMenu) return
    const opener = document.activeElement
    const menu = menuRef.current
    if (menu) focusableElements(menu)[0]?.focus({ preventScroll: true })
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Element | null
      if (t?.closest?.('.hb-bots-menu') || t?.closest?.('.hb-bots-row-menu')) return
      setCreateMenuOpen(false)
      setRowMenu(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCreateMenuOpen(false)
        setRowMenu(null)
        if (opener instanceof HTMLElement) opener.focus()
      } else if (menu?.contains(document.activeElement) && !e.altKey && !e.metaKey && !e.ctrlKey) {
        const items = focusableElements(menu)
        const at = items.findIndex((item) => item === document.activeElement)
        if (at < 0) return
        if (e.key === 'ArrowDown') items[(at + 1) % items.length]?.focus()
        else if (e.key === 'ArrowUp') items[(at + items.length - 1) % items.length]?.focus()
        else if (e.key === 'Home') items[0]?.focus()
        else if (e.key === 'End') items[items.length - 1]?.focus()
        else return
        e.preventDefault()
      }
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [createMenuOpen, rowMenu])

  const onResizePointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    resizingRef.current = true
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    const onMove = (ev: PointerEvent) => {
      if (!resizingRef.current || !bodyRef.current) return
      const left = bodyRef.current.getBoundingClientRect().left
      const next = Math.min(
        SIDEBAR_MAX,
        Math.max(SIDEBAR_MIN, Math.round(ev.clientX - left)),
      )
      setSidebarWidth(next)
    }
    const onUp = (ev: PointerEvent) => {
      resizingRef.current = false
      try {
        el.releasePointerCapture(ev.pointerId)
      } catch {
        /* ignore */
      }
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
      setSidebarWidth((w) => {
        try {
          window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(w))
        } catch {
          /* ignore */
        }
        return w
      })
    }
    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
  }, [])

  // Create form
  const [newName, setNewName] = useState('')
  const [newLabel, setNewLabel] = useState('')
  const [newInstructions, setNewInstructions] = useState('')
  const [newSectionId, setNewSectionId] = useState('')
  const [newModel, setNewModel] = useState('auto')
  const [newChatMode, setNewChatMode] = useState<BotChatMode>('agent')
  const [newForm, setNewForm] = useState<BotPresenceForm | ''>('')

  // Customize form
  const [editName, setEditName] = useState('')
  const [editLabel, setEditLabel] = useState('')
  const [editColor, setEditColor] = useState('#2F6FED')
  const [editAvatar, setEditAvatar] = useState('')
  const [editInstructions, setEditInstructions] = useState('')
  const [editSectionId, setEditSectionId] = useState('')
  const [editModel, setEditModel] = useState('auto')
  const [editChatMode, setEditChatMode] = useState<BotChatMode>('agent')
  const [editForm, setEditForm] = useState<BotPresenceForm | ''>('')

  // Memory form
  const [memText, setMemText] = useState('')
  const [memShared, setMemShared] = useState(false)

  // Group form
  const [groupName, setGroupName] = useState('')
  const [groupBotIds, setGroupBotIds] = useState<string[]>([])

  // Section form
  const [sectionName, setSectionName] = useState('')

  const applySelection = useCallback(
    (next: Selection, projectId?: string) => {
      setSelection(next)
      writeStoredSelection(next)
      if (projectId) onSelect(projectId)
      if (next.kind === 'bot' || next.kind === 'group') setMobileScene('chat')
      else setMobileScene('roster')
    },
    [onSelect],
  )

  const backToRoster = useCallback(() => {
    setMobileScene('roster')
  }, [])

  useEffect(() => {
    if (!(narrow && mobileScene === 'chat')) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || browserOpen) return
      if (drawer !== 'none' || createMenuOpen || rowMenu) return
      e.preventDefault()
      backToRoster()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [
    narrow,
    mobileScene,
    browserOpen,
    drawer,
    createMenuOpen,
    rowMenu,
    backToRoster,
  ])

  const refresh = useCallback(async () => {
    try {
      const r = await api.botsRoster(showHidden)
      setSections(r.sections)
      setBots(r.bots)
      setGroups(r.groups)
      setRoot(r.root)
      setBotsDefaultModel(r.defaultModel || 'auto')
      setPrimaryBotId(r.primaryBotId || null)
      setHiddenCount(r.hiddenCount || 0)
      setRosterError('')
      setError('')
      setSelectionReady(true)
    } catch (e) {
      setRosterError(e instanceof Error ? e.message : String(e))
    }
  }, [showHidden])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const retryRoster = useCallback(() => {
    setRosterError('')
    void refresh()
  }, [refresh])

  // Collaboration / reasoning-depth names for the details panel.
  useEffect(() => {
    void api
      .botsSettings()
      .then(setBotsSettings)
      .catch(() => undefined)
  }, [])

  // Roster status: who is working and the latest message per chat. Light poll,
  // paused while the tab is in the background. Newer at on an unfocused chat
  // → in-app toast (NotifyContext.ping); focused chat stays silent + markSeen.
  useEffect(() => {
    let cancelled = false
    const focusedKeyNow = (): string => {
      const sel = selectionRef.current
      if (narrowRef.current && mobileSceneRef.current !== 'chat') return ''
      if (sel.kind === 'bot') return botSeenKey(sel.botId)
      if (sel.kind === 'group') return groupSeenKey(sel.groupId)
      return ''
    }
    const pull = () => {
      if (document.visibilityState === 'hidden') return
      void api
        .botsActivity()
        .then((a) => {
          if (cancelled) return
          const next = slimActivity(a)
          const prev = activityPrevRef.current
          const focusedKey = focusedKeyNow()
          const botNames: Record<string, string> = {}
          for (const b of botsRef.current) botNames[b.id] = b.name
          const groupNames: Record<string, string> = {}
          for (const g of groupsRef.current) groupNames[g.id] = g.name
          for (const toast of activityToastCandidates({
            prev,
            next,
            focusedKey,
            seen: toastSeenRef.current,
            botNames,
            groupNames,
          })) {
            ping({ title: toast.title, body: toast.body, category: toast.category })
          }
          activityPrevRef.current = next
          setActivity(a)
        })
        .catch(() => undefined)
    }
    pull()
    const t = window.setInterval(pull, 4000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') pull()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(t)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ping])

  // Restore last bot/group once roster is loaded; clear if it vanished.
  useEffect(() => {
    if (!selectionReady) return
    if (selection.kind === 'none') return
    if (selection.kind === 'bot') {
      const bot = bots.find((b) => b.id === selection.botId)
      if (!bot) {
        applySelection({ kind: 'none' })
        return
      }
      onSelect(bot.projectId)
      return
    }
    const group = groups.find((g) => g.id === selection.groupId)
    if (!group) {
      applySelection({ kind: 'none' })
      return
    }
    onSelect(group.projectId)
  }, [selectionReady, bots, groups, selection, applySelection, onSelect])

  useEffect(() => {
    void api
      .cursorModels()
      .then((r) => {
        const models = (r.models || []).map((m) => ({
          id: m.id,
          label: m.displayName || m.id,
        }))
        const withAuto = models.some((m) => m.id === 'auto')
          ? models
          : [{ id: 'auto', label: 'auto' }, ...models]
        setModelOptions(withAuto)
      })
      .catch(() => {})
  }, [])

  const selectedBot = useMemo(() => {
    if (selection.kind !== 'bot') return null
    return bots.find((b) => b.id === selection.botId) || null
  }, [selection, bots])

  const selectedGroup = useMemo(() => {
    if (selection.kind !== 'group') return null
    return groups.find((g) => g.id === selection.groupId) || null
  }, [selection, groups])

  const loadRoutines = async (botId: string) => {
    try {
      const r = await api.botRoutines(botId)
      setRoutines(r.routines || [])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const fillCustomizeFields = (bot: BotProfile) => {
    setEditName(bot.name)
    setEditLabel(bot.label || '')
    setEditColor(bot.color)
    setEditAvatar(bot.avatar)
    setEditInstructions(bot.instructions || '')
    setEditSectionId(bot.sectionId || '')
    setEditModel(bot.model || 'auto')
    setEditChatMode(normalizeBotChatMode(bot.chatMode))
    setEditForm(bot.form || '')
  }

  const openCustomize = (bot: BotProfile) => {
    fillCustomizeFields(bot)
    applySelection({ kind: 'bot', botId: bot.id })
    setProfileSection('customize')
    setDrawer('profile')
    void loadRoutines(bot.id)
  }

  /** Grok-style profile sheet: stable shell + section dropdown (customize / routines / …). */
  const openBotProfile = (botId: string, section: ProfileSection = 'overview') => {
    const bot = bots.find((b) => b.id === botId)
    if (!bot) return
    applySelection({ kind: 'bot', botId: bot.id })
    fillCustomizeFields(bot)
    setProfileSection(section)
    setWorkspaceCopied(false)
    setDrawer('profile')
    void loadRoutines(bot.id)
    if (section === 'memory') void openMemory(bot, false)
  }

  useEffect(() => {
    if (selection.kind === 'bot') {
      const bot = bots.find((b) => b.id === selection.botId)
      if (!bot) return
      setSessionModel(resolveClientBotModel(bot, botsDefaultModel))
      setSessionMode(normalizeBotChatMode(bot.chatMode))
    } else if (selection.kind === 'group') {
      const g = groups.find((x) => x.id === selection.groupId)
      const host = g ? bots.find((b) => b.id === g.botIds[0]) : null
      setSessionModel(resolveClientBotModel(host, botsDefaultModel))
      setSessionMode(normalizeBotChatMode(host?.chatMode))
    }
  }, [selection, bots, groups, botsDefaultModel])

  const openMemory = async (bot: BotProfile, switchDrawer = true) => {
    try {
      const m = await api.botMemoryList(bot.id)
      setMemory(m)
      setMemText('')
      setMemShared(false)
      if (switchDrawer) {
        fillCustomizeFields(bot)
        applySelection({ kind: 'bot', botId: bot.id })
        setProfileSection('memory')
        setDrawer('profile')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const selectProfileSection = (section: ProfileSection) => {
    setProfileSection(section)
    setWorkspaceCopied(false)
    if (section === 'memory' && selectedBot) void openMemory(selectedBot, false)
    if (section === 'routines' && selectedBot) void loadRoutines(selectedBot.id)
    if (section === 'customize' && selectedBot) fillCustomizeFields(selectedBot)
  }

  const copyWorkspacePath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path)
      setWorkspaceCopied(true)
      window.setTimeout(() => setWorkspaceCopied(false), 1600)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const botWorkspaceProject = useMemo((): Project | null => {
    if (!selectedBot) return null
    const found = projects.find((p) => p.id === selectedBot.projectId)
    if (found) return found
    return {
      id: selectedBot.projectId,
      name: selectedBot.name,
      path: selectedBot.workspacePath,
      ports: [],
      actions: [],
      exists: true,
    }
  }, [selectedBot, projects])

  const botsBySection = useMemo(() => {
    const map = new Map<string | null, BotProfile[]>()
    map.set(null, [])
    for (const s of sections) map.set(s.id, [])
    for (const b of bots) {
      const key = b.sectionId && map.has(b.sectionId) ? b.sectionId : null
      map.get(key)!.push(b)
    }
    return map
  }, [bots, sections])

  const groupsBySection = useMemo(() => {
    const map = new Map<string | null, BotGroup[]>()
    map.set(null, [])
    for (const s of sections) map.set(s.id, [])
    for (const g of groups) {
      const key = g.sectionId && map.has(g.sectionId) ? g.sectionId : null
      map.get(key)!.push(g)
    }
    return map
  }, [groups, sections])

  const createBot = async () => {
    const name = newName.trim()
    if (!name) return
    setBusy(true)
    try {
      const { bot } = await api.botCreate({
        name,
        label: newLabel.trim() || undefined,
        instructions: newInstructions.trim() || undefined,
        sectionId: newSectionId || undefined,
        model: newModel.trim() || 'auto',
        chatMode: newChatMode,
        form: newForm || undefined,
      })
      setNewName('')
      setNewLabel('')
      setNewInstructions('')
      setNewSectionId('')
      setNewModel('auto')
      setNewChatMode('agent')
      setNewForm('')
      setDrawer('none')
      onProjectsMaybeChanged?.()
      await refresh()
      applySelection({ kind: 'bot', botId: bot.id }, bot.projectId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const saveCustomize = async () => {
    if (!selectedBot) return
    setBusy(true)
    try {
      await api.botUpdate(selectedBot.id, {
        name: editName.trim(),
        label: editLabel.trim() || null,
        color: editColor,
        avatar: editAvatar.trim() || selectedBot.avatar,
        instructions: editInstructions,
        sectionId: editSectionId || null,
        model: editModel.trim() || 'auto',
        chatMode: editChatMode,
        form: editForm || null,
      })
      await refresh()
      setProfileSection('overview')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const addMemory = async () => {
    if (!selectedBot || !memText.trim()) return
    setBusy(true)
    try {
      await api.botMemoryAdd(selectedBot.id, {
        text: memText.trim(),
        shared: memShared,
        kind: 'fact',
      })
      const m = await api.botMemoryList(selectedBot.id)
      setMemory(m)
      setMemText('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const forgetMemory = async (id: string) => {
    if (!selectedBot) return
    try {
      await api.botMemoryForget(id, selectedBot.id)
      const m = await api.botMemoryList(selectedBot.id)
      setMemory(m)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const createGroup = async () => {
    if (groupBotIds.length < 2) {
      setError('Pick at least 2 bots for a group')
      return
    }
    setBusy(true)
    try {
      const { group } = await api.botGroupCreate({
        name: groupName.trim() || undefined,
        botIds: groupBotIds,
      })
      setGroupName('')
      setGroupBotIds([])
      setDrawer('none')
      await refresh()
      applySelection({ kind: 'group', groupId: group.id }, group.projectId)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const createSection = async () => {
    const name = sectionName.trim()
    if (!name) return
    setBusy(true)
    try {
      await api.botSectionUpsert({ name })
      setSectionName('')
      setDrawer('none')
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const query = search.trim().toLowerCase()
  const matchesSearch = (text: string) => !query || text.toLowerCase().includes(query)

  // Looking at a chat marks it read; new activity while it is open stays read.
  const selectionKey =
    selection.kind === 'bot'
      ? botSeenKey(selection.botId)
      : selection.kind === 'group'
        ? groupSeenKey(selection.groupId)
        : ''
  const selectionAt =
    selection.kind === 'bot'
      ? activity.bots[selection.botId]?.at
      : selection.kind === 'group'
        ? activity.groups[selection.groupId]?.at
        : undefined
  /** Chat is focused for unread/toast purposes (desktop always; mobile only in chat scene). */
  const chatFocused = !!selectionKey && !(narrow && mobileScene !== 'chat')
  useEffect(() => {
    if (!chatFocused || !selectionKey) return
    markSeen(selectionKey)
  }, [chatFocused, selectionKey, selectionAt, markSeen])

  const openRowMenu = (
    kind: 'bot' | 'group',
    id: string,
    at: { clientX: number; clientY: number },
  ) => {
    setCreateMenuOpen(false)
    // Keep the menu on screen near the edges.
    const x = Math.min(at.clientX, window.innerWidth - 200)
    const y = Math.min(at.clientY, window.innerHeight - 260)
    setRowMenu({ kind, id, x: Math.max(8, x), y: Math.max(8, y) })
  }

  const renderBotRow = (bot: BotProfile) => {
    const active = selection.kind === 'bot' && selection.botId === bot.id
    const act = activity.bots[bot.id]
    const working = !!act?.working
    const isPrimary = bot.id === primaryBotId
    const rowFocused = chatFocused && active
    const unread = !rowFocused && isUnread(seen, botSeenKey(bot.id), act?.at)
    const sub = working
      ? act?.where && act.where !== 'chat'
        ? `Working in ${act.where}`
        : 'Working…'
      : act?.preview || bot.label || ''
    return (
      <div
        key={bot.id}
        className={`hb-bots-row${active ? ' is-active' : ''}${working ? ' is-working' : ''}${
          bot.hidden ? ' is-hidden' : ''
        }`}
        onContextMenu={(e) => {
          e.preventDefault()
          openRowMenu('bot', bot.id, e)
        }}
      >
        <button
          type="button"
          className="hb-bots-row-main"
          title={compact ? `${bot.name}${bot.label ? ` · ${bot.label}` : ''}` : undefined}
          aria-label={compact && !narrow ? `${bot.name}${unread ? ', new messages' : ''}` : undefined}
          aria-current={active ? 'true' : undefined}
          onClick={() => {
            unlockAudio()
            applySelection({ kind: 'bot', botId: bot.id }, bot.projectId)
            setDrawer('none')
          }}
        >
          <span className="hb-bots-row-avatar">
            <BotPresenceBlob
              id={bot.id}
              color={bot.color}
              form={bot.form}
              size={34}
              streaming={working}
              phase={working ? 'thinking' : 'idle'}
            />
            {unread ? <i className="hb-bots-row-unread" aria-label="New messages" /> : null}
          </span>
          <span className="hb-bots-row-text">
            <span className="hb-bots-row-name">
              <span>{bot.name}</span>
              {isPrimary ? <em className="hb-bots-badge">primary</em> : null}
              {bot.pinned && !isPrimary ? (
                <em className="hb-bots-pin" title="Pinned" aria-label="Pinned">
                  ◆
                </em>
              ) : null}
            </span>
            {sub ? <span className="hb-bots-row-label">{sub}</span> : null}
          </span>
          {act?.at && !working ? <time className="hb-bots-row-when">{shortWhen(act.at)}</time> : null}
        </button>
        <button
          type="button"
          className="hb-bots-row-more"
          aria-label={`More for ${bot.name}`}
          aria-haspopup="menu"
          aria-expanded={rowMenu?.kind === 'bot' && rowMenu.id === bot.id}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            openRowMenu('bot', bot.id, { clientX: r.left, clientY: r.bottom + 4 })
          }}
        >
          ⋯
        </button>
      </div>
    )
  }

  const renderGroupRow = (g: BotGroup) => {
    const active = selection.kind === 'group' && selection.groupId === g.id
    const act = activity.groups[g.id]
    const members = g.botIds
      .map((id) => bots.find((b) => b.id === id))
      .filter(Boolean) as BotProfile[]
    const workingNames = (act?.working || [])
      .map((id) => members.find((m) => m.id === id)?.name)
      .filter(Boolean) as string[]
    const working = workingNames.length > 0
    const rowFocused = chatFocused && active
    const unread = !rowFocused && isUnread(seen, groupSeenKey(g.id), act?.at)
    const sub = working
      ? `${workingNames.join(', ')} working…`
      : act?.preview
        ? `${act.who ? `${act.who}: ` : ''}${act.preview}`
        : members.map((m) => m.name).join(', ')
    return (
      <div
        key={g.id}
        className={`hb-bots-row hb-bots-row--group${active ? ' is-active' : ''}${
          working ? ' is-working' : ''
        }`}
        onContextMenu={(e) => {
          e.preventDefault()
          openRowMenu('group', g.id, e)
        }}
      >
        <button
          type="button"
          className="hb-bots-row-main"
          title={compact ? g.name : undefined}
          aria-label={compact && !narrow ? `${g.name}, room${unread ? ', new messages' : ''}` : undefined}
          aria-current={active ? 'true' : undefined}
          onClick={() => {
            unlockAudio()
            applySelection({ kind: 'group', groupId: g.id }, g.projectId)
            setDrawer('none')
          }}
        >
          <span className="hb-bots-row-avatar hb-bots-row-avatar--stack">
            {members.slice(0, 3).map((m) => (
              <BotPresenceBlob
                key={m.id}
                id={m.id}
                color={m.color}
                form={m.form}
                size={22}
                streaming={!!act?.working.includes(m.id)}
                phase={act?.working.includes(m.id) ? 'thinking' : 'idle'}
              />
            ))}
            {unread ? <i className="hb-bots-row-unread" aria-label="New messages" /> : null}
          </span>
          <span className="hb-bots-row-text">
            <span className="hb-bots-row-name">
              <span>{g.name}</span>
              <ConsoleIcon name="team" />
            </span>
            <span className="hb-bots-row-label">{sub}</span>
          </span>
          {act?.at && !working ? <time className="hb-bots-row-when">{shortWhen(act.at)}</time> : null}
        </button>
        <button
          type="button"
          className="hb-bots-row-more"
          aria-label={`More for ${g.name}`}
          aria-haspopup="menu"
          aria-expanded={rowMenu?.kind === 'group' && rowMenu.id === g.id}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            openRowMenu('group', g.id, { clientX: r.left, clientY: r.bottom + 4 })
          }}
        >
          ⋯
        </button>
      </div>
    )
  }

  const renderSectionBlock = (sectionId: string | null, title: string) => {
    const sectionBots = (botsBySection.get(sectionId) || []).filter((b) =>
      matchesSearch(`${b.name} ${b.label || ''}`),
    )
    const sectionGroups = (groupsBySection.get(sectionId) || []).filter((g) =>
      matchesSearch(
        `${g.name} ${g.botIds.map((id) => bots.find((b) => b.id === id)?.name || '').join(' ')}`,
      ),
    )
    if (!sectionBots.length && !sectionGroups.length) {
      // Empty named sections stay visible (drop targets) unless a search hides them.
      if (sectionId === null || query) return null
      return (
        <div key={sectionId} className="hb-bots-section">
          <h2 className="hb-label hb-bots-section-title">{title}</h2>
          <p className="hb-bots-empty-hint">Empty section</p>
        </div>
      )
    }
    const ordered = sortSectionRosterByActivity(sectionBots, sectionGroups, activity)
    const botMap = new Map(sectionBots.map((b) => [b.id, b]))
    const groupMap = new Map(sectionGroups.map((g) => [g.id, g]))
    return (
      <div key={sectionId || 'none'} className="hb-bots-section">
        <h2 className="hb-label hb-bots-section-title">{title}</h2>
        {ordered.map((row) => {
          if (row.kind === 'group') {
            const g = groupMap.get(row.id)
            return g ? renderGroupRow(g) : null
          }
          const b = botMap.get(row.id)
          return b ? renderBotRow(b) : null
        })}
      </div>
    )
  }

  /** Bots and rooms in the order the roster shows them (for Alt+↑/↓). */
  const rosterOrder = useMemo(() => {
    const out: Selection[] = []
    const keys: Array<string | null> = [...sections.map((s) => s.id), null]
    for (const key of keys) {
      const sectionBots = botsBySection.get(key) || []
      const sectionGroups = groupsBySection.get(key) || []
      for (const row of sortSectionRosterByActivity(sectionBots, sectionGroups, activity)) {
        if (row.kind === 'group') out.push({ kind: 'group', groupId: row.id })
        else out.push({ kind: 'bot', botId: row.id })
      }
    }
    return out
  }, [sections, groupsBySection, botsBySection, activity])

  const openCreateBot = () => {
    setDrawer('create')
    setNewName('')
    setNewLabel('')
    setNewInstructions('')
    setNewSectionId('')
    setNewModel('auto')
    setNewChatMode('agent')
    setNewForm('')
  }

  const openSettings = () => {
    setCreateMenuOpen(false)
    setRowMenu(null)
    setDrawer('settings')
  }

  // Escape and the Tab trap live on the dialog, so focus has to start inside it.
  // Dialogs whose first field autofocuses keep that; the rest focus the dialog itself.
  useEffect(() => {
    const modal = modalRef.current
    if (drawer !== 'none' && modal && !modal.contains(document.activeElement)) modal.focus()
  }, [drawer])

  const selectedParticipants = useMemo(() => {
    const asParticipant = (b: BotProfile) => ({
      id: b.id,
      name: b.name,
      color: b.color,
      form: b.form,
      avatar: b.avatar,
      label: b.label,
    })
    if (selectedBot) {
      // The bot itself comes first; teammates follow so a hand-off from one
      // of them shows with that teammate's own face and color.
      return [
        asParticipant(selectedBot),
        ...bots.filter((b) => b.id !== selectedBot.id).map(asParticipant),
      ]
    }
    if (selectedGroup) {
      return selectedGroup.botIds
        .map((id) => bots.find((b) => b.id === id))
        .filter((b): b is BotProfile => !!b)
        .map(asParticipant)
    }
    return []
  }, [selectedBot, selectedGroup, bots])

  // Keyboard: search (Ctrl/Cmd+K), collapse the roster (Ctrl/Cmd+B), and
  // previous / next chat (Alt+↑ / Alt+↓).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (drawer !== 'none' || browserOpen) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        if (compact) toggleCompact()
        if (narrow) setMobileScene('roster')
        window.setTimeout(() => searchRef.current?.focus(), 30)
        return
      }
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault()
        toggleCompact()
        return
      }
      if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        if (!rosterOrder.length) return
        e.preventDefault()
        const at = rosterOrder.findIndex((s) =>
          s.kind === 'bot'
            ? selection.kind === 'bot' && s.botId === selection.botId
            : s.kind === 'group' && selection.kind === 'group' && s.groupId === selection.groupId,
        )
        const step = e.key === 'ArrowDown' ? 1 : -1
        const next = rosterOrder[(at + step + rosterOrder.length) % rosterOrder.length]!
        if (next.kind === 'bot') {
          const b = bots.find((x) => x.id === next.botId)
          if (b) applySelection(next, b.projectId)
        } else if (next.kind === 'group') {
          const g = groups.find((x) => x.id === next.groupId)
          if (g) applySelection(next, g.projectId)
        }
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [
    drawer,
    browserOpen,
    compact,
    narrow,
    toggleCompact,
    rosterOrder,
    selection,
    bots,
    groups,
    applySelection,
  ])

  const menuBot = rowMenu?.kind === 'bot' ? bots.find((b) => b.id === rowMenu.id) || null : null
  const menuGroup =
    rowMenu?.kind === 'group' ? groups.find((g) => g.id === rowMenu.id) || null : null

  const setPrimary = async (botId: string | null) => {
    try {
      const r = await api.botSetPrimary(botId)
      setPrimaryBotId(r.primaryBotId)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const removeBot = (bot: BotProfile) => {
    if (!confirm(`Delete ${bot.name}? Its memory, routines and chat are removed. Files in its workspace stay on disk.`)) {
      return
    }
    void api
      .botDelete(bot.id)
      .then(() => {
        if (selection.kind === 'bot' && selection.botId === bot.id) applySelection({ kind: 'none' })
        onProjectsMaybeChanged?.()
        return refresh()
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }

  const removeGroup = (g: BotGroup) => {
    if (!confirm(`Delete the room "${g.name}"? The bots themselves are kept.`)) return
    void api
      .botGroupDelete(g.id)
      .then(() => {
        if (selection.kind === 'group' && selection.groupId === g.id) {
          applySelection({ kind: 'none' })
        }
        return refresh()
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }

  const renameGroup = (g: BotGroup, name: string) => {
    void api
      .botGroupUpdate(g.id, { name })
      .then(refresh)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }

  const setGroupLead = (g: BotGroup, botId: string | null) => {
    void api
      .botGroupUpdate(g.id, { leadBotId: botId })
      .then(refresh)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }

  const drawerTitle =
    drawer === 'create'
      ? 'New bot'
      : drawer === 'profile'
        ? selectedBot?.name || 'Profile'
        : drawer === 'group'
          ? 'New group'
          : drawer === 'section'
            ? 'New section'
            : drawer === 'settings'
              ? 'Bots settings'
              : ''

  const mobileChat = narrow && mobileScene === 'chat' && (selectedBot || selectedGroup)
  const rootClass = [
    'hb-bots',
    'h-full',
    'flex',
    'flex-col',
    'min-h-0',
    narrow ? (mobileChat ? 'is-mobile-chat' : 'is-mobile-roster') : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={rootClass}>
      <header className="hb-topbar hb-bots-topbar">
        <HomeIconButton onClick={onHome} />
        <div className="hb-bots-topbar-title">
          <h1>Bots</h1>
          {bots.length || groups.length ? (
            <span>
              {bots.length} {bots.length === 1 ? 'bot' : 'bots'} · {groups.length} {groups.length === 1 ? 'room' : 'rooms'}
            </span>
          ) : null}
        </div>
        <div className="hb-bots-topbar-actions">
          <button
            type="button"
            className="hb-bots-icon-btn"
            title="Bots settings: collaboration, reasoning depth and the default model"
            aria-label="Bots settings"
            onClick={openSettings}
          >
            <ConsoleIcon name="settings" />
          </button>
          <div className={`hb-bots-menu${createMenuOpen ? ' is-open' : ''}`}>
            <button
              type="button"
              className="hb-btn"
              title="Add"
              aria-label="Add"
              aria-expanded={createMenuOpen}
              aria-haspopup="menu"
              onClick={() => {
                setRowMenu(null)
                setCreateMenuOpen((o) => !o)
              }}
            >
              <ConsoleIcon name="add" /> Add <ConsoleIcon name="down" />
            </button>
            {createMenuOpen ? (
              <div ref={menuRef} className="hb-bots-menu-panel" role="menu" aria-label="Add">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false)
                    openCreateBot()
                  }}
                >
                  <ConsoleIcon name="bots" /> New bot
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={bots.length < 2}
                  onClick={() => {
                    setCreateMenuOpen(false)
                    setGroupName('')
                    setGroupBotIds([])
                    setDrawer('group')
                  }}
                >
                  <ConsoleIcon name="team" /> New group
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false)
                    setSectionName('')
                    setDrawer('section')
                  }}
                >
                  <ConsoleIcon name="list" /> New section
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {error ? (
        <div className="hb-bots-error" role="alert">
          {error}
          <button type="button" onClick={() => setError('')}>
            Dismiss
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="hb-bots-notice" role="status">
          {notice}
          <button type="button" onClick={() => setNotice('')}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="hb-bots-body" ref={bodyRef}>
        <aside
          className={`hb-bots-sidebar${compact && !narrow ? ' is-compact' : ''}`}
          style={{ width: compact && !narrow ? SIDEBAR_COMPACT : sidebarWidth }}
          aria-label="Bots and rooms"
        >
          <div className="hb-bots-sidebar-top">
            <div className="hb-bots-search-box">
              <ConsoleIcon name="search" />
              <input
                ref={searchRef}
                type="search"
                className="hb-input hb-bots-search"
                value={search}
                placeholder="Search bots"
                aria-label="Search bots and rooms"
                aria-keyshortcuts="Control+k Meta+k"
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setSearch('')
                    e.currentTarget.blur()
                  }
                }}
              />
            </div>
            <button
              type="button"
              className="hb-bots-icon-btn hb-bots-icon-btn--sm hb-bots-collapse"
              title={compact ? 'Expand the roster' : 'Collapse the roster to icons'}
              aria-label={compact ? 'Expand the roster' : 'Collapse the roster'}
              aria-pressed={compact}
              aria-keyshortcuts="Control+b Meta+b"
              onClick={toggleCompact}
            >
              <ConsoleIcon name={compact ? 'next' : 'previous'} />
            </button>
          </div>
          <div className="hb-bots-sidebar-scroll">
            {sections.map((s) => renderSectionBlock(s.id, s.name))}
            {renderSectionBlock(null, sections.length ? 'Everyone else' : 'Your bots')}
            <LoadState
              loaded={selectionReady}
              error={rosterError}
              isEmpty={!bots.length && !groups.length}
              label="Loading your bots…"
              errorTitle="Couldn’t load your bots."
              onRetry={retryRoster}
              empty={
                <div className="hb-bots-empty">
                  {narrow && <RosterDrawing />}
                  <h2>No bots yet</h2>
                  <p className="hb-bots-empty-hint">
                    Each bot has its own memory and a workspace under <code>{root || '~/BOT_WORKSPACES'}</code>.
                  </p>
                  {narrow && (
                    <button type="button" className="hb-btn hb-btn-primary" onClick={openCreateBot} title="New bot">
                      <ConsoleIcon name="add" /> New bot
                    </button>
                  )}
                </div>
              }
            >
              {query &&
              !bots.some((b) => matchesSearch(`${b.name} ${b.label || ''}`)) &&
              !groups.some((g) => matchesSearch(g.name)) ? (
                <p className="hb-bots-empty-hint" role="status">No bot or room matches “{search.trim()}”.</p>
              ) : null}
            </LoadState>
          </div>
          {hiddenCount > 0 || showHidden ? (
            <div className="hb-bots-sidebar-foot">
              <button
                type="button"
                className="hb-bots-hidden-toggle"
                aria-pressed={showHidden}
                onClick={() => setShowHidden((s) => !s)}
              >
                {showHidden ? 'Hide hidden bots' : `Hidden bots (${hiddenCount})`}
              </button>
            </div>
          ) : null}
        </aside>

        <div
          className="hb-bots-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize roster"
          aria-valuemin={SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={compact ? -1 : 0}
          onPointerDown={onResizePointerDown}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
            e.preventDefault()
            setSidebarWidth((w) => {
              const next = Math.min(
                SIDEBAR_MAX,
                Math.max(SIDEBAR_MIN, w + (e.key === 'ArrowRight' ? 16 : -16)),
              )
              try {
                window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next))
              } catch {
                /* ignore */
              }
              return next
            })
          }}
        />

        <main className="hb-bots-main">
          {selectedBot || selectedGroup ? (
            <div className="hb-bots-chat-panel">
              <BotChatPanel
                key={
                  selectedBot
                    ? `${selectedBot.projectId}:${selectedBot.primaryChatId}`
                    : `${selectedGroup!.projectId}:${selectedGroup!.chatId}`
                }
                projectId={selectedBot ? selectedBot.projectId : selectedGroup!.projectId}
                chatId={selectedBot ? selectedBot.primaryChatId : selectedGroup!.chatId}
                cwd={selectedBot?.workspacePath}
                participants={selectedParticipants}
                group={!selectedBot}
                model={sessionModel}
                chatMode={sessionMode}
                presence={
                  selectedBot
                    ? { id: selectedBot.id, color: selectedBot.color, form: selectedBot.form }
                    : undefined
                }
                title={selectedBot ? selectedBot.name : selectedGroup!.name}
                subtitle={
                  selectedBot
                    ? selectedBot.label || (selectedBot.id === primaryBotId ? 'Primary bot' : undefined)
                    : selectedGroup!.botIds
                        .map((id) => bots.find((b) => b.id === id)?.name || id.slice(0, 6))
                        .join(' · ')
                }
                onBack={narrow ? backToRoster : undefined}
                onOpenBotProfile={(botId, section) =>
                  openBotProfile(botId, (section as ProfileSection | undefined) || 'overview')
                }
                browser={browser}
                browserOpen={browserOpen}
                onBrowserOpenChange={setBrowserOpen}
                onToggleDetails={toggleDetails}
                detailsOpen={detailsOpen}
                headActions={
                  <button
                    type="button"
                    className="hb-bots-icon-btn hb-bots-icon-btn--sm"
                    title="More"
                    aria-label={selectedBot ? 'Bot menu' : 'Room menu'}
                    aria-haspopup="menu"
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect()
                      const at = { clientX: r.right - 190, clientY: r.bottom + 4 }
                      if (selectedBot) openRowMenu('bot', selectedBot.id, at)
                      else openRowMenu('group', selectedGroup!.id, at)
                    }}
                  >
                    <span className="hb-bots-icon-btn-glyph" aria-hidden>
                      ⋯
                    </span>
                  </button>
                }
              />
            </div>
          ) : !narrow && selectionReady ? (
            <div className="hb-bots-placeholder">
              <RosterDrawing />
              <h2>{bots.length || groups.length ? 'Pick a bot or a room' : 'Meet your first bot'}</h2>
              <p>
                {bots.length || groups.length
                  ? 'Choose a conversation from the roster. Use Alt + ↑ or ↓ to switch chats.'
                  : 'Give your bot a job and standing instructions. It remembers them between chats.'}
              </p>
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                onClick={openCreateBot}
                title="New bot"
              >
                <ConsoleIcon name="add" /> New bot
              </button>
            </div>
          ) : null}
        </main>

        {detailsOpen && (selectedBot || selectedGroup) ? (
          <BotDetailsPanel
            bot={selectedBot}
            group={selectedGroup}
            bots={bots}
            activity={activity}
            primaryBotId={primaryBotId}
            settings={botsSettings}
            browser={browser}
            onWatchBrowser={() => setBrowserOpen(true)}
            onOpenProfile={(botId, section) => openBotProfile(botId, section || 'overview')}
            onSetLead={selectedGroup ? (botId) => setGroupLead(selectedGroup, botId) : undefined}
            onRenameGroup={selectedGroup ? (name) => renameGroup(selectedGroup, name) : undefined}
            onOpenSettings={openSettings}
            onClose={toggleDetails}
          />
        ) : null}
      </div>

      {rowMenu && (menuBot || menuGroup) ? (
        <div
          ref={menuRef}
          className="hb-bots-menu-panel hb-bots-row-menu"
          role="menu"
          aria-label={`More for ${menuBot?.name || menuGroup?.name}`}
          style={{
            left: rowMenu.x,
            top: `clamp(.5rem, ${rowMenu.y}px, var(--hb-app-height, 100dvh) - ${menuBot ? '34rem' : '10rem'})`,
          }}
        >
          {menuBot ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  openBotProfile(menuBot.id)
                }}
              >
                Profile
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  openCustomize(menuBot)
                }}
              >
                Customize
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  void openMemory(menuBot)
                }}
              >
                Memory
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  openBotProfile(menuBot.id, 'routines')
                }}
              >
                Routines
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  openBotProfile(menuBot.id, 'workspace')
                }}
              >
                Files
              </button>
              <hr />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  void setPrimary(menuBot.id === primaryBotId ? null : menuBot.id)
                }}
              >
                {menuBot.id === primaryBotId ? 'Remove as primary' : 'Make primary'}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  void api
                    .botUpdate(menuBot.id, { pinned: !menuBot.pinned })
                    .then(refresh)
                    .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                }}
              >
                {menuBot.pinned ? 'Unpin' : 'Pin to top'}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  void api
                    .botUpdate(menuBot.id, { hidden: !menuBot.hidden })
                    .then(refresh)
                    .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                }}
              >
                {menuBot.hidden ? 'Show in roster' : 'Hide from roster'}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  void api
                    .botDuplicate(menuBot.id)
                    .then((r) => {
                      setNotice(duplicateNotice(r))
                      onProjectsMaybeChanged?.()
                      return refresh()
                    })
                    .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                }}
              >
                Duplicate
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  const next = prompt(
                    `New folder name for ${menuBot.name} (now "${menuBot.slug}"). Chats, memory and settings stay attached.`,
                    menuBot.slug,
                  )
                  if (next == null) return
                  const slug = normalizeSlugInput(next)
                  if (!slug || slug === menuBot.slug) return
                  void api
                    .botRename(menuBot.id, slug)
                    .then(() => {
                      onProjectsMaybeChanged?.()
                      return refresh()
                    })
                    .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                }}
              >
                Rename folder…
              </button>
              <hr />
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                onClick={() => {
                  setRowMenu(null)
                  removeBot(menuBot)
                }}
              >
                Delete bot
              </button>
            </>
          ) : menuGroup ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  applySelection({ kind: 'group', groupId: menuGroup.id }, menuGroup.projectId)
                  if (!detailsOpen) toggleDetails()
                }}
              >
                Room details
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setRowMenu(null)
                  const name = window.prompt('Room name', menuGroup.name)?.trim()
                  if (name && name !== menuGroup.name) renameGroup(menuGroup, name)
                }}
              >
                Rename room
              </button>
              <hr />
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                onClick={() => {
                  setRowMenu(null)
                  removeGroup(menuGroup)
                }}
              >
                Delete room
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {drawer !== 'none' ? (
        <div
          className="hb-bots-modal-backdrop"
          role="presentation"
          onClick={() => setDrawer('none')}
        >
          <div
            ref={modalRef}
            className={`hb-bots-modal${drawer === 'profile' ? ' hb-bots-modal--profile' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={drawerTitle}
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              // Let the embedded file editor handle its own Tab and Escape shortcuts.
              if (e.defaultPrevented || (e.target as HTMLElement).closest('.hb-bots-profile-workspace')) return
              if (e.key === 'Tab') trapTabKey(e.nativeEvent, e.currentTarget)
              if (e.key === 'Escape') {
                e.preventDefault()
                setDrawer('none')
              }
            }}
          >
            <div className="hb-bots-modal-head">
              {drawer === 'profile' && selectedBot ? (
                <div className="hb-bots-profile-hero">
                  <BotPresenceBlob
                    id={selectedBot.id}
                    color={selectedBot.color}
                    form={selectedBot.form}
                    size={48}
                  />
                  <div className="hb-bots-profile-hero-text">
                    <h2>{selectedBot.name}</h2>
                    {selectedBot.label ? <p className="hb-bots-row-label">{selectedBot.label}</p> : null}
                    <p className="hb-bots-profile-meta">
                      {resolveClientBotModel(selectedBot, botsDefaultModel)} ·{' '}
                      {normalizeBotChatMode(selectedBot.chatMode)}
                      {routines.length ? ` · ${routines.length} routines` : ''}
                    </p>
                  </div>
                </div>
              ) : (
                <h2>{drawerTitle}</h2>
              )}
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-btn-sm"
                onClick={() => setDrawer('none')}
              >
                <ConsoleIcon name="close" /> Close
              </button>
            </div>
            <div className="hb-bots-modal-body">
              {drawer === 'profile' && selectedBot ? (
                <div className="hb-bots-profile-shell">
                  <div className="hb-bots-profile-nav">
                    <label>
                      <span className="hb-label">Section</span>
                      <select
                        className="hb-select"
                        value={profileSection}
                        onChange={(e) => selectProfileSection(e.target.value as ProfileSection)}
                        aria-label="Profile section"
                        autoFocus
                      >
                        {PROFILE_SECTIONS.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="hb-btn hb-btn-sm hb-bots-profile-chat-btn"
                      onClick={() => {
                        setDrawer('none')
                        applySelection({ kind: 'bot', botId: selectedBot.id })
                      }}
                    >
                      <ConsoleIcon name="agent" /> Chat
                    </button>
                  </div>

                  <div
                    key={profileSection}
                    className="hb-bots-profile-pane"
                    data-section={profileSection}
                    role="region"
                    aria-label={PROFILE_SECTIONS.find((s) => s.id === profileSection)?.label}
                    tabIndex={0}
                  >
                    {profileSection === 'overview' ? (
                      <>
                        <h3 className="hb-label">Standing instructions</h3>
                        <p className="hb-bots-profile-bio">
                          {selectedBot.instructions.trim() || 'No standing instructions yet. Choose Customize to add them.'}
                        </p>
                      </>
                    ) : null}

                    {profileSection === 'customize' ? (
                      <>
                        <label className="hb-bots-field">
                          Name
                          <input value={editName} onChange={(e) => setEditName(e.target.value)} />
                        </label>
                        <label className="hb-bots-field">
                          Label
                          <input value={editLabel} onChange={(e) => setEditLabel(e.target.value)} />
                        </label>
                        <label className="hb-bots-field">
                          Color
                          <input
                            type="color"
                            value={editColor}
                            onChange={(e) => setEditColor(e.target.value)}
                          />
                        </label>
                        <label className="hb-bots-field">
                          Avatar initials
                          <input
                            value={editAvatar}
                            onChange={(e) => setEditAvatar(e.target.value.slice(0, 4))}
                            maxLength={4}
                          />
                        </label>
                        <label className="hb-bots-field hb-bots-field-wide">
                          Section
                          <select
                            value={editSectionId}
                            onChange={(e) => setEditSectionId(e.target.value)}
                          >
                            <option value="">Unsorted</option>
                            {sections.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="hb-bots-field hb-bots-field-wide">
                          Standing instructions
                          <textarea
                            value={editInstructions}
                            onChange={(e) => setEditInstructions(e.target.value)}
                            rows={8}
                          />
                        </label>
                        <label className="hb-bots-field">
                          Model
                          <select value={editModel} onChange={(e) => setEditModel(e.target.value)}>
                            {modelOptions.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label || m.id}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="hb-bots-field">
                          Chat mode
                          <select
                            value={editChatMode}
                            onChange={(e) => setEditChatMode(normalizeBotChatMode(e.target.value))}
                          >
                            {BOT_CHAT_MODES.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="hb-bots-field">
                          Character form
                          <select
                            value={editForm}
                            onChange={(e) =>
                              setEditForm((e.target.value as BotPresenceForm | '') || '')
                            }
                          >
                            <option value="">Auto</option>
                            {BOT_PRESENCE_FORMS.map((f) => (
                              <option key={f} value={f}>
                                {f}
                              </option>
                            ))}
                          </select>
                        </label>
                        <button
                          type="button"
                          className="hb-btn hb-btn-primary"
                          disabled={busy}
                          onClick={() => void saveCustomize()}
                        >
                          Save
                        </button>
                      </>
                    ) : null}

                    {profileSection === 'routines' ? (
                      <>
                        <p className="hb-bots-empty-hint">
                          Scheduler runs preflight (http/shell) without waking a model. Wake only when
                          the condition matches.
                        </p>
                        {routines.length ? (
                          <ul className="hb-bots-routine-list">
                            {routines.map((r) => (
                              <li key={r.id}>
                                <div>
                                  <strong>{r.name}</strong>
                                  <span className="hb-bots-row-label">
                                    {r.enabled ? 'on' : 'off'} · next{' '}
                                    {r.nextRunAt
                                      ? new Date(r.nextRunAt).toLocaleString()
                                      : '—'}
                                    {r.lastResult
                                      ? ` · last ${r.lastResult.woke ? 'woke' : 'skip'}`
                                      : ''}
                                  </span>
                                </div>
                                <div className="hb-bots-chat-head-actions">
                                  <button
                                    type="button"
                                    className="hb-btn hb-btn-ghost hb-btn-sm"
                                    disabled={busy}
                                    onClick={() => {
                                      void (async () => {
                                        setBusy(true)
                                        try {
                                          await api.botRoutineRun(r.id, false)
                                          await loadRoutines(selectedBot.id)
                                        } catch (e) {
                                          setError(e instanceof Error ? e.message : String(e))
                                        } finally {
                                          setBusy(false)
                                        }
                                      })()
                                    }}
                                  >
                                    Run
                                  </button>
                                  <button
                                    type="button"
                                    className="hb-btn hb-btn-ghost hb-btn-sm"
                                    disabled={busy}
                                    onClick={() => {
                                      void (async () => {
                                        setBusy(true)
                                        try {
                                          await api.botRoutineDelete(r.id)
                                          await loadRoutines(selectedBot.id)
                                        } catch (e) {
                                          setError(e instanceof Error ? e.message : String(e))
                                        } finally {
                                          setBusy(false)
                                        }
                                      })()
                                    }}
                                  >
                                    Delete
                                  </button>
                                </div>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="hb-bots-empty-hint">No routines yet.</p>
                        )}
                        <label className="hb-bots-field">
                          Name
                          <input
                            value={routineName}
                            onChange={(e) => setRoutineName(e.target.value)}
                          />
                        </label>
                        <label className="hb-bots-field">
                          Cron (m h dom mon dow)
                          <input
                            value={routineCron}
                            onChange={(e) => setRoutineCron(e.target.value)}
                          />
                        </label>
                        <label className="hb-bots-field">
                          Shell preflight
                          <input
                            value={routineShell}
                            onChange={(e) => setRoutineShell(e.target.value)}
                          />
                        </label>
                        <label className="hb-bots-field">
                          Wake when
                          <select
                            value={routineWake}
                            onChange={(e) => setRoutineWake(e.target.value)}
                          >
                            <option value="preflight_fail">preflight fails</option>
                            <option value="preflight_ok">preflight ok</option>
                            <option value="always">always</option>
                          </select>
                        </label>
                        <label className="hb-bots-field">
                          Wake prompt
                          <textarea
                            value={routinePrompt}
                            onChange={(e) => setRoutinePrompt(e.target.value)}
                            rows={3}
                          />
                        </label>
                        <button
                          type="button"
                          className="hb-btn hb-btn-primary"
                          disabled={busy || !routineName.trim() || !routinePrompt.trim()}
                          onClick={() => {
                            void (async () => {
                              setBusy(true)
                              try {
                                await api.botRoutineCreate({
                                  botId: selectedBot.id,
                                  name: routineName.trim(),
                                  schedule: { kind: 'cron', expr: routineCron.trim() },
                                  preflight: {
                                    type: 'shell',
                                    command: routineShell.trim() || 'true',
                                  },
                                  wakeWhen: { mode: routineWake },
                                  wakePrompt: routinePrompt.trim(),
                                })
                                await loadRoutines(selectedBot.id)
                              } catch (e) {
                                setError(e instanceof Error ? e.message : String(e))
                              } finally {
                                setBusy(false)
                              }
                            })()
                          }}
                        >
                          + Add routine
                        </button>
                      </>
                    ) : null}

                    {profileSection === 'memory' && memory ? (
                      <>
                        <p className="hb-bots-empty-hint">
                          Durable facts for {selectedBot.name}. Secrets stay out of memory.
                        </p>
                        <label className="hb-bots-field">
                          Memory
                          <textarea
                            value={memText}
                            onChange={(e) => setMemText(e.target.value)}
                            rows={3}
                            placeholder="Remember that…"
                          />
                        </label>
                        <label className="hb-bots-check">
                          <input
                            type="checkbox"
                            checked={memShared}
                            onChange={(e) => setMemShared(e.target.checked)}
                          />
                          Shared across all bots
                        </label>
                        <button
                          type="button"
                          className="hb-btn hb-btn-primary"
                          disabled={busy || !memText.trim()}
                          onClick={() => void addMemory()}
                        >
                          + Remember
                        </button>
                        <div className="hb-bots-mem-list">
                          <h3>Shared</h3>
                          {memory.shared.length ? (
                            memory.shared.map((m) => (
                              <div key={m.id} className="hb-bots-mem-item">
                                <span>
                                  <em>{m.kind}</em> {m.text}
                                </span>
                                <button type="button" onClick={() => void forgetMemory(m.id)}>
                                  Forget
                                </button>
                              </div>
                            ))
                          ) : (
                            <p className="hb-bots-empty-hint">None</p>
                          )}
                          <h3>This bot</h3>
                          {memory.bot.length ? (
                            memory.bot.map((m) => (
                              <div key={m.id} className="hb-bots-mem-item">
                                <span>
                                  <em>{m.kind}</em> {m.text}
                                </span>
                                <button type="button" onClick={() => void forgetMemory(m.id)}>
                                  Forget
                                </button>
                              </div>
                            ))
                          ) : (
                            <p className="hb-bots-empty-hint">None</p>
                          )}
                        </div>
                      </>
                    ) : null}
                    {profileSection === 'memory' && !memory ? (
                      <p className="hb-bots-empty-hint">Loading memory…</p>
                    ) : null}

                    {profileSection === 'workspace' ? (
                      <>
                        <div className="hb-bots-profile-workspace-path">
                          <code>{selectedBot.workspacePath}</code>
                          <button
                            type="button"
                            className="hb-btn hb-btn-ghost hb-btn-sm"
                            onClick={() => void copyWorkspacePath(selectedBot.workspacePath)}
                          >
                            {workspaceCopied ? 'Copied' : 'Copy path'}
                          </button>
                        </div>
                        <p className="hb-bots-empty-hint">
                          This bot&apos;s own folder under BOT_WORKSPACES — browse and edit files here.
                        </p>
                        {botWorkspaceProject ? (
                          <div className="hb-bots-profile-workspace">
                            <FilesTab
                              projects={[botWorkspaceProject]}
                              selectedId={botWorkspaceProject.id}
                              onSelect={() => {
                                /* profile embeds a single bot workspace */
                              }}
                              embedded
                            />
                          </div>
                        ) : null}
                      </>
                    ) : null}

                    {profileSection === 'connectors' && selectedBot ? (
                      <>
                        <BotConnectorsPanel botId={selectedBot.id} />
                        <BotTranscriptGrantsPanel
                          botId={selectedBot.id}
                          botName={selectedBot.name}
                          side={selectedBot.side}
                          others={bots
                            .filter((b) => b.id !== selectedBot.id)
                            .map((b) => ({ id: b.id, name: b.name, side: b.side }))}
                        />
                      </>
                    ) : null}

                    {profileSection === 'triggers' && selectedBot ? (
                      <BotTriggersPanel botId={selectedBot.id} />
                    ) : null}

                    {profileSection === 'workers' && selectedBot ? (
                      <>
                        <BotWorkersPanel
                          botId={selectedBot.id}
                          botNames={Object.fromEntries(bots.map((b) => [b.id, b.name]))}
                        />
                        <BotSpendPanel botId={selectedBot.id} />
                      </>
                    ) : null}

                    {profileSection === 'control' ? (
                      <>
                        <p className="hb-bots-empty-hint">
                          What this bot can drive. The shared browser is private to your bots and
                          separate from the browser on this computer; desktop control goes through
                          Vision and only while you have it armed.
                        </p>
                        <div className="hb-bots-profile-control-grid">
                          <div className="hb-bots-profile-control-card">
                            <strong>Desktop (Vision)</strong>
                            <p>
                              Arm desktop control in Vision, then this bot can drive the seat GUI
                              with vision tools.
                            </p>
                            <button
                              type="button"
                              className="hb-btn hb-btn-primary hb-btn-sm"
                              onClick={() => {
                                setDrawer('none')
                                onGoArea?.('vision')
                              }}
                            >
                              Open Vision
                            </button>
                          </div>
                          <div className="hb-bots-profile-control-card">
                            <strong>Shared browser</strong>
                            <p>
                              One private browser all your bots share, sign-ins included. They take
                              it in turns; you can watch live and take control for a step only a
                              human can do.
                            </p>
                            <div className="hb-bots-profile-control-actions">
                              <button
                                type="button"
                                className="hb-btn hb-btn-primary hb-btn-sm"
                                onClick={() => {
                                  setDrawer('none')
                                  applySelection({ kind: 'bot', botId: selectedBot.id })
                                  setBrowserOpen(true)
                                }}
                              >
                                {browser.status.running ? 'Watch browser' : 'Open browser'}
                              </button>
                            </div>
                          </div>
                        </div>
                        <fieldset className="hb-bots-field">
                          <legend>Skills for this bot</legend>
                          <label className="hb-bots-check">
                            <input
                              type="checkbox"
                              checked={!!selectedBot.skills?.vision}
                              disabled={busy}
                              onChange={(e) => {
                                void (async () => {
                                  setBusy(true)
                                  try {
                                    await api.botUpdate(selectedBot.id, {
                                      skills: {
                                        ...selectedBot.skills,
                                        vision: e.target.checked,
                                      },
                                    })
                                    await refresh()
                                  } catch (err) {
                                    setError(err instanceof Error ? err.message : String(err))
                                  } finally {
                                    setBusy(false)
                                  }
                                })()
                              }}
                            />
                            Vision / desktop
                          </label>
                          <label className="hb-bots-check">
                            <input
                              type="checkbox"
                              checked={!!selectedBot.skills?.browser}
                              disabled={busy}
                              onChange={(e) => {
                                void (async () => {
                                  setBusy(true)
                                  try {
                                    await api.botUpdate(selectedBot.id, {
                                      skills: {
                                        ...selectedBot.skills,
                                        browser: e.target.checked,
                                      },
                                    })
                                    await refresh()
                                  } catch (err) {
                                    setError(err instanceof Error ? err.message : String(err))
                                  } finally {
                                    setBusy(false)
                                  }
                                })()
                              }}
                            />
                            Shared browser
                          </label>
                          <label className="hb-bots-check">
                            <input
                              type="checkbox"
                              checked={selectedBot.browserProfile === 'own'}
                              disabled={busy || selectedBot.skills?.browser === false}
                              onChange={(e) => {
                                void (async () => {
                                  setBusy(true)
                                  try {
                                    await api.botUpdate(selectedBot.id, {
                                      browserProfile: e.target.checked ? 'own' : 'side',
                                    })
                                    await refresh()
                                  } catch (err) {
                                    setError(err instanceof Error ? err.message : String(err))
                                  } finally {
                                    setBusy(false)
                                  }
                                })()
                              }}
                            />
                            Own Chrome profile (instead of its side&apos;s)
                          </label>
                          <label className="hb-bots-check hb-bots-side">
                            Side
                            <select
                              value={selectedBot.side || 'unassigned'}
                              disabled={busy}
                              onChange={(e) => {
                                const side = e.target.value as 'devcon1' | 'personal' | 'unassigned'
                                void (async () => {
                                  setBusy(true)
                                  try {
                                    await api.botUpdate(selectedBot.id, { side })
                                    await refresh()
                                  } catch (err) {
                                    setError(err instanceof Error ? err.message : String(err))
                                  } finally {
                                    setBusy(false)
                                  }
                                })()
                              }}
                            >
                              <option value="devcon1">DevCon1</option>
                              <option value="personal">Personal</option>
                              <option value="unassigned">Unassigned (isolated browser)</option>
                            </select>
                          </label>
                        </fieldset>
                      </>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {drawer === 'create' ? (
                <>
                  <label className="hb-bots-field">
                    Name
                    <input value={newName} onChange={(e) => setNewName(e.target.value)} autoFocus />
                  </label>
                  <label className="hb-bots-field">
                    Label
                    <input
                      value={newLabel}
                      onChange={(e) => setNewLabel(e.target.value)}
                      placeholder="Role tag"
                    />
                  </label>
                  <label className="hb-bots-field">
                    Section
                    <select
                      value={newSectionId}
                      onChange={(e) => setNewSectionId(e.target.value)}
                    >
                      <option value="">Unsorted</option>
                      {sections.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="hb-bots-field">
                    Standing instructions
                    <textarea
                      value={newInstructions}
                      onChange={(e) => setNewInstructions(e.target.value)}
                      rows={6}
                      placeholder="The one job this bot owns, its sources, and where it must check with you…"
                    />
                  </label>
                  <label className="hb-bots-field">
                    Model
                    <select value={newModel} onChange={(e) => setNewModel(e.target.value)}>
                      {modelOptions.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label || m.id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="hb-bots-field">
                    Chat mode
                    <select
                      value={newChatMode}
                      onChange={(e) => setNewChatMode(normalizeBotChatMode(e.target.value))}
                    >
                      {BOT_CHAT_MODES.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="hb-bots-field">
                    Character form
                    <select
                      value={newForm}
                      onChange={(e) =>
                        setNewForm((e.target.value as BotPresenceForm | '') || '')
                      }
                    >
                      <option value="">Auto</option>
                      {BOT_PRESENCE_FORMS.map((f) => (
                        <option key={f} value={f}>
                          {f}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="hb-btn hb-btn-primary"
                    disabled={busy || !newName.trim()}
                    onClick={() => void createBot()}
                  >
                    + Create bot
                  </button>
                </>
              ) : null}

              {drawer === 'group' ? (
                <>
                  <label className="hb-bots-field">
                    Group name
                    <input value={groupName} onChange={(e) => setGroupName(e.target.value)} autoFocus />
                  </label>
                  <fieldset className="hb-bots-field">
                    <legend>Bots in this room (2–6)</legend>
                    {bots.map((b) => (
                      <label key={b.id} className="hb-bots-check">
                        <input
                          type="checkbox"
                          checked={groupBotIds.includes(b.id)}
                          onChange={(e) => {
                            setGroupBotIds((prev) =>
                              e.target.checked
                                ? [...prev, b.id].slice(0, 6)
                                : prev.filter((id) => id !== b.id),
                            )
                          }}
                        />
                        <BotPresenceBlob id={b.id} color={b.color} form={b.form} size={28} />
                        {b.name}
                      </label>
                    ))}
                  </fieldset>
                  <button
                    type="button"
                    className="hb-btn hb-btn-primary"
                    disabled={busy || groupBotIds.length < 2}
                    onClick={() => void createGroup()}
                  >
                    + Create group
                  </button>
                </>
              ) : null}

              {drawer === 'settings' ? <BotsSettingsPanel onSaved={setBotsSettings} /> : null}

              {drawer === 'section' ? (
                <>
                  <label className="hb-bots-field">
                    Section name
                    <input
                      value={sectionName}
                      onChange={(e) => setSectionName(e.target.value)}
                      autoFocus
                    />
                  </label>
                  <button
                    type="button"
                    className="hb-btn hb-btn-primary"
                    disabled={busy || !sectionName.trim()}
                    onClick={() => void createSection()}
                  >
                    + Create section
                  </button>
                  {sections.length ? (
                    <div className="hb-bots-mem-list">
                      <h3>Existing</h3>
                      {sections.map((s) => (
                        <div key={s.id} className="hb-bots-mem-item">
                          <span>{s.name}</span>
                          <button
                            type="button"
                            onClick={() =>
                              void api.botSectionDelete(s.id).then(refresh)
                            }
                          >
                            Remove
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
