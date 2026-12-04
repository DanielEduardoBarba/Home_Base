'use client'

import { useEffect, useRef, useState, type FormEvent, type PointerEvent, type WheelEvent } from 'react'
import { createPortal } from 'react-dom'
import type { SharedBrowser } from '../../hooks/useSharedBrowser'
import type { BotBrowserStatus } from '../../lib/types'

/** One line for who has the shared browser right now. */
export function browserStateLabel(st: BotBrowserStatus): string {
  if (!st.running) return 'Not running'
  if (st.askPending) return 'Waiting for you'
  if (st.controller === 'human') return 'You are driving'
  if (st.driver?.name) return `${st.driver.name} is driving`
  return 'Idle'
}

function hostOf(url: string | null | undefined): string {
  if (!url || url === 'about:blank') return 'blank page'
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/**
 * Compact tile for the chat details panel: a live thumbnail of the bots'
 * shared browser plus who is driving. Click to watch full size.
 */
export function BotBrowserTile({
  browser,
  onWatch,
}: {
  browser: SharedBrowser
  onWatch: () => void
}) {
  const { status, frameUrl, busy, error } = browser
  const waiting = Boolean(status.askPending)
  return (
    <section className={`hb-botbrowser-tile${waiting ? ' is-waiting' : ''}`}>
      <div className="hb-botbrowser-tile-head">
        <strong>Shared browser</strong>
        <span className={`hb-botbrowser-dot${status.running ? ' is-on' : ''}`} aria-hidden />
        <span className="hb-botbrowser-tile-state">{browserStateLabel(status)}</span>
      </div>
      {status.running ? (
        <button
          type="button"
          className="hb-botbrowser-thumb"
          onClick={onWatch}
          title="Watch the browser"
          aria-label="Watch the shared browser"
        >
          {frameUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={frameUrl} alt="Shared browser preview" draggable={false} />
          ) : (
            <span className="hb-botbrowser-thumb-wait">Waiting for a frame…</span>
          )}
          <span className="hb-botbrowser-thumb-url">{hostOf(status.url)}</span>
        </button>
      ) : (
        <p className="hb-botbrowser-tile-note">
          One private browser all your bots share, with its own sign-ins — separate from the browser
          on this computer. It starts when a bot needs it.
        </p>
      )}
      {waiting ? (
        <p className="hb-botbrowser-tile-ask">{status.askPending?.prompt}</p>
      ) : null}
      <div className="hb-botbrowser-tile-actions">
        {status.running ? (
          <>
            <button type="button" className="hb-btn hb-btn-primary hb-btn-sm" onClick={onWatch}>
              {waiting ? 'Take over' : 'Watch'}
            </button>
            <button
              type="button"
              className="hb-btn hb-btn-ghost hb-btn-sm"
              disabled={busy || Boolean(status.driver) || waiting}
              title={
                status.driver
                  ? `${status.driver.name} is using it`
                  : 'Stop the browser (sign-ins are kept)'
              }
              onClick={() => void browser.close()}
            >
              Stop
            </button>
          </>
        ) : (
          <button
            type="button"
            className="hb-btn hb-btn-ghost hb-btn-sm"
            disabled={busy}
            onClick={() => {
              void browser.open().then((ok) => {
                if (ok) onWatch()
              })
            }}
          >
            {busy ? 'Starting…' : 'Open browser'}
          </button>
        )}
      </div>
      {error ? <p className="hb-botbrowser-error">{error}</p> : null}
    </section>
  )
}

/**
 * Full-size view of the bots' shared browser. Opens in Watching mode — your
 * clicks go nowhere until you take control, so a stray tap can never derail a
 * bot mid-task. Take control to do the step only a human can (sign-in, passkey,
 * CAPTCHA, 2FA), then hand it back.
 */
export function BotBrowserViewer({
  browser,
  assist,
  onResolveAssist,
  onClose,
  startInControl,
}: {
  browser: SharedBrowser
  /** A bot's pending "I need you in the browser" request, if any. */
  assist?: { id: string; detail: string } | null
  onResolveAssist?: (id: string, done: boolean) => void
  onClose: () => void
  /** Opened from a Take over button: grab control straight away. */
  startInControl?: boolean
}) {
  const { status, frameUrl, busy, error, human } = browser
  const imgRef = useRef<HTMLImageElement | null>(null)
  const typeRef = useRef<HTMLInputElement | null>(null)
  const [typeText, setTypeText] = useState('')
  const [enterAfter, setEnterAfter] = useState(false)
  const [focusName, setFocusName] = useState('')
  /** The focused page field is a password box — mask what is typed here too. */
  const [focusSecret, setFocusSecret] = useState(false)
  const [note, setNote] = useState('')
  const tookRef = useRef(false)

  useEffect(() => {
    if (!startInControl || tookRef.current || !status.running) return
    tookRef.current = true
    void browser.takeControl()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startInControl, status.running])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && document.activeElement !== typeRef.current) onClose()
    }
    window.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = prev
    }
  }, [onClose])

  const pointFrom = (clientX: number, clientY: number) => {
    const el = imgRef.current
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return {
      x: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
    }
  }

  const onPointerUp = (e: PointerEvent<HTMLImageElement>) => {
    if (!human || busy) return
    const pt = pointFrom(e.clientX, e.clientY)
    if (!pt) return
    e.preventDefault()
    void browser.click(pt.x, pt.y).then((focus) => {
      if (!focus) return
      setNote('')
      setFocusSecret(String(focus.type || '').toLowerCase() === 'password')
      if (focus.editable) {
        setFocusName(focus.name || (focus.tag ? `<${focus.tag}>` : 'the field'))
        window.setTimeout(() => typeRef.current?.focus(), 40)
      } else {
        setFocusName('')
      }
    })
  }

  const onWheel = (e: WheelEvent<HTMLImageElement>) => {
    if (!human) return
    const pt = pointFrom(e.clientX, e.clientY)
    browser.scroll(pt?.x, pt?.y, e.deltaX, e.deltaY)
  }

  const submitType = (e?: FormEvent) => {
    e?.preventDefault()
    if (!typeText || busy) return
    const chars = typeText.length
    void browser.type(typeText, enterAfter).then((ok) => {
      if (!ok) return
      setTypeText('')
      setNote(`Typed ${chars} character${chars === 1 ? '' : 's'} into the page`)
    })
  }

  const handBack = () => {
    setFocusName('')
    setFocusSecret(false)
    setTypeText('')
    setNote('')
    if (assist && onResolveAssist) onResolveAssist(assist.id, true)
    else void browser.releaseControl()
  }

  const who = status.driver?.name
  const mode = !status.running
    ? 'Not running'
    : human
      ? 'You are driving'
      : who
        ? `Watching ${who}`
        : 'Watching'

  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      className="hb-botbrowser-fs"
      role="dialog"
      aria-modal="true"
      aria-label="Shared browser"
      data-hb-no-ptr
    >
      <div className="hb-botbrowser-bar">
        <div className="hb-botbrowser-bar-text">
          <strong>
            Shared browser
            <span className={`hb-botbrowser-mode${human ? ' is-control' : ''}`}>{mode}</span>
          </strong>
          <span title={status.url || ''}>{status.url || 'about:blank'}</span>
        </div>
        <div className="hb-botbrowser-bar-actions">
          {status.running ? (
            human ? (
              <button
                type="button"
                className="hb-btn hb-btn-primary hb-btn-sm"
                disabled={busy}
                onClick={handBack}
              >
                {assist ? "I'm done, continue" : 'Hand back'}
              </button>
            ) : (
              <button
                type="button"
                className="hb-btn hb-btn-primary hb-btn-sm"
                disabled={busy}
                onClick={() => void browser.takeControl()}
              >
                Take control
              </button>
            )
          ) : (
            <button
              type="button"
              className="hb-btn hb-btn-primary hb-btn-sm"
              disabled={busy}
              onClick={() => void browser.open()}
            >
              {busy ? 'Starting…' : 'Open browser'}
            </button>
          )}
          <button type="button" className="hb-btn hb-btn-ghost hb-btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      {assist ? (
        <div className="hb-botbrowser-ask" role="status">
          <div>
            <strong>{who ? `${who} needs you` : 'A bot needs you'}</strong>
            <p>{assist.detail || 'Finish this step in the browser, then hand it back.'}</p>
          </div>
          <button
            type="button"
            className="hb-btn hb-btn-ghost hb-btn-sm"
            onClick={() => onResolveAssist?.(assist.id, false)}
          >
            Skip
          </button>
        </div>
      ) : null}

      <div className={`hb-botbrowser-stage${human ? ' is-control' : ''}`}>
        {frameUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            ref={imgRef}
            src={frameUrl}
            alt="Shared browser"
            draggable={false}
            onPointerUp={onPointerUp}
            onWheel={onWheel}
          />
        ) : (
          <p className="hb-botbrowser-stage-wait">
            {status.running
              ? 'Waiting for the first frame…'
              : 'The shared browser is not running. Open it to sign in ahead of time, or let a bot start it.'}
          </p>
        )}
      </div>

      <div className="hb-botbrowser-foot">
        {human ? (
          <form className="hb-botbrowser-type" onSubmit={submitType}>
            <input
              ref={typeRef}
              type={focusSecret ? 'password' : 'text'}
              value={typeText}
              onChange={(e) => setTypeText(e.target.value)}
              placeholder={
                focusName ? `Type into ${focusName}` : 'Click a field above, then type here'
              }
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              aria-label="Text to type into the page"
            />
            <label className="hb-botbrowser-type-enter">
              <input
                type="checkbox"
                checked={enterAfter}
                onChange={(e) => setEnterAfter(e.target.checked)}
              />
              then Enter
            </label>
            <button
              type="submit"
              className="hb-btn hb-btn-primary hb-btn-sm"
              disabled={busy || !typeText}
            >
              Type
            </button>
            {(['Enter', 'Tab', 'Escape', 'Backspace'] as const).map((k) => (
              <button
                key={k}
                type="button"
                className="hb-btn hb-btn-ghost hb-btn-sm"
                disabled={busy}
                onClick={() => void browser.key(k)}
              >
                {k === 'Escape' ? 'Esc' : k === 'Backspace' ? '⌫' : k}
              </button>
            ))}
          </form>
        ) : (
          <p className="hb-botbrowser-hint">
            Watching only — nothing you click reaches the page. Take control for a step only you can
            do (sign-in, passkey, CAPTCHA), then hand it back.
          </p>
        )}
        {note && !error ? <p className="hb-botbrowser-hint">{note}</p> : null}
        {error ? <p className="hb-botbrowser-error">{error}</p> : null}
      </div>
    </div>,
    document.body,
  )
}
