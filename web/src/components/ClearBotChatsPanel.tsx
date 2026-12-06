'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  CLEAR_BOT_MESSAGES_WORD,
  confirmTypedOk,
  previewClearBotMessages,
  resultMessage,
  runClearBotMessages,
  type BotChatClearPreview,
} from '../lib/clearBotChatsApi'
import { AccessibleDialog } from './AccessibleDialog'

/**
 * Settings → Clear Grok bot messages. Wipes message history on bot + group
 * chats only — roster, groups, memory, and chat tab ids stay.
 */
export function ClearBotChatsPanel() {
  const [preview, setPreview] = useState<BotChatClearPreview | null>(null)
  const [previewErr, setPreviewErr] = useState('')
  const [loading, setLoading] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState('')
  const [resultErr, setResultErr] = useState(false)
  const seq = useRef(0)

  const refresh = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    setPreviewErr('')
    try {
      const p = await previewClearBotMessages()
      if (mine === seq.current) setPreview(p)
    } catch (e) {
      if (mine === seq.current) {
        setPreview(null)
        setPreviewErr(e instanceof Error ? e.message : String(e))
      }
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const count = preview?.willClear ?? 0
  const canGo = !!preview && count > 0 && !busy && !loading

  async function doClear() {
    if (!preview || busy) return
    if (!confirmTypedOk(typed)) return
    setBusy(true)
    setResult('')
    setResultErr(false)
    try {
      const r = await runClearBotMessages(preview.willClear, typed.trim())
      setResult(resultMessage(r))
      setConfirmOpen(false)
      setTyped('')
    } catch (e) {
      setResultErr(true)
      setResult(e instanceof Error ? e.message : String(e))
      setConfirmOpen(false)
      setTyped('')
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  return (
    <div className="hb-clear hb-clear--bots space-y-3.5">
      <section className="hb-clear-card hb-clear-card--bots space-y-3">
        <details className="hb-clear-banner">
          <summary className="text-sm font-semibold cursor-pointer">Message history only</summary>
          <p className="text-xs mt-1.5 leading-snug" role="note">
            Clears Home Base bot and multi-bot group chat messages. Bots, groups, sections, memory, and
            chat tabs stay — only the conversation history is wiped. Distinct from Clear chats
            (Home Agent tabs).
          </p>
        </details>

        <div className="hb-clear-preview" aria-live="polite">
          {loading && !preview ? (
            <span className="text-mute text-sm">Counting…</span>
          ) : previewErr ? (
            <span className="text-danger text-sm">{previewErr}</span>
          ) : preview ? (
            <>
              <div className="hb-clear-count">
                <span className="hb-clear-count-num">{preview.willClear}</span>
                <span className="text-sm">
                  {preview.willClear === 1 ? 'chat' : 'chats'} with messages
                </span>
              </div>
              <p className="text-xs text-mute leading-snug">
                {preview.messages === 0
                  ? 'No Home Base bot message history to clear.'
                  : `${preview.messages} message${preview.messages === 1 ? '' : 's'} across ${preview.bots} bot${preview.bots === 1 ? '' : 's'}${preview.groups ? ` and ${preview.groups} group${preview.groups === 1 ? '' : 's'}` : ''}.`}
              </p>
            </>
          ) : (
            <span className="text-mute text-sm">—</span>
          )}
        </div>

        <button
          type="button"
          className="hb-btn hb-btn-danger text-sm !min-h-11 w-full"
          disabled={!canGo}
          onClick={() => {
            setTyped('')
            setConfirmOpen(true)
          }}
        >
          Clear Home Base bot messages…
        </button>

        {result ? (
          <p className={`text-xs leading-snug ${resultErr ? 'text-danger' : 'text-sky'}`}>{result}</p>
        ) : null}
      </section>

      {confirmOpen && preview ? (
        <AccessibleDialog
          open
          onClose={() => {
            if (!busy) {
              setConfirmOpen(false)
              setTyped('')
            }
          }}
          confirm
          title="Clear Home Base bot messages?"
        >
          <div className="hb-clear-dialog hb-clear-dialog--bots space-y-3">
            <p className="text-sm text-mute leading-snug">
              Permanently wipe message history in{' '}
              <strong className="text-text">
                {preview.willClear} chat{preview.willClear === 1 ? '' : 's'}
              </strong>{' '}
              ({preview.messages} message{preview.messages === 1 ? '' : 's'}). Bots and groups are
              not deleted.
            </p>
            <label className="block space-y-1">
              <span className="text-xs text-mute">
                Type <span className="font-mono text-text">{CLEAR_BOT_MESSAGES_WORD}</span> to confirm
              </span>
              <input
                className="hb-input w-full"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                aria-label="Confirmation phrase"
              />
            </label>
            <div className="flex gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost flex-1 !min-h-10"
                data-dialog-cancel
                disabled={busy}
                onClick={() => {
                  setConfirmOpen(false)
                  setTyped('')
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-danger flex-1 !min-h-10"
                disabled={busy || !confirmTypedOk(typed)}
                onClick={() => void doClear()}
              >
                {busy ? 'Clearing…' : 'Clear messages'}
              </button>
            </div>
          </div>
        </AccessibleDialog>
      ) : null}
    </div>
  )
}
