'use client'

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useBotChat } from '../../hooks/useBotChat'
import type { BotChatMode, BotChatParticipant, BotPresenceForm } from '../../lib/botChatTypes'
import { botHistoryLoadState } from '../../lib/botChatHistoryFlow'
import { botThinkingList } from '../../lib/botThinkingList'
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
  /** Mobile master/detail: back to roster. */
  onBack?: () => void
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
  onBack,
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
    workspaceReady,
    historyTotal,
    historyLoaded,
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
  /** Separate from message draft so sudo never wipes unsent bot/group text. */
  const [sudoPassword, setSudoPassword] = useState('')

  const blob = presence || (participants[0]
    ? {
        id: participants[0].id,
        color: participants[0].color,
        form: participants[0].form,
      }
    : null)

  /** Seatmates still "thinking" — group shows everyone who hasn't spoken yet this turn. */
  const thinkingList = useMemo(
    () =>
      botThinkingList({
        streaming,
        phase,
        utterances,
        participants,
        group,
        presenceId: presence?.id,
      }),
    [streaming, phase, utterances, participants, group, presence?.id],
  )

  const showThinkingCards = thinkingList.length > 0
  const historyLoad = useMemo(
    () =>
      botHistoryLoadState({
        workspaceReady,
        connState,
        historyTotal,
        historyLoaded,
      }),
    [workspaceReady, connState, historyTotal, historyLoaded],
  )

  useEffect(() => {
    const el = listRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [utterances, streaming, pendingApprovals.length, phase, thinkingList.length, sudoPrompt])

  useEffect(() => {
    if (sudoPrompt) setSudoPassword('')
  }, [sudoPrompt?.id])

  return (
    <div className="hb-botchat">
      <div className="hb-botchat-head">
        {onBack ? (
          <button
            type="button"
            className="hb-botchat-back"
            aria-label="Back to bots"
            title="Back"
            onClick={onBack}
          >
            ‹
          </button>
        ) : null}
        {blob ? (
          <BotPresenceBlob
            id={blob.id}
            color={blob.color}
            form={blob.form}
            streaming={streaming}
            phase={phase}
            size={onBack ? 36 : 48}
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
        {historyLoad.show ? (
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
        {!utterances.length && !showThinkingCards ? (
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

        {showThinkingCards ? (
          <div className="hb-botchat-card hb-botchat-card--bot is-streaming is-thinking">
            <div
              className={
                thinkingList.length > 1
                  ? 'hb-botchat-thinking-cast'
                  : 'hb-botchat-card-meta'
              }
            >
              {thinkingList.map((who) =>
                thinkingList.length > 1 ? (
                  <div key={who.id} className="hb-botchat-thinking-cast-item">
                    <BotPresenceBlob
                      id={who.id}
                      color={who.color}
                      form={who.form}
                      size={26}
                      streaming
                      phase="thinking"
                    />
                    <span style={{ color: who.color }}>{who.name}</span>
                  </div>
                ) : (
                  <Fragment key={who.id}>
                    <BotPresenceBlob
                      id={who.id}
                      color={who.color}
                      form={who.form}
                      size={22}
                      streaming
                      phase="thinking"
                    />
                    <span style={{ color: who.color }}>{who.name}</span>
                  </Fragment>
                ),
              )}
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

      <div
        className={`hb-botchat-composer${sudoPrompt ? ' is-sudo' : ''}`}
        data-hb-sudo-local={sudoPrompt ? '1' : undefined}
      >
        {sudoPrompt ? (
          <>
            <p className="hb-botchat-composer-hint">
              Sudo — type password here and Send. Never stored as a chat message.
            </p>
            <div className="hb-botchat-input-row">
              <input
                type="password"
                className="hb-botchat-input hb-botchat-input--sudo"
                value={sudoPassword}
                autoComplete="current-password"
                placeholder={
                  sudoPrompt.hasVault ? 'Or enter a different password' : 'sudo password'
                }
                onChange={(e) => setSudoPassword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return
                  e.preventDefault()
                  const pw = sudoPassword
                  if (!pw.trim() || sudoBusy) return
                  submitSudo(pw, false)
                  setSudoPassword('')
                }}
                autoFocus
              />
              <button
                type="button"
                className="hb-btn hb-btn-primary"
                disabled={sudoBusy || !sudoPassword.trim()}
                onClick={() => {
                  const pw = sudoPassword
                  if (!pw.trim()) return
                  submitSudo(pw, false)
                  setSudoPassword('')
                }}
              >
                {sudoBusy ? '…' : 'Use once'}
              </button>
            </div>
            <div className="hb-botchat-sudo-composer-actions">
              {sudoPrompt.hasVault ? (
                <button
                  type="button"
                  className="hb-btn hb-btn-primary hb-btn-sm"
                  disabled={sudoBusy}
                  onClick={() => allowSavedSudo()}
                >
                  Allow saved
                </button>
              ) : null}
              <button
                type="button"
                className="hb-btn hb-btn-ghost hb-btn-sm"
                disabled={sudoBusy}
                onClick={() => {
                  setSudoPassword('')
                  denySudo()
                }}
              >
                Deny
              </button>
            </div>
          </>
        ) : (
          <>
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
          </>
        )}
      </div>
    </div>
  )
}
