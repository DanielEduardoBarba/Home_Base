'use client'

import { useEffect, useMemo, useRef } from 'react'
import { useBotChat } from '../../hooks/useBotChat'
import type { BotChatMode, BotChatParticipant, BotPresenceForm } from '../../lib/botChatTypes'
import { ChatMarkdown } from '../ChatMarkdown'
import { BotPresenceBlob } from './BotPresenceBlob'
import { BotSudoCard } from './BotSudoCard'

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
}

function participantFor(
  participants: BotChatParticipant[],
  botId?: string,
  botName?: string,
): BotChatParticipant | undefined {
  if (botId) {
    const byId = participants.find((p) => p.id === botId)
    if (byId) return byId
  }
  if (botName) {
    const needle = botName.trim().toLowerCase()
    return participants.find((p) => p.name.trim().toLowerCase() === needle)
  }
  return participants[0]
}

/**
 * Bots-only chat surface. Must NOT import ChatPanel.
 * Grok-bot feel: character + name cards, inline thinking, simple composer.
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
}: BotChatPanelProps) {
  const {
    utterances,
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
  } = useBotChat({
    projectId,
    chatId,
    cwd,
    participants,
    group,
    model,
    chatMode,
  })

  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = listRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [utterances, streaming, pendingApprovals.length, phase])

  const blob = presence || (participants[0]
    ? {
        id: participants[0].id,
        color: participants[0].color,
        form: participants[0].form,
      }
    : null)

  const lastBot = useMemo(() => {
    for (let i = utterances.length - 1; i >= 0; i--) {
      const u = utterances[i]!
      if (u.kind === 'bot') return u
    }
    return null
  }, [utterances])

  const thinkingWho = useMemo(() => {
    if (!streaming) return null
    if (lastBot?.streaming && String(lastBot.text || '').trim()) return null
    if (lastBot?.streaming) {
      return participantFor(participants, lastBot.botId, lastBot.botName) || participants[0] || null
    }
    // Busy/thinking before first assistant tokens — show active seatmate.
    if (phase === 'thinking' || phase === 'busy' || phase === 'streaming') {
      return (
        participantFor(participants, presence?.id) ||
        participants[0] ||
        null
      )
    }
    return null
  }, [streaming, phase, lastBot, participants, presence?.id])

  const showThinkingCard =
    !!thinkingWho &&
    streaming &&
    (phase === 'thinking' || phase === 'busy' || !String(lastBot?.text || '').trim())

  return (
    <div className="hb-botchat">
      <div className="hb-botchat-head">
        {blob ? (
          <BotPresenceBlob
            id={blob.id}
            color={blob.color}
            form={blob.form}
            streaming={streaming}
            phase={phase}
            size={48}
          />
        ) : (
          <span className="hb-bots-avatar hb-bots-avatar--group" aria-hidden>
            {participants.length || '·'}
          </span>
        )}
        <div className="hb-botchat-head-text">
          <strong>{title || participants.map((p) => p.name).join(' · ') || 'Bot'}</strong>
          {subtitle ? <span>{subtitle}</span> : null}
        </div>
        {headActions ? <div className="hb-botchat-head-actions">{headActions}</div> : null}
      </div>

      <div className="hb-botchat-list" ref={listRef}>
        {!utterances.length && !showThinkingCard ? (
          <div className="hb-botchat-empty">
            <p>Say hello — only human and seatmate replies show here.</p>
          </div>
        ) : (
          utterances.map((u) => {
            const who =
              u.kind === 'bot'
                ? participantFor(participants, u.botId, u.botName)
                : undefined
            const emptyStreaming = !!u.streaming && !String(u.text || '').trim()
            return (
              <div
                key={u.id}
                className={`hb-botchat-card hb-botchat-card--${u.kind}${
                  u.streaming ? ' is-streaming' : ''
                }`}
              >
                <div className="hb-botchat-card-meta">
                  {u.kind === 'human' ? (
                    <span>{u.sourceLabel ? `You · ${u.sourceLabel}` : 'You'}</span>
                  ) : (
                    <>
                      {who ? (
                        <BotPresenceBlob
                          id={who.id}
                          color={who.color}
                          form={who.form}
                          size={22}
                          streaming={!!u.streaming}
                          phase={emptyStreaming ? 'thinking' : u.streaming ? 'streaming' : 'idle'}
                        />
                      ) : null}
                      <span style={u.color || who?.color ? { color: u.color || who?.color } : undefined}>
                        {u.botName || who?.name || title || 'Bot'}
                      </span>
                    </>
                  )}
                </div>
                <div className="hb-botchat-card-body">
                  {u.kind === 'bot' ? (
                    emptyStreaming ? (
                      <p className="hb-botchat-thinking" aria-live="polite">
                        <span className="hb-botchat-thinking-label">thinking</span>
                        <span className="hb-botchat-thinking-dots" aria-hidden>
                          <i />
                          <i />
                          <i />
                        </span>
                      </p>
                    ) : (
                      <ChatMarkdown text={u.text || ''} projectId={projectId} />
                    )
                  ) : (
                    <p className="hb-botchat-human-text">{u.text}</p>
                  )}
                </div>
              </div>
            )
          })
        )}

        {showThinkingCard && thinkingWho && !(lastBot?.streaming && !String(lastBot.text || '').trim()) ? (
          <div className="hb-botchat-card hb-botchat-card--bot is-streaming is-thinking">
            <div className="hb-botchat-card-meta">
              <BotPresenceBlob
                id={thinkingWho.id}
                color={thinkingWho.color}
                form={thinkingWho.form}
                size={22}
                streaming
                phase="thinking"
              />
              <span style={{ color: thinkingWho.color }}>{thinkingWho.name}</span>
            </div>
            <div className="hb-botchat-card-body">
              <p className="hb-botchat-thinking" aria-live="polite">
                <span className="hb-botchat-thinking-label">thinking</span>
                <span className="hb-botchat-thinking-dots" aria-hidden>
                  <i />
                  <i />
                  <i />
                </span>
              </p>
            </div>
          </div>
        ) : null}

        {pendingApprovals.map((ap) => {
          const isPrefs = ap.kind === 'bot_run_prefs'
          const isMode = ap.kind === 'mode_switch'
          return (
            <div key={ap.id} className="hb-botchat-approve" role="dialog">
              <strong>
                {isPrefs ? 'Approve bot prefs?' : isMode ? 'Switch mode?' : 'Allow tool?'}
              </strong>
              <p>{ap.detail || ap.tool}</p>
              <div className="hb-botchat-approve-actions">
                <button
                  type="button"
                  className="hb-btn hb-btn-primary hb-btn-sm"
                  onClick={() => resolveApproval(ap.id, true)}
                >
                  {isMode ? 'Switch' : 'Approve'}
                </button>
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost hb-btn-sm"
                  onClick={() => resolveApproval(ap.id, false)}
                >
                  {isMode ? 'Stay' : 'Deny'}
                </button>
              </div>
            </div>
          )
        })}

        {sudoPrompt ? (
          <BotSudoCard
            prompt={sudoPrompt}
            busy={sudoBusy}
            onSubmit={submitSudo}
            onAllowSaved={allowSavedSudo}
            onDeny={denySudo}
          />
        ) : null}
        {sudoNote && !sudoPrompt ? (
          <p className="hb-botchat-sudo-note" role="status">
            {sudoNote}
          </p>
        ) : null}
      </div>

      {error ? (
        <div className="hb-botchat-error" role="alert">
          {error}
          <button type="button" onClick={() => setError('')}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="hb-botchat-composer">
        <div className="hb-botchat-input-row">
          <textarea
            className="hb-botchat-input"
            rows={2}
            value={draft}
            placeholder="Message…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send()
              }
            }}
          />
          {streaming ? (
            <button type="button" className="hb-btn hb-btn-ghost" onClick={cancel}>
              Stop
            </button>
          ) : (
            <button
              type="button"
              className="hb-btn hb-btn-primary"
              disabled={!draft.trim()}
              onClick={() => send()}
            >
              Send
            </button>
          )}
        </div>
        <p className="hb-botchat-composer-hint" title={connState}>
          {streaming
            ? phase === 'thinking'
              ? 'thinking…'
              : 'live'
            : connState === 'live'
              ? ''
              : connState}
        </p>
      </div>
    </div>
  )
}
