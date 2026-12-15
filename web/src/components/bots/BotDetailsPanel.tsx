'use client'

import { useCallback, useEffect, useState } from 'react'
import type { SharedBrowser } from '../../hooks/useSharedBrowser'
import { api } from '../../lib/api'
import type { BotGroup, BotProfile, BotsActivity, BotsSettings } from '../../lib/types'
import { ConsoleIcon } from '../ConsoleIcon'
import { BotBrowserTile } from './BotBrowserPanel'
import { BotPresenceBlob } from './BotPresenceBlob'

type FollowUp = { id: string; botId: string; groupId?: string; note: string; dueAt: number }

function dueLabel(at: number): string {
  const mins = Math.round((at - Date.now()) / 60_000)
  if (mins <= 0) return 'due now'
  if (mins < 60) return `in ${mins} min`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `in ${hours} h`
  return `in ${Math.round(hours / 24)} days`
}

function levelName(
  settings: BotsSettings | null,
  which: 'collab' | 'depth',
): { name: string; level: number; max: number } | null {
  if (!settings) return null
  const level = which === 'collab' ? settings.collabLevel : settings.reasoningDepth
  const meta = settings.levels?.[which]?.find((m) => m.level === level)
  return { name: meta?.name || `Level ${level}`, level, max: settings.levels?.max || 5 }
}

/**
 * Side panel next to a Bots chat: who is here and what they are doing, the
 * shared browser, and what the bots have lined up for later.
 */
export function BotDetailsPanel({
  bot,
  group,
  bots,
  activity,
  primaryBotId,
  settings,
  browser,
  onWatchBrowser,
  onOpenProfile,
  onSetLead,
  onRenameGroup,
  onGoSettings,
  onClose,
}: {
  bot?: BotProfile | null
  group?: BotGroup | null
  bots: BotProfile[]
  activity: BotsActivity
  primaryBotId: string | null
  settings: BotsSettings | null
  browser: SharedBrowser
  onWatchBrowser: () => void
  onOpenProfile: (
    botId: string,
    section?: 'overview' | 'memory' | 'routines' | 'workspace' | 'connectors',
  ) => void
  onSetLead?: (botId: string | null) => void
  onRenameGroup?: (name: string) => void
  onGoSettings?: () => void
  onClose: () => void
}) {
  const [followUps, setFollowUps] = useState<FollowUp[]>([])
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState('')

  const members = group
    ? (group.botIds.map((id) => bots.find((b) => b.id === id)).filter(Boolean) as BotProfile[])
    : []
  const leadId = group ? group.leadBotId || (primaryBotId && group.botIds.includes(primaryBotId) ? primaryBotId : group.botIds[0]) : null
  const scopeIds = bot ? [bot.id] : members.map((m) => m.id)
  const scopeKey = scopeIds.join(',')

  const loadFollowUps = useCallback(async () => {
    if (!scopeKey) {
      setFollowUps([])
      return
    }
    try {
      const r = await api.botFollowUps(bot?.id)
      const ids = new Set(scopeKey.split(','))
      setFollowUps(
        r.followUps.filter(
          (f) => ids.has(f.botId) && (group ? f.groupId === group.id : !f.groupId),
        ),
      )
    } catch {
      /* the panel stays usable without the list */
    }
  }, [scopeKey, bot?.id, group])

  useEffect(() => {
    void loadFollowUps()
    const t = window.setInterval(() => void loadFollowUps(), 20_000)
    return () => window.clearInterval(t)
  }, [loadFollowUps])

  const collab = levelName(settings, 'collab')
  const depth = levelName(settings, 'depth')

  return (
    <aside className="hb-bots-details" aria-label="Details">
      <div className="hb-bots-details-head">
        <h2>{group ? 'Room details' : 'Bot details'}</h2>
        <button
          type="button"
          className="hb-bots-icon-btn hb-bots-icon-btn--sm"
          aria-label="Close details"
          title="Close"
          onClick={onClose}
        >
          <ConsoleIcon name="close" />
        </button>
      </div>

      <div className="hb-bots-details-scroll">
        {bot ? (
          <section className="hb-bots-details-card hb-bots-details-id">
            <BotPresenceBlob
              id={bot.id}
              color={bot.color}
              form={bot.form}
              size={56}
              streaming={!!activity.bots[bot.id]?.working}
              phase={activity.bots[bot.id]?.working ? 'thinking' : 'idle'}
            />
            <div>
              <strong>{bot.name}</strong>
              {bot.label ? <span>{bot.label}</span> : null}
              <span className="hb-bots-details-state">
                {activity.bots[bot.id]?.working
                  ? activity.bots[bot.id]?.where && activity.bots[bot.id]?.where !== 'chat'
                    ? `Working in ${activity.bots[bot.id]?.where}`
                    : 'Working'
                  : 'Available'}
                {bot.id === primaryBotId ? ' · primary bot' : ''}
              </span>
            </div>
            <div className="hb-bots-details-links" role="group" aria-label="Open a profile section">
              <button type="button" onClick={() => onOpenProfile(bot.id, 'overview')}>
                <ConsoleIcon name="bots" /> Profile
              </button>
              <button type="button" onClick={() => onOpenProfile(bot.id, 'memory')}>
                <ConsoleIcon name="ledger" /> Memory
              </button>
              <button type="button" onClick={() => onOpenProfile(bot.id, 'routines')}>
                <ConsoleIcon name="progress" /> Routines
              </button>
              <button type="button" onClick={() => onOpenProfile(bot.id, 'workspace')}>
                <ConsoleIcon name="spec" /> Files
              </button>
            </div>
          </section>
        ) : null}

        {group ? (
          <section className="hb-bots-details-card">
            {renaming ? (
              <form
                className="hb-bots-details-rename"
                onSubmit={(e) => {
                  e.preventDefault()
                  const name = nameDraft.trim()
                  if (name && name !== group.name) onRenameGroup?.(name)
                  setRenaming(false)
                }}
              >
                <input
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  maxLength={64}
                  aria-label="Room name"
                  autoFocus
                  onBlur={() => setRenaming(false)}
                />
              </form>
            ) : (
              <button
                type="button"
                className="hb-bots-details-title"
                title="Rename room"
                onClick={() => {
                  setNameDraft(group.name)
                  setRenaming(true)
                }}
              >
                <span>{group.name}</span>
                <ConsoleIcon name="sign" />
              </button>
            )}
            <ul className="hb-bots-details-members">
              {members.map((m) => {
                const working = !!activity.groups[group.id]?.working.includes(m.id)
                return (
                  <li key={m.id}>
                    <button
                      type="button"
                      className="hb-bots-details-member"
                      onClick={() => onOpenProfile(m.id, 'overview')}
                      title={`Open ${m.name}`}
                    >
                      <BotPresenceBlob
                        id={m.id}
                        color={m.color}
                        form={m.form}
                        size={30}
                        streaming={working}
                        phase={working ? 'thinking' : 'idle'}
                      />
                      <span>
                        <strong>{m.name}</strong>
                        <em>{working ? 'working…' : m.label || 'bot'}</em>
                      </span>
                    </button>
                    {m.id === leadId ? (
                      <span className="hb-bots-badge" title="Triages messages nobody is named in, and wraps up">
                        lead
                      </span>
                    ) : onSetLead ? (
                      <button
                        type="button"
                        className="hb-bots-details-lead"
                        onClick={() => onSetLead(m.id)}
                        aria-label={`Make ${m.name} the room lead`}
                        title={`Make ${m.name} the lead of this room`}
                      >
                        Make lead
                      </button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
            <p className="hb-bots-details-note">
              Write normally and the lead decides who picks it up. Use <kbd>@Name</kbd> to hand it to
              one bot, <kbd>@everyone</kbd> for the whole room, or Reply to answer one bot.
            </p>
          </section>
        ) : null}

        <BotBrowserTile browser={browser} onWatch={onWatchBrowser} />

        <section className="hb-bots-details-card">
          <h3 className="hb-label hb-bots-details-subhead">Follow-ups</h3>
          {followUps.length ? (
            <ul className="hb-bots-details-followups">
              {followUps.map((f) => (
                <li key={f.id}>
                  <span>
                    {group ? (
                      <strong>{bots.find((b) => b.id === f.botId)?.name || 'Bot'} · </strong>
                    ) : null}
                    {f.note}
                    <em>{dueLabel(f.dueAt)}</em>
                  </span>
                  <button
                    type="button"
                    aria-label="Cancel follow-up"
                    title="Cancel"
                    onClick={() => {
                      void api
                        .botFollowUpCancel(f.id)
                        .then(loadFollowUps)
                        .catch(() => undefined)
                    }}
                  >
                    <ConsoleIcon name="close" />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="hb-bots-details-note">
              Nothing scheduled. When a bot promises to check back later, it shows up here.
            </p>
          )}
        </section>

        {collab && depth ? (
          <section className="hb-bots-details-card">
            <h3 className="hb-label hb-bots-details-subhead">How the bots work</h3>
            <dl className="hb-bots-details-levels">
              <div>
                <dt>Collaboration</dt>
                <dd>
                  {collab.name} <em>{collab.level}/{collab.max}</em>
                </dd>
              </div>
              <div>
                <dt>Reasoning depth</dt>
                <dd>
                  {depth.name} <em>{depth.level}/{depth.max}</em>
                </dd>
              </div>
            </dl>
            {onGoSettings ? (
              <button type="button" className="hb-bots-details-link" onClick={onGoSettings}>
                Change in Settings
              </button>
            ) : null}
          </section>
        ) : null}
      </div>
    </aside>
  )
}
