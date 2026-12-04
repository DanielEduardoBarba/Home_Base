'use client'

import dynamic from 'next/dynamic'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api'
import {
  BOT_CHAT_MODES,
  BOT_PRESENCE_FORMS,
  normalizeBotChatMode,
  type BotChatMode,
  type BotPresenceForm,
} from '../lib/botChatTypes'
import { useNotify } from '../lib/NotifyContext'
import type { BotGroup, BotMemoryItem, BotProfile, BotSection, Project } from '../lib/types'
import { HomeIconButton } from './HomeGlyph'

const BotChatPanel = dynamic(
  () => import('./bots/BotChatPanel').then((m) => m.BotChatPanel),
  { ssr: false },
)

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

type Drawer = 'none' | 'create' | 'customize' | 'memory' | 'group' | 'section'

/**
 * Home Base Bots — roster sidebar (sections + seatmates + groups) and
 * dedicated Cursor chat per bot/group. Unique HB product surface.
 */
export function HomeBotsTab({
  projects: _projects,
  onSelect,
  onHome,
  onProjectsMaybeChanged,
}: {
  projects: Project[]
  onSelect: (id: string) => void
  onHome: () => void
  /** Called after create/delete so the parent can reload projects.json. */
  onProjectsMaybeChanged?: () => void
}) {
  void _projects
  const { unlockAudio } = useNotify()
  const [sections, setSections] = useState<BotSection[]>([])
  const [bots, setBots] = useState<BotProfile[]>([])
  const [groups, setGroups] = useState<BotGroup[]>([])
  const [root, setRoot] = useState('')
  const [botsDefaultModel, setBotsDefaultModel] = useState('auto')
  const [showHidden, setShowHidden] = useState(false)
  const [selection, setSelection] = useState<Selection>({ kind: 'none' })
  const [drawer, setDrawer] = useState<Drawer>('none')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [memory, setMemory] = useState<{ bot: BotMemoryItem[]; shared: BotMemoryItem[] } | null>(
    null,
  )
  const [modelOptions, setModelOptions] = useState<{ id: string; label?: string }[]>([
    { id: 'auto', label: 'auto' },
  ])
  const [sessionModel, setSessionModel] = useState('auto')
  const [sessionMode, setSessionMode] = useState<BotChatMode>('agent')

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

  const refresh = useCallback(async () => {
    try {
      const r = await api.botsRoster(showHidden)
      setSections(r.sections)
      setBots(r.bots)
      setGroups(r.groups)
      setRoot(r.root)
      setBotsDefaultModel(r.defaultModel || 'auto')
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [showHidden])

  useEffect(() => {
    void refresh()
  }, [refresh])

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

  const openCustomize = (bot: BotProfile) => {
    setEditName(bot.name)
    setEditLabel(bot.label || '')
    setEditColor(bot.color)
    setEditAvatar(bot.avatar)
    setEditInstructions(bot.instructions || '')
    setEditSectionId(bot.sectionId || '')
    setEditModel(bot.model || 'auto')
    setEditChatMode(normalizeBotChatMode(bot.chatMode))
    setEditForm(bot.form || '')
    setDrawer('customize')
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

  const openMemory = async (bot: BotProfile) => {
    try {
      const m = await api.botMemoryList(bot.id)
      setMemory(m)
      setMemText('')
      setMemShared(false)
      setDrawer('memory')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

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
      onSelect(bot.projectId)
      setSelection({ kind: 'bot', botId: bot.id })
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
      setDrawer('none')
      await refresh()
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
      setSelection({ kind: 'group', groupId: group.id })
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
      <button
        key={bot.id}
        type="button"
        className={`hb-bots-row${active ? ' is-active' : ''}`}
        onClick={() => {
          unlockAudio()
          onSelect(bot.projectId)
          setSelection({ kind: 'bot', botId: bot.id })
          setDrawer('none')
        }}
      >
        <span className="hb-bots-avatar" style={{ background: bot.color }} aria-hidden>
          {bot.avatar || bot.name.slice(0, 1)}
        </span>
        <span className="hb-bots-row-text">
          <span className="hb-bots-row-name">
            {bot.pinned ? '· ' : ''}
            {bot.name}
          </span>
          {bot.label ? <span className="hb-bots-row-label">{bot.label}</span> : null}
        </span>
      </button>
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
          onSelect(g.projectId)
          setSelection({ kind: 'group', groupId: g.id })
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

  const persistSessionModel = async (next: string) => {
    setSessionModel(next)
    if (selection.kind !== 'bot' || !selectedBot) return
    try {
      await api.botUpdate(selectedBot.id, { model: next || 'auto' })
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const persistSessionMode = async (next: BotChatMode) => {
    setSessionMode(next)
    if (selection.kind !== 'bot' || !selectedBot) return
    try {
      await api.botUpdate(selectedBot.id, { chatMode: next })
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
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

  return (
    <div className="hb-bots h-full flex flex-col min-h-0">
      <header className="hb-bots-topbar">
        <HomeIconButton onClick={onHome} />
        <div className="hb-bots-topbar-title">
          <h1>Bots</h1>
          <p>Persistent seatmates with memory and a dedicated workspace.</p>
        </div>
        <div className="hb-bots-topbar-actions" role="toolbar" aria-label="Create">
          <button
            type="button"
            className="hb-bots-icon-btn"
            title="New section"
            aria-label="New section"
            onClick={() => {
              setSectionName('')
              setDrawer('section')
            }}
          >
            <span className="hb-bots-icon-btn-glyph" aria-hidden>
              #
            </span>
          </button>
          <button
            type="button"
            className="hb-bots-icon-btn"
            title="New group"
            aria-label="New group"
            disabled={bots.length < 2}
            onClick={() => {
              setGroupName('')
              setGroupBotIds([])
              setDrawer('group')
            }}
          >
            <span className="hb-bots-icon-btn-glyph" aria-hidden>
              ⧉
            </span>
          </button>
          <button
            type="button"
            className="hb-bots-icon-btn hb-bots-icon-btn--primary"
            title="New bot"
            aria-label="New bot"
            onClick={openCreateBot}
          >
            <span className="hb-bots-icon-btn-glyph" aria-hidden>
              +
            </span>
          </button>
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

      <div className="hb-bots-body">
        <aside className="hb-bots-sidebar">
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
            <button
              type="button"
              className="hb-bots-icon-btn hb-bots-icon-btn--primary hb-bots-icon-btn--sm"
              title="New bot"
              aria-label="New bot"
              onClick={openCreateBot}
            >
              <span className="hb-bots-icon-btn-glyph" aria-hidden>
                +
              </span>
            </button>
            <label className="hb-bots-check">
              <input
                type="checkbox"
                checked={showHidden}
                onChange={(e) => setShowHidden(e.target.checked)}
              />
              Hidden
            </label>
            <button
              type="button"
              className="hb-bots-icon-btn hb-bots-icon-btn--sm"
              title="Refresh roster"
              aria-label="Refresh roster"
              onClick={() => void refresh()}
            >
              <span className="hb-bots-icon-btn-glyph" aria-hidden>
                ↻
              </span>
            </button>
          </div>
        </aside>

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
                onModelChange={(m) => void persistSessionModel(m)}
                onChatModeChange={(m) => void persistSessionMode(m)}
                modelOptions={modelOptions}
                presence={{
                  id: selectedBot.id,
                  color: selectedBot.color,
                  form: selectedBot.form,
                }}
                title={selectedBot.name}
                subtitle={`${selectedBot.label ? `${selectedBot.label} · ` : ''}${selectedBot.workspacePath}`}
                headActions={
                  <>
                    <button
                      type="button"
                      className="hb-bots-icon-btn hb-bots-icon-btn--sm"
                      title="Customize"
                      aria-label="Customize"
                      onClick={() => openCustomize(selectedBot)}
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ✎
                      </span>
                    </button>
                    <button
                      type="button"
                      className="hb-bots-icon-btn hb-bots-icon-btn--sm"
                      title="Memory"
                      aria-label="Memory"
                      onClick={() => void openMemory(selectedBot)}
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ≡
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`hb-bots-icon-btn hb-bots-icon-btn--sm${selectedBot.pinned ? ' is-on' : ''}`}
                      title={selectedBot.pinned ? 'Unpin' : 'Pin'}
                      aria-label={selectedBot.pinned ? 'Unpin' : 'Pin'}
                      aria-pressed={selectedBot.pinned}
                      onClick={() =>
                        void api
                          .botUpdate(selectedBot.id, { pinned: !selectedBot.pinned })
                          .then(refresh)
                      }
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ★
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`hb-bots-icon-btn hb-bots-icon-btn--sm${selectedBot.hidden ? ' is-on' : ''}`}
                      title={selectedBot.hidden ? 'Unhide' : 'Hide'}
                      aria-label={selectedBot.hidden ? 'Unhide' : 'Hide'}
                      aria-pressed={selectedBot.hidden}
                      onClick={() =>
                        void api
                          .botUpdate(selectedBot.id, { hidden: !selectedBot.hidden })
                          .then(refresh)
                      }
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ◐
                      </span>
                    </button>
                    <button
                      type="button"
                      className="hb-bots-icon-btn hb-bots-icon-btn--sm hb-bots-icon-btn--danger"
                      title="Delete bot"
                      aria-label="Delete bot"
                      onClick={() => {
                        if (!confirm(`Delete bot “${selectedBot.name}”? Memory is removed.`)) return
                        void api.botDelete(selectedBot.id).then(() => {
                          setSelection({ kind: 'none' })
                          onProjectsMaybeChanged?.()
                          return refresh()
                        })
                      }}
                    >
                      <span className="hb-bots-icon-btn-glyph" aria-hidden>
                        ×
                      </span>
                    </button>
                  </>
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
                onModelChange={setSessionModel}
                onChatModeChange={setSessionMode}
                modelOptions={modelOptions}
                title={selectedGroup.name}
                subtitle={selectedGroup.botIds
                  .map((id) => bots.find((b) => b.id === id)?.name || id.slice(0, 6))
                  .join(' · ')}
                headActions={
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost hb-btn-sm hb-btn-danger"
                    onClick={() => {
                      if (!confirm(`Delete group “${selectedGroup.name}”?`)) return
                      void api.botGroupDelete(selectedGroup.id).then(() => {
                        setSelection({ kind: 'none' })
                        return refresh()
                      })
                    }}
                  >
                    Delete group
                  </button>
                }
              />
            </div>
          ) : (
            <div className="hb-bots-placeholder">
              <h2>Pick a seatmate</h2>
              <p>
                Each bot keeps its own memory, instructions, and a private folder under{' '}
                <code>{root || '~/BOT_WORKSPACES'}</code>. Remote agents drive them with{' '}
                <code>homebase_bot_*</code> MCP tools.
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
          )}
        </main>

        {drawer !== 'none' ? (
          <aside className="hb-bots-drawer" aria-label="Bot editor">
            <div className="hb-bots-drawer-head">
              <strong>
                {drawer === 'create'
                  ? 'New bot'
                  : drawer === 'customize'
                    ? 'Customize'
                    : drawer === 'memory'
                      ? 'Memory'
                      : drawer === 'group'
                        ? 'New group'
                        : 'New section'}
              </strong>
              <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={() => setDrawer('none')}>
                Close
              </button>
            </div>
            <div className="hb-bots-drawer-body">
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

              {drawer === 'customize' && selectedBot ? (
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

              {drawer === 'memory' && selectedBot && memory ? (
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
          </aside>
        ) : null}
      </div>
    </div>
  )
}
