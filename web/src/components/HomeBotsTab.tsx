'use client'

import dynamic from 'next/dynamic'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import {
  BOT_CHAT_MODES,
  BOT_PRESENCE_FORMS,
  normalizeBotChatMode,
  type BotChatMode,
  type BotPresenceForm,
} from '../lib/botChatTypes'
import { useNotify } from '../lib/NotifyContext'
import type {
  BotGroup,
  BotMemoryItem,
  BotProfile,
  BotRoutine,
  BotSection,
  Project,
} from '../lib/types'
import { HomeIconButton } from './HomeGlyph'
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
/** Match .hb-bots mobile breakpoint — roster OR full-screen chat (Grok-style). */
const BOTS_NARROW_MQ = '(max-width: 900px)'
const SIDEBAR_MIN = 180
const SIDEBAR_MAX = 480
const SIDEBAR_DEFAULT = 260

function readSidebarWidth(): number {
  if (typeof window === 'undefined') return SIDEBAR_DEFAULT
  const n = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY))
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

type Drawer = 'none' | 'create' | 'group' | 'section' | 'profile'
/** Grok-style profile panes — one stable sheet; switch via dropdown (not bottom buttons). */
type ProfileSection =
  | 'overview'
  | 'customize'
  | 'routines'
  | 'memory'
  | 'workspace'
  | 'control'

const PROFILE_SECTIONS: { id: ProfileSection; label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'customize', label: 'Customize' },
  { id: 'routines', label: 'Routines' },
  { id: 'memory', label: 'Memory' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'control', label: 'Computer use' },
]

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
  const { unlockAudio } = useNotify()
  const [sections, setSections] = useState<BotSection[]>([])
  const [bots, setBots] = useState<BotProfile[]>([])
  const [groups, setGroups] = useState<BotGroup[]>([])
  const [root, setRoot] = useState('')
  const [botsDefaultModel, setBotsDefaultModel] = useState('auto')
  const [showHidden, setShowHidden] = useState(false)
  const [selection, setSelection] = useState<Selection>(() => readStoredSelection())
  const [selectionReady, setSelectionReady] = useState(false)
  const [drawer, setDrawer] = useState<Drawer>('none')
  const [profileSection, setProfileSection] = useState<ProfileSection>('overview')
  const [workspaceCopied, setWorkspaceCopied] = useState(false)
  const [error, setError] = useState('')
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
  const [botMenuOpen, setBotMenuOpen] = useState(false)
  const [groupMenuOpen, setGroupMenuOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const resizingRef = useRef(false)

  useEffect(() => {
    setSidebarWidth(readSidebarWidth())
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
    if (!createMenuOpen && !botMenuOpen && !groupMenuOpen) return
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Element | null
      if (t?.closest?.('.hb-bots-menu')) return
      setCreateMenuOpen(false)
      setBotMenuOpen(false)
      setGroupMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setCreateMenuOpen(false)
        setBotMenuOpen(false)
        setGroupMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [createMenuOpen, botMenuOpen, groupMenuOpen])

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
    setBotMenuOpen(false)
    setGroupMenuOpen(false)
  }, [])

  useEffect(() => {
    if (!(narrow && mobileScene === 'chat')) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (drawer !== 'none' || createMenuOpen || botMenuOpen || groupMenuOpen) return
      e.preventDefault()
      backToRoster()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [
    narrow,
    mobileScene,
    drawer,
    createMenuOpen,
    botMenuOpen,
    groupMenuOpen,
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
      setError('')
      setSelectionReady(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [showHidden])

  useEffect(() => {
    void refresh()
  }, [refresh])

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

  const renderBotRow = (bot: BotProfile) => {
    const active = selection.kind === 'bot' && selection.botId === bot.id
    return (
      <div
        key={bot.id}
        className={`hb-bots-row hb-bots-row--split${active ? ' is-active' : ''}`}
      >
        <button
          type="button"
          className="hb-bots-row-avatar"
          title={`Profile · ${bot.name}`}
          aria-label={`Open profile for ${bot.name}`}
          onClick={() => {
            unlockAudio()
            openBotProfile(bot.id)
          }}
        >
          <BotPresenceBlob
            id={bot.id}
            color={bot.color}
            form={bot.form}
            size={32}
            streaming={false}
            phase="idle"
          />
        </button>
        <button
          type="button"
          className="hb-bots-row-main"
          onClick={() => {
            unlockAudio()
            applySelection({ kind: 'bot', botId: bot.id }, bot.projectId)
            setDrawer('none')
          }}
        >
          <span className="hb-bots-row-text">
            <span className="hb-bots-row-name">
              {bot.pinned ? '· ' : ''}
              {bot.name}
            </span>
            {bot.label ? <span className="hb-bots-row-label">{bot.label}</span> : null}
          </span>
        </button>
      </div>
    )
  }

  const renderGroupRow = (g: BotGroup) => {
    const active = selection.kind === 'group' && selection.groupId === g.id
    const names = g.botIds
      .map((id) => bots.find((b) => b.id === id)?.name || id.slice(0, 4))
      .join(', ')
    return (
      <button
        key={g.id}
        type="button"
        className={`hb-bots-row hb-bots-row--group${active ? ' is-active' : ''}`}
        onClick={() => {
          unlockAudio()
          applySelection({ kind: 'group', groupId: g.id }, g.projectId)
          setDrawer('none')
        }}
      >
        <span className="hb-bots-avatar hb-bots-avatar--group" aria-hidden>
          {g.botIds.length}
        </span>
        <span className="hb-bots-row-text">
          <span className="hb-bots-row-name">{g.name}</span>
          <span className="hb-bots-row-label">{names}</span>
        </span>
      </button>
    )
  }

  const renderSectionBlock = (sectionId: string | null, title: string) => {
    const sectionBots = botsBySection.get(sectionId) || []
    const sectionGroups = groupsBySection.get(sectionId) || []
    if (!sectionBots.length && !sectionGroups.length && sectionId !== null) {
      return (
        <div key={sectionId || 'none'} className="hb-bots-section">
          <div className="hb-bots-section-title">{title}</div>
          <p className="hb-bots-empty-hint">Empty section</p>
        </div>
      )
    }
    if (!sectionBots.length && !sectionGroups.length) return null
    return (
      <div key={sectionId || 'none'} className="hb-bots-section">
        <div className="hb-bots-section-title">{title}</div>
        {sectionBots.map(renderBotRow)}
        {sectionGroups.map(renderGroupRow)}
      </div>
    )
  }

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

  const selectedParticipants = useMemo(() => {
    if (selectedBot) {
      return [
        {
          id: selectedBot.id,
          name: selectedBot.name,
          color: selectedBot.color,
          form: selectedBot.form,
          avatar: selectedBot.avatar,
        },
      ]
    }
    if (selectedGroup) {
      return selectedGroup.botIds
        .map((id) => bots.find((b) => b.id === id))
        .filter(Boolean)
        .map((b) => ({
          id: b!.id,
          name: b!.name,
          color: b!.color,
          form: b!.form,
          avatar: b!.avatar,
        }))
    }
    return []
  }, [selectedBot, selectedGroup, bots])

  const drawerTitle =
    drawer === 'create'
      ? 'New bot'
      : drawer === 'profile'
        ? selectedBot?.name || 'Profile'
        : drawer === 'group'
          ? 'New group'
          : drawer === 'section'
            ? 'New section'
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
      <header className="hb-bots-topbar">
        <HomeIconButton onClick={onHome} />
        <div className="hb-bots-topbar-title">
          <h1>Bots</h1>
        </div>
        <div className="hb-bots-topbar-actions">
          <div className={`hb-bots-menu${createMenuOpen ? ' is-open' : ''}`}>
            <button
              type="button"
              className="hb-bots-icon-btn hb-bots-icon-btn--primary"
              title="Add"
              aria-label="Add"
              aria-expanded={createMenuOpen}
              aria-haspopup="menu"
              onClick={() => {
                setCreateMenuOpen((o) => !o)
                setBotMenuOpen(false)
                setGroupMenuOpen(false)
              }}
            >
              <span className="hb-bots-icon-btn-glyph" aria-hidden>
                +
              </span>
            </button>
            {createMenuOpen ? (
              <div className="hb-bots-menu-panel" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCreateMenuOpen(false)
                    openCreateBot()
                  }}
                >
                  New bot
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
                  New group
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
                  New section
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

      <div className="hb-bots-body" ref={bodyRef}>
        <aside className="hb-bots-sidebar" style={{ width: sidebarWidth }}>
          <div className="hb-bots-sidebar-scroll">
            {sections.map((s) => renderSectionBlock(s.id, s.name))}
            {renderSectionBlock(null, sections.length ? 'Unsorted' : 'Seatmates')}
            {!bots.length && !groups.length ? (
              <div className="hb-bots-empty">
                <p>No bots yet</p>
                <p className="hb-bots-empty-hint">
                  Each seatmate gets a folder under {root || '~/BOT_WORKSPACES'}.
                </p>
                <button
                  type="button"
                  className="hb-bots-empty-cta"
                  onClick={openCreateBot}
                  title="New bot"
                >
                  <span aria-hidden>+</span> New bot
                </button>
              </div>
            ) : null}
          </div>
          <div className="hb-bots-sidebar-foot">
            <label className="hb-bots-check">
              <input
                type="checkbox"
                checked={showHidden}
                onChange={(e) => setShowHidden(e.target.checked)}
              />
              Show hidden
            </label>
            <button
              type="button"
              className="hb-bots-icon-btn hb-bots-icon-btn--sm"
              title="Refresh"
              aria-label="Refresh roster"
              onClick={() => void refresh()}
            >
              <span className="hb-bots-icon-btn-glyph" aria-hidden>
                ↻
              </span>
            </button>
          </div>
        </aside>

        <div
          className="hb-bots-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize roster"
          aria-valuemin={SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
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
          {selectedBot ? (
            <div className="hb-bots-chat-panel">
              <BotChatPanel
                key={`${selectedBot.projectId}:${selectedBot.primaryChatId}`}
                projectId={selectedBot.projectId}
                chatId={selectedBot.primaryChatId}
                cwd={selectedBot.workspacePath}
                participants={selectedParticipants}
                model={sessionModel}
                chatMode={sessionMode}
                presence={{
                  id: selectedBot.id,
                  color: selectedBot.color,
                  form: selectedBot.form,
                }}
                title={selectedBot.name}
                subtitle={selectedBot.label || undefined}
                onBack={narrow ? backToRoster : undefined}
                onOpenBotProfile={openBotProfile}
                headActions={
                  <div className={`hb-bots-menu hb-bots-menu--end${botMenuOpen ? ' is-open' : ''}`}>
                    <button
                      type="button"
                      className="hb-bots-icon-btn hb-bots-icon-btn--sm"
                      title="Bot menu"
                      aria-label="Bot menu"
                      aria-expanded={botMenuOpen}
                      aria-haspopup="menu"
                      onClick={() => {
                        setBotMenuOpen((o) => !o)
                        setCreateMenuOpen(false)
                        setGroupMenuOpen(false)
                      }}
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ⋯
                      </span>
                    </button>
                    {botMenuOpen ? (
                      <div className="hb-bots-menu-panel" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            openBotProfile(selectedBot.id)
                          }}
                        >
                          Profile
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            openCustomize(selectedBot)
                          }}
                        >
                          Customize
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            openBotProfile(selectedBot.id, 'routines')
                          }}
                        >
                          Routines
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            void openMemory(selectedBot)
                          }}
                        >
                          Memory
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            openBotProfile(selectedBot.id, 'workspace')
                          }}
                        >
                          Workspace
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            openBotProfile(selectedBot.id, 'control')
                          }}
                        >
                          Computer use
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            void api
                              .botUpdate(selectedBot.id, { pinned: !selectedBot.pinned })
                              .then(refresh)
                          }}
                        >
                          {selectedBot.pinned ? 'Unpin' : 'Pin'}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setBotMenuOpen(false)
                            void api
                              .botUpdate(selectedBot.id, { hidden: !selectedBot.hidden })
                              .then(refresh)
                          }}
                        >
                          {selectedBot.hidden ? 'Unhide' : 'Hide'}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          onClick={() => {
                            setBotMenuOpen(false)
                            if (!confirm(`Delete bot “${selectedBot.name}”? Memory is removed.`))
                              return
                            void api.botDelete(selectedBot.id).then(() => {
                              applySelection({ kind: 'none' })
                              onProjectsMaybeChanged?.()
                              return refresh()
                            })
                          }}
                        >
                          Delete bot
                        </button>
                      </div>
                    ) : null}
                  </div>
                }
              />
            </div>
          ) : selectedGroup ? (
            <div className="hb-bots-chat-panel">
              <BotChatPanel
                key={`${selectedGroup.projectId}:${selectedGroup.chatId}`}
                projectId={selectedGroup.projectId}
                chatId={selectedGroup.chatId}
                participants={selectedParticipants}
                group
                model={sessionModel}
                chatMode={sessionMode}
                title={selectedGroup.name}
                subtitle={selectedGroup.botIds
                  .map((id) => bots.find((b) => b.id === id)?.name || id.slice(0, 6))
                  .join(' · ')}
                onBack={narrow ? backToRoster : undefined}
                onOpenBotProfile={openBotProfile}
                headActions={
                  <div
                    className={`hb-bots-menu hb-bots-menu--end${groupMenuOpen ? ' is-open' : ''}`}
                  >
                    <button
                      type="button"
                      className="hb-bots-icon-btn hb-bots-icon-btn--sm"
                      title="Group menu"
                      aria-label="Group menu"
                      aria-expanded={groupMenuOpen}
                      aria-haspopup="menu"
                      onClick={() => {
                        setGroupMenuOpen((o) => !o)
                        setCreateMenuOpen(false)
                        setBotMenuOpen(false)
                      }}
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ⋯
                      </span>
                    </button>
                    {groupMenuOpen ? (
                      <div className="hb-bots-menu-panel" role="menu">
                        <button
                          type="button"
                          role="menuitem"
                          className="is-danger"
                          onClick={() => {
                            setGroupMenuOpen(false)
                            if (!confirm(`Delete group “${selectedGroup.name}”?`)) return
                            void api.botGroupDelete(selectedGroup.id).then(() => {
                              applySelection({ kind: 'none' })
                              return refresh()
                            })
                          }}
                        >
                          Delete group
                        </button>
                      </div>
                    ) : null}
                  </div>
                }
              />
            </div>
          ) : (
            <div className="hb-bots-placeholder">
              <h2>Pick a seatmate</h2>
              <p>Chat with a bot or group from the roster.</p>
              <button
                type="button"
                className="hb-bots-empty-cta"
                onClick={openCreateBot}
                title="New bot"
              >
                <span aria-hidden>+</span> New bot
              </button>
            </div>
          )}
        </main>
      </div>

      {drawer !== 'none' ? (
        <div
          className="hb-bots-modal-backdrop"
          role="presentation"
          onClick={() => setDrawer('none')}
        >
          <div
            className={`hb-bots-modal${drawer === 'profile' ? ' hb-bots-modal--profile' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={drawerTitle}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="hb-bots-modal-head">
              <strong>{drawerTitle}</strong>
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-btn-sm"
                onClick={() => setDrawer('none')}
              >
                Close
              </button>
            </div>
            <div className="hb-bots-modal-body">
              {drawer === 'profile' && selectedBot ? (
                <div className="hb-bots-profile-shell">
                  <div className="hb-bots-profile-hero">
                    <BotPresenceBlob
                      id={selectedBot.id}
                      color={selectedBot.color}
                      form={selectedBot.form}
                      size={80}
                    />
                    <div className="hb-bots-profile-hero-text">
                      <strong>{selectedBot.name}</strong>
                      {selectedBot.label ? (
                        <p className="hb-bots-row-label">{selectedBot.label}</p>
                      ) : null}
                      <p className="hb-bots-profile-meta">
                        {resolveClientBotModel(selectedBot, botsDefaultModel)} ·{' '}
                        {normalizeBotChatMode(selectedBot.chatMode)}
                        {routines.length ? ` · ${routines.length} routines` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="hb-btn hb-btn-primary hb-btn-sm hb-bots-profile-chat-btn"
                      onClick={() => {
                        setDrawer('none')
                        applySelection({ kind: 'bot', botId: selectedBot.id })
                      }}
                    >
                      Chat
                    </button>
                  </div>

                  <label className="hb-bots-field hb-bots-profile-nav">
                    Section
                    <select
                      value={profileSection}
                      onChange={(e) => selectProfileSection(e.target.value as ProfileSection)}
                      aria-label="Profile section"
                    >
                      {PROFILE_SECTIONS.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </label>

                  <div className="hb-bots-profile-pane" data-section={profileSection}>
                    {profileSection === 'overview' ? (
                      <>
                        <p className="hb-bots-profile-bio">
                          {selectedBot.instructions.trim() || 'No standing instructions yet.'}
                        </p>
                        <p className="hb-bots-empty-hint">
                          Use the section menu for Customize, Routines, Memory, Workspace files, or
                          Computer use (Vision / Isolated Chrome).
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
                        <label className="hb-bots-field">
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
                        <label className="hb-bots-field">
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
                          Seatmate folder under BOT_WORKSPACES — browse and edit files here.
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

                    {profileSection === 'control' ? (
                      <>
                        <p className="hb-bots-empty-hint">
                          Computer use for this seatmate. Desktop control is Vision; browser takeover
                          is Isolated Chrome (Browser dock → Take control).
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
                            <strong>Isolated Chrome</strong>
                            <p>
                              Shared Home Base browser. Enable in Settings → MCP, then Take control
                              from the Browser dock on Agent chats.
                            </p>
                            <div className="hb-bots-profile-control-actions">
                              <button
                                type="button"
                                className="hb-btn hb-btn-ghost hb-btn-sm"
                                onClick={() => {
                                  setDrawer('none')
                                  onGoArea?.('settings')
                                }}
                              >
                                Open Settings
                              </button>
                              <button
                                type="button"
                                className="hb-btn hb-btn-ghost hb-btn-sm"
                                onClick={() => {
                                  setDrawer('none')
                                  onGoArea?.('agent')
                                }}
                              >
                                Open Agent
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
                            Isolated Chrome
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
                      placeholder="Who this seatmate is and how they work…"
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
                    <input value={groupName} onChange={(e) => setGroupName(e.target.value)} />
                  </label>
                  <fieldset className="hb-bots-field">
                    <legend>Seatmates (2–6)</legend>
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
