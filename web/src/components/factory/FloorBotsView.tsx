'use client'

import dynamic from 'next/dynamic'
import { useEffect, useMemo, useState } from 'react'
import type { FactoryTeamBot } from '../../lib/factoryApi'
import { floorChatMode, floorChatModel, floorChatReady } from '../../lib/factoryChat'
import { roleLabel } from '../../lib/factoryView'
import { ConsoleIcon } from '../ConsoleIcon'
import { HomeIconButton } from '../HomeGlyph'
import { FloorBotFace } from './FloorBotFace'

const BotChatPanel = dynamic(() => import('../bots/BotChatPanel').then((m) => m.BotChatPanel), {
  ssr: false,
})

const NARROW_MQ = '(max-width: 900px)'

export function FloorBotsView({
  floorId,
  floorName,
  team,
  selectedBotId,
  paused,
  onHome,
  onBack,
  onSelectBot,
}: {
  floorId: string
  floorName: string
  team: FactoryTeamBot[]
  selectedBotId: string
  paused: boolean
  onHome?: () => void
  onBack: () => void
  onSelectBot: (botId: string) => void
}) {
  const [narrow, setNarrow] = useState(false)
  const selected = useMemo(
    () => team.find((bot) => bot.id === selectedBotId) || null,
    [team, selectedBotId],
  )

  useEffect(() => {
    const mq = window.matchMedia(NARROW_MQ)
    const apply = () => setNarrow(mq.matches)
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [])

  return (
    <div
      className={`hb-bots hb-floor-bots${narrow ? ' is-narrow' : ''}`}
      data-testid="floor-bots-view"
    >
      <header className="hb-bots-topbar">
        {onHome && <HomeIconButton onClick={onHome} />}
        <button type="button" className="hb-back-link" onClick={onBack}>
          <ConsoleIcon name="previous" /> Floor
        </button>
        <div className="hb-bots-topbar-title">
          <h1>Floor bots</h1>
          <span>{floorName}</span>
        </div>
      </header>
      {paused && (
        <p className="hb-floor-warning" role="status">
          This Floor is paused. You can still read chats. Messages wait until you resume.
        </p>
      )}
      {narrow && (
        <label className="hb-floor-bots-picker">
          Chat with
          <select
            className="hb-select"
            data-testid="floor-bots-dropdown"
            aria-label="Choose a Floor bot"
            value={selectedBotId}
            onChange={(e) => onSelectBot(e.target.value)}
          >
            <option value="">Choose a bot…</option>
            {team.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name} · {roleLabel(bot.role)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="hb-bots-body">
        {!narrow && (
          <aside className="hb-bots-sidebar" aria-label="Floor bots" data-testid="floor-bots-list">
            <div className="hb-bots-sidebar-scroll">
              {team.length === 0 ? (
                <div className="hb-bots-empty">
                  <h2>No bots yet</h2>
                  <p className="hb-bots-empty-hint">Bots show here once they join this Floor.</p>
                </div>
              ) : (
                team.map((bot) => {
                  const active = bot.id === selectedBotId
                  return (
                    <div key={bot.id} className={`hb-bots-row${active ? ' is-active' : ''}`}>
                      <button
                        type="button"
                        className="hb-bots-row-main"
                        data-testid={`floor-bots-row-${bot.id}`}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => onSelectBot(bot.id)}
                      >
                        <span className="hb-bots-row-avatar">
                          <FloorBotFace bot={bot} size={34} />
                        </span>
                        <span className="hb-bots-row-text">
                          <span className="hb-bots-row-name">
                            <span>{bot.name}</span>
                          </span>
                          <span className="hb-bots-row-label">{roleLabel(bot.role)}</span>
                        </span>
                      </button>
                    </div>
                  )
                })
              )}
            </div>
          </aside>
        )}
        <main className="hb-bots-main">
          {!selected ? (
            <div className="hb-bots-placeholder" data-testid="floor-bots-empty-chat">
              <h2>{team.length ? 'Pick a bot' : 'No Floor bots yet'}</h2>
              <p>
                {team.length
                  ? 'Choose a bot from the list to open its chat.'
                  : 'Add a bot on the Floor, then come back to chat.'}
              </p>
            </div>
          ) : !floorChatReady(selected) ? (
            <p className="hb-empty" data-testid="floor-bots-chat-missing">
              This bot&apos;s chat is not available.
            </p>
          ) : (
            <div className="hb-bots-chat-panel" data-testid="floor-bots-chat">
              <BotChatPanel
                key={`${selected.projectId}:${selected.primaryChatId}`}
                projectId={selected.projectId}
                chatId={selected.primaryChatId}
                factoryFloor={{ floorId, botId: selected.id }}
                participants={[
                  {
                    id: selected.id,
                    name: selected.name,
                    color: selected.color || '#64748b',
                    form: selected.form,
                    avatar: selected.avatar,
                  },
                ]}
                model={floorChatModel(selected)}
                chatMode={floorChatMode(selected)}
                presence={{
                  id: selected.id,
                  color: selected.color || '#64748b',
                  form: selected.form,
                }}
                title={selected.name}
                subtitle={roleLabel(selected.role)}
                onBack={narrow ? () => onSelectBot('') : undefined}
              />
            </div>
          )}
        </main>
      </div>
    </div>
  )
}
