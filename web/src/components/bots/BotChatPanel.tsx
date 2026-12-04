'use client'

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useBotChat } from '../../hooks/useBotChat'
import type { BotChatMode, BotChatParticipant, BotPresenceForm } from '../../lib/botChatTypes'
import { botHistoryLoadState } from '../../lib/botChatHistoryFlow'
import { botThinkingList } from '../../lib/botThinkingList'
import { fileToCompressedChatImage, formatMb } from '../../lib/chatImageCompress'
import { renderableImages } from '../../lib/chatMerge'
import { chatImageSrc, type ChatImage } from '../../lib/chatTypes'
import { ChatMarkdown } from '../ChatMarkdown'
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
  /** Open seatmate profile (customize / files / control). */
  onOpenBotProfile?: (botId: string) => void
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
  onOpenBotProfile,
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
  const fileRef = useRef<HTMLInputElement>(null)
  const [draftImages, setDraftImages] = useState<ChatImage[]>([])
  const [attachBusy, setAttachBusy] = useState(false)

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
                    <button
                      type="button"
                      className="hb-botchat-identity"
                      disabled={!who?.id || !onOpenBotProfile}
                      onClick={() => who?.id && onOpenBotProfile?.(who.id)}
                      title={who ? `Open ${who.name}` : undefined}
                    >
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
                    </button>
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
                    <>
                      {!!renderableImages(u.images).length && (
                        <div className="hb-botchat-attach-row">
                          {renderableImages(u.images).map((img, i) => (
                            <a
                              key={`${u.id}-img-${i}`}
                              href={chatImageSrc(img)}
                              target="_blank"
                              rel="noreferrer"
                              className="hb-botchat-attach-thumb"
                            >
                              <img src={chatImageSrc(img)} alt={img.name || 'attachment'} />
                            </a>
                          ))}
                        </div>
                      )}
                      {u.text ? <p className="hb-botchat-human-text">{u.text}</p> : null}
                    </>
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
        {!!draftImages.length && (
          <div className="hb-botchat-attach-row hb-botchat-attach-row--draft">
            {draftImages.map((img, i) => (
              <button
                key={`draft-${i}`}
                type="button"
                className="hb-botchat-attach-thumb"
                title="Remove"
                onClick={() => setDraftImages((prev) => prev.filter((_, j) => j !== i))}
              >
                <img src={chatImageSrc(img)} alt={img.name || 'attachment'} />
              </button>
            ))}
          </div>
        )}
        <div className="hb-botchat-input-row">
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp,image/*"
            multiple
            hidden
            onChange={(e) => {
              const files = Array.from(e.target.files || [])
              e.target.value = ''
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
                      setError('Only PNG, JPEG, GIF, or WebP images are supported.')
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
                    if (
                      result.toBytes < result.fromBytes &&
                      result.fromBytes > MAX_DRAFT_IMAGE_BYTES
                    ) {
                      setError(
                        `Shrunk ${formatMb(result.fromBytes)} → ${formatMb(result.toBytes)} to attach.`,
                      )
                    }
                    next.push(result.image)
                  }
                  setDraftImages(next)
                } finally {
                  setAttachBusy(false)
                }
              })()
            }}
          />
          <button
            type="button"
            className="hb-btn hb-btn-ghost hb-botchat-attach-btn"
            disabled={attachBusy || streaming || draftImages.length >= MAX_DRAFT_IMAGES}
            title="Attach image"
            aria-label="Attach image"
            onClick={() => fileRef.current?.click()}
          >
            +
          </button>
          <textarea
            className="hb-botchat-input"
            rows={2}
            value={draft}
            placeholder="Message…"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (send(undefined, draftImages)) setDraftImages([])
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
              disabled={attachBusy || (!draft.trim() && !draftImages.length)}
              onClick={() => {
                if (send(undefined, draftImages)) setDraftImages([])
              }}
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
              ? draftImages.length
                ? `${draftImages.length} image${draftImages.length === 1 ? '' : 's'} attached`
                : ''
              : connState}
        </p>
      </div>
    </div>
  )
}
