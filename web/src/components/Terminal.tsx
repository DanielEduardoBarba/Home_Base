import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from 'xterm'
import 'xterm/css/xterm.css'
import { wsUrl } from '../lib/api'
import {
  clampTermPaste,
  isApplePlatform,
  readClipboard,
  TERM_LONG_PRESS_MS,
  termClipboardKeyAction,
  termLongPressStep,
  termPointerClipboardAction,
  writeClipboard,
} from '../lib/termClipboard'
import {
  TERM_ARROW_KEYS,
  TERM_CTRL_LETTERS,
  TERM_SYMBOL_KEYS,
  toCtrlSequence,
} from '../lib/termKeys'
import {
  termCellFromPoint,
  termExtendWordSelection,
  termWordAt,
  type TermCell,
} from '../lib/termTouchSelect'
import {
  connStateLabel,
  connectWithReconnect,
  type WsConnState,
  type WsReconnectHandle,
} from '../lib/wsReconnect'

type Props = {
  /** Interactive shell WS path, e.g. /ws/pty?project=<id> */
  path: string
  /** Or attach to existing session */
  sessionId?: string
  onSession?: (id: string) => void
  /** Fired when the PTY exits (typed `exit`, shell death, etc.). */
  onEnded?: () => void
  className?: string
}

function safeDims(fit: FitAddon): { cols: number; rows: number } | null {
  const dims = fit.proposeDimensions()
  if (!dims) return null
  const cols = Math.floor(dims.cols)
  const rows = Math.floor(dims.rows)
  if (cols < 2 || rows < 2) return null
  return { cols, rows }
}

export function TerminalView({ path, sessionId, onSession, onEnded, className }: Props) {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const handleRef = useRef<WsReconnectHandle | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const onSessionRef = useRef(onSession)
  const onEndedRef = useRef(onEnded)
  const [connState, setConnState] = useState<WsConnState>('connecting')
  const [actionsOpen, setActionsOpen] = useState(false)
  /** Sticky Ctrl for iPhone / soft keyboards — next letter becomes Ctrl+letter. */
  const [ctrlArmed, setCtrlArmed] = useState(false)
  const ctrlArmedRef = useRef(false)
  const [hasSelection, setHasSelection] = useState(false)
  const [clipFlash, setClipFlash] = useState<'copied' | 'pasted' | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const endedRef = useRef(false)
  const announcedRef = useRef(false)
  const reconnectNoteAt = useRef(0)
  const clipFlashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const ctxMenuOpenRef = useRef(false)

  useEffect(() => {
    onSessionRef.current = onSession
  }, [onSession])

  useEffect(() => {
    onEndedRef.current = onEnded
  }, [onEnded])

  useEffect(() => {
    ctrlArmedRef.current = ctrlArmed
  }, [ctrlArmed])

  useEffect(() => {
    ctxMenuOpenRef.current = !!ctxMenu
  }, [ctxMenu])

  useEffect(() => {
    if (!ctxMenu) return
    function onKey(ev: KeyboardEvent) {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        setCtxMenu(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu])

  useEffect(() => {
    if (!hostRef.current) return
    let disposed = false
    endedRef.current = false
    announcedRef.current = false
    ctrlArmedRef.current = false
    setCtrlArmed(false)
    setHasSelection(false)
    setCtxMenu(null)

    const term = new XTerm({
      cursorBlink: true,
      rightClickSelectsWord: true,
      macOptionClickForcesSelection: true,
      // Symbols Nerd Font Mono first so oh-my-zsh / Powerline git glyphs render;
      // Plex + system monos cover the rest of the prompt.
      fontFamily:
        '"Symbols Nerd Font Mono", "IBM Plex Mono", "DejaVu Sans Mono", "Noto Sans Mono", ui-monospace, monospace',
      fontSize: 13,
      // 1.0 so Unicode block QR (Expo/Metro ▄▀█) rows abut; >1 leaves black gaps.
      lineHeight: 1,
      theme: {
        background: '#0c1524',
        foreground: '#f4f8ff',
        cursor: '#2ee6c8',
        selectionBackground: '#2ee6c8aa',
        selectionInactiveBackground: '#2ee6c866',
        black: '#0c1524',
        brightBlack: '#6b829e',
        green: '#4ade80',
        cyan: '#2ee6c8',
        yellow: '#fbbf24',
        red: '#fb7185',
        blue: '#38bdf8',
        magenta: '#a78bfa',
      },
      allowProposedApi: true,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())
    term.open(hostRef.current)
    // Defer fit until layout has a real size (flex panes often start at 0).
    requestAnimationFrame(() => {
      try {
        fit.fit()
      } catch {
        /* ignore */
      }
    })
    termRef.current = term
    fitRef.current = fit

    const sendResize = (sock: WebSocket) => {
      const dims = safeDims(fit)
      if (!dims || sock.readyState !== WebSocket.OPEN) return
      sock.send(JSON.stringify({ type: 'resize', cols: dims.cols, rows: dims.rows }))
    }

    const handle = connectWithReconnect({
      url: () => (sessionId ? wsUrl(`/ws/session/${sessionId}`) : wsUrl(path)),
      onState: (s) => {
        setConnState(s)
        if (s === 'reconnecting' && !endedRef.current) {
          const now = Date.now()
          // Rate-limit banner spam during a reconnect storm
          if (now - reconnectNoteAt.current > 2500) {
            reconnectNoteAt.current = now
            term.writeln('\r\n\x1b[33m[reconnecting…]\x1b[0m')
          }
        }
      },
      onOpen: (ws) => {
        endedRef.current = false
        // Give the flex layout a tick, then fit + resize
        requestAnimationFrame(() => {
          try {
            fit.fit()
          } catch {
            /* ignore */
          }
          sendResize(ws)
        })
      },
      onMessage: (ev) => {
        try {
          const msg = JSON.parse(ev.data as string)
          if (msg.type === 'output' && typeof msg.data === 'string') {
            term.write(msg.data)
          } else if (msg.type === 'ready' && msg.session?.id) {
            onSessionRef.current?.(msg.session.id)
            if (!announcedRef.current) {
              announcedRef.current = true
              term.writeln(`\x1b[90m# session ${msg.session.id}\x1b[0m`)
            }
          } else if (msg.type === 'exit') {
            endedRef.current = true
            term.writeln('\r\n\x1b[33m[session ended]\x1b[0m')
            // Managed attach: stop reconnecting — the process is gone.
            // Interactive PTY: also stop; user taps Live badge / opens a new shell.
            handle.dispose()
            setConnState('offline')
            try {
              onEndedRef.current?.()
            } catch {
              /* ignore */
            }
          } else if (msg.type === 'error') {
            term.writeln(`\r\n\x1b[31m${msg.error}\x1b[0m`)
            // Fatal attach errors (session not found) — don't spin forever
            if (sessionId && /not found|unknown/i.test(String(msg.error || ''))) {
              endedRef.current = true
              handle.dispose()
              setConnState('offline')
            }
          }
        } catch {
          term.write(String(ev.data))
        }
      },
    })
    handleRef.current = handle

    const disposable = term.onData((data) => {
      let payload = data
      if (ctrlArmedRef.current && data.length === 1) {
        // Esc cancels a pending Ctrl chord without sending.
        if (data === '\x1b') {
          ctrlArmedRef.current = false
          setCtrlArmed(false)
          return
        }
        const ctrl = toCtrlSequence(data)
        if (ctrl != null) {
          payload = ctrl
          ctrlArmedRef.current = false
          setCtrlArmed(false)
        }
      }
      const sock = handle.getSocket()
      if (sock?.readyState === WebSocket.OPEN) {
        sock.send(JSON.stringify({ type: 'input', data: payload }))
      }
    })

    const apple = isApplePlatform(
      typeof navigator !== 'undefined' ? navigator.platform : '',
      typeof navigator !== 'undefined' ? navigator.userAgent : '',
    )
    const flashClip = (kind: 'copied' | 'pasted') => {
      if (disposed) return
      setClipFlash(kind)
      if (clipFlashTimer.current) clearTimeout(clipFlashTimer.current)
      clipFlashTimer.current = setTimeout(() => {
        if (!disposed) setClipFlash(null)
      }, 1200)
    }

    const copySelection = async (): Promise<boolean> => {
      if (disposed) return false
      const text = term.getSelection()
      if (!text) return false
      const ok = await writeClipboard(text)
      if (disposed) return false
      if (ok) flashClip('copied')
      return ok
    }

    const pasteClipboard = async (raw?: string): Promise<boolean> => {
      if (disposed) return false
      const text = clampTermPaste(raw ?? (await readClipboard()))
      if (!text || disposed) return false
      term.paste(text)
      flashClip('pasted')
      return true
    }

    term.attachCustomKeyEventHandler((ev) => {
      // Context menu owns Escape via window listener; don't send it to the PTY.
      if (ev.key === 'Escape' && ctxMenuOpenRef.current) return false
      const action = termClipboardKeyAction(ev, term.hasSelection(), apple)
      if (action === 'copy') {
        ev.preventDefault()
        void copySelection()
        return false
      }
      if (action === 'paste') {
        ev.preventDefault()
        void pasteClipboard()
        return false
      }
      return true
    })
    const selDisposable = term.onSelectionChange(() => {
      if (!disposed) setHasSelection(term.hasSelection())
    })

    const host = hostRef.current
    let dragStart: { x: number; y: number } | null = null
    let lpState: { armed: boolean; startX: number; startY: number } | null = null
    let lpTimer: ReturnType<typeof setTimeout> | undefined
    let lpOpened = false
    let lastPointerType = ''
    let suppressClick = false
    let touchSelecting = false
    let wordStart: TermCell | null = null
    let wordEnd: TermCell | null = null
    const cellAt = (clientX: number, clientY: number): TermCell | null => {
      const screen = host.querySelector('.xterm-screen') as HTMLElement | null
      const box = (screen || host).getBoundingClientRect()
      return termCellFromPoint({
        clientX,
        clientY,
        screen: { left: box.left, top: box.top, width: box.width, height: box.height },
        cols: term.cols,
        rows: term.rows,
        viewportY: term.buffer.active.viewportY,
      })
    }
    const applyRange = (column: number, row: number, length: number) => {
      if (length <= 0) {
        term.clearSelection()
        return
      }
      term.select(column, row, length)
    }
    const beginTouchSelect = (clientX: number, clientY: number) => {
      const cell = cellAt(clientX, clientY)
      if (!cell) return
      const line = term.buffer.active.getLine(cell.row)?.translateToString(false) || ''
      const word = termWordAt(line, cell.col)
      if (word) {
        applyRange(word.col, cell.row, word.length)
        wordStart = { col: word.col, row: cell.row }
        wordEnd = { col: word.col + word.length - 1, row: cell.row }
      } else {
        term.clearSelection()
        wordStart = cell
        wordEnd = cell
      }
    }
    const extendTouchSelect = (clientX: number, clientY: number) => {
      if (!wordStart || !wordEnd) return
      const cell = cellAt(clientX, clientY)
      if (!cell) return
      const range = termExtendWordSelection(wordStart, wordEnd, cell, term.cols)
      applyRange(range.column, range.row, range.length)
    }
    const clearLongPress = () => {
      if (lpTimer) {
        clearTimeout(lpTimer)
        lpTimer = undefined
      }
      lpState = null
    }
    const endTouchSelect = () => {
      touchSelecting = false
      wordStart = null
      wordEnd = null
      delete host.dataset.selecting
    }
    const onMouseDown = (ev: MouseEvent) => {
      // iPhone synthesizes mouse events after touch; those would clear the hold selection.
      if (lastPointerType === 'touch' || lastPointerType === 'pen') return
      // Stop middle-click autoscroll so it can paste instead.
      if (ev.button === 1) {
        ev.preventDefault()
        return
      }
      if (ev.button === 0) dragStart = { x: ev.clientX, y: ev.clientY }
    }
    const onMouseUp = (ev: MouseEvent) => {
      if (lastPointerType === 'touch' || lastPointerType === 'pen') return
      const dragged =
        !!dragStart &&
        (Math.abs(ev.clientX - dragStart.x) > 3 || Math.abs(ev.clientY - dragStart.y) > 3)
      dragStart = null
      const action = termPointerClipboardAction(ev.button, term.hasSelection(), dragged)
      if (action === 'paste') {
        ev.preventDefault()
        void pasteClipboard()
        return
      }
      if (action === 'copy') {
        // Defer so xterm finishes the selection range first.
        requestAnimationFrame(() => {
          if (!disposed && term.hasSelection()) void copySelection()
        })
      }
    }
    const onContextMenu = (ev: MouseEvent) => {
      ev.preventDefault()
      // After a successful long-press menu open, suppress the follow-up browser menu.
      if (lpOpened) {
        lpOpened = false
        return
      }
      // Word under cursor is selected by rightClickSelectsWord; Copy is explicit.
      if (!disposed) setCtxMenu({ x: ev.clientX, y: ev.clientY })
    }
    const onPointerDown = (ev: PointerEvent) => {
      lastPointerType = ev.pointerType || ''
      if (ev.pointerType === 'touch' || ev.pointerType === 'pen') {
        try {
          host.setPointerCapture(ev.pointerId)
        } catch {
          /* ignore */
        }
      }
      const step = termLongPressStep(lpState, {
        type: 'down',
        x: ev.clientX,
        y: ev.clientY,
        pointerType: ev.pointerType,
      })
      lpState = step.state
      if (step.clearTimer) clearLongPress()
      if (step.startTimer && step.state) {
        const at = { x: step.state.startX, y: step.state.startY }
        lpTimer = setTimeout(() => {
          lpTimer = undefined
          lpState = null
          if (disposed) return
          lpOpened = true
          suppressClick = true
          touchSelecting = true
          host.dataset.selecting = 'true'
          beginTouchSelect(at.x, at.y)
          // Keep the menu closed until the finger lifts so a drag can extend the selection.
          // Haptic hint when available (mobile).
          try {
            navigator.vibrate?.(12)
          } catch {
            /* ignore */
          }
        }, TERM_LONG_PRESS_MS)
      }
    }
    const onPointerMove = (ev: PointerEvent) => {
      if (touchSelecting) {
        ev.preventDefault()
        setCtxMenu(null)
        extendTouchSelect(ev.clientX, ev.clientY)
        return
      }
      const step = termLongPressStep(lpState, {
        type: 'move',
        x: ev.clientX,
        y: ev.clientY,
        pointerType: ev.pointerType,
      })
      lpState = step.state
      if (step.clearTimer) clearLongPress()
    }
    const onPointerEnd = (ev: PointerEvent) => {
      if (touchSelecting) {
        const at = { x: ev.clientX, y: ev.clientY }
        endTouchSelect()
        suppressClick = true
        if (!disposed) setCtxMenu(at)
        clearLongPress()
        return
      }
      const step = termLongPressStep(lpState, {
        type: ev.type === 'pointercancel' ? 'cancel' : 'up',
        x: ev.clientX,
        y: ev.clientY,
        pointerType: ev.pointerType,
      })
      lpState = step.state
      if (step.clearTimer) clearLongPress()
    }
    const onHostClick = () => {
      if (suppressClick) {
        suppressClick = false
        return
      }
      if (ctxMenuOpenRef.current) setCtxMenu(null)
      else term.focus()
    }
    const onCopyEvent = (ev: ClipboardEvent) => {
      const text = term.getSelection()
      if (!text || !ev.clipboardData) return
      ev.clipboardData.setData('text/plain', text)
      ev.preventDefault()
      flashClip('copied')
    }
    const onPasteEvent = (ev: ClipboardEvent) => {
      const text = ev.clipboardData?.getData('text/plain')
      if (!text) return
      ev.preventDefault()
      void pasteClipboard(text)
    }
    host.addEventListener('mousedown', onMouseDown)
    host.addEventListener('mouseup', onMouseUp)
    host.addEventListener('pointerdown', onPointerDown)
    host.addEventListener('pointermove', onPointerMove, { passive: false })
    host.addEventListener('pointerup', onPointerEnd)
    host.addEventListener('pointercancel', onPointerEnd)
    host.addEventListener('click', onHostClick)
    host.addEventListener('contextmenu', onContextMenu)
    host.addEventListener('copy', onCopyEvent)
    host.addEventListener('paste', onPasteEvent)

    let roTimer: ReturnType<typeof setTimeout> | undefined
    const ro = new ResizeObserver(() => {
      // Debounce — flex layout + xterm can fire dozens of RO events
      if (roTimer) clearTimeout(roTimer)
      roTimer = setTimeout(() => {
        try {
          fit.fit()
        } catch {
          /* ignore */
        }
        const sock = handle.getSocket()
        if (sock) sendResize(sock)
      }, 50)
    })
    ro.observe(host)

    return () => {
      disposed = true
      if (roTimer) clearTimeout(roTimer)
      if (clipFlashTimer.current) clearTimeout(clipFlashTimer.current)
      clearLongPress()
      endTouchSelect()
      host.removeEventListener('mousedown', onMouseDown)
      host.removeEventListener('mouseup', onMouseUp)
      host.removeEventListener('pointerdown', onPointerDown)
      host.removeEventListener('pointermove', onPointerMove)
      host.removeEventListener('pointerup', onPointerEnd)
      host.removeEventListener('pointercancel', onPointerEnd)
      host.removeEventListener('click', onHostClick)
      host.removeEventListener('contextmenu', onContextMenu)
      host.removeEventListener('copy', onCopyEvent)
      host.removeEventListener('paste', onPasteEvent)
      disposable.dispose()
      selDisposable.dispose()
      ro.disconnect()
      handle.dispose()
      handleRef.current = null
      term.dispose()
      termRef.current = null
      fitRef.current = null
      setHasSelection(false)
      setCtxMenu(null)
      setClipFlash(null)
    }
  }, [path, sessionId])

  function sendCtrl(letter: string) {
    const code = toCtrlSequence(letter)
    if (code == null) return
    const sock = handleRef.current?.getSocket()
    if (sock?.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: 'input', data: code }))
    }
    ctrlArmedRef.current = false
    setCtrlArmed(false)
    termRef.current?.focus()
  }

  function sendRaw(data: string) {
    const sock = handleRef.current?.getSocket()
    if (sock?.readyState === WebSocket.OPEN) {
      sock.send(JSON.stringify({ type: 'input', data }))
    }
    termRef.current?.focus()
  }

  function toggleCtrlArmed() {
    setCtrlArmed((on) => {
      const next = !on
      ctrlArmedRef.current = next
      return next
    })
    termRef.current?.focus()
  }

  function runAction(fn: () => void) {
    fn()
    setActionsOpen(false)
  }

  function flashClip(kind: 'copied' | 'pasted') {
    setClipFlash(kind)
    if (clipFlashTimer.current) clearTimeout(clipFlashTimer.current)
    clipFlashTimer.current = setTimeout(() => setClipFlash(null), 1200)
  }

  async function copyActiveSelection() {
    const term = termRef.current
    const text = term?.getSelection() || ''
    if (!text) return
    if (await writeClipboard(text)) flashClip('copied')
    term?.focus()
  }

  async function pasteFromClipboard() {
    const text = clampTermPaste(await readClipboard())
    if (text) {
      termRef.current?.paste(text)
      flashClip('pasted')
    }
    termRef.current?.focus()
  }

  function closeCtxMenu() {
    setCtxMenu(null)
  }

  async function ctxCopy() {
    closeCtxMenu()
    await copyActiveSelection()
  }

  async function ctxPaste() {
    closeCtxMenu()
    await pasteFromClipboard()
  }

  const live = connState === 'live'

  return (
    <div className={`flex flex-col min-h-0 ${className || ''}`}>
      <div className="hb-term-bar">
        <button
          type="button"
          onClick={() => setActionsOpen(true)}
          disabled={!live}
          className="hb-term-actions-btn"
        >
          Keys
        </button>
        <div className="hb-term-quick">
          <button
            type="button"
            onClick={toggleCtrlArmed}
            disabled={!live}
            className={`hb-term-key${ctrlArmed ? ' hb-term-key--armed' : ''}`}
            title={
              ctrlArmed
                ? 'Ctrl armed — tap a letter (or Esc to cancel)'
                : 'Arm Ctrl — next letter is Ctrl+letter (phone-friendly)'
            }
            aria-pressed={ctrlArmed}
            aria-label="Ctrl"
          >
            Ctrl
          </button>
          {(['C', 'D']).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => sendCtrl(k)}
              disabled={!live}
              className="hb-term-key"
              title={`Ctrl+${k}`}
            >
              ^{k}
            </button>
          ))}
          {TERM_ARROW_KEYS.map((k) => (
            <button
              key={k.label}
              type="button"
              onClick={() => sendRaw(k.seq)}
              disabled={!live}
              className="hb-term-key"
              title={k.title}
              aria-label={k.title}
            >
              {k.label}
            </button>
          ))}
          {TERM_SYMBOL_KEYS.map((k) => (
            <button
              key={k.label}
              type="button"
              onClick={() => sendRaw(k.seq)}
              disabled={!live}
              className="hb-term-key"
              title={k.title}
              aria-label={k.title}
            >
              {k.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void copyActiveSelection()}
          disabled={!hasSelection}
          className="hb-term-key"
          title="Copy selection (drag also copies · Ctrl+Shift+C / Cmd+C)"
        >
          {clipFlash === 'copied' ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          onClick={() => void pasteFromClipboard()}
          disabled={!live}
          className="hb-term-key"
          title="Paste (Ctrl+Shift+V / Cmd+V · middle-click)"
        >
          {clipFlash === 'pasted' ? 'Pasted' : 'Paste'}
        </button>
        <button
          type="button"
          title={live ? 'Shell socket live' : 'Tap to reconnect'}
          onClick={() => {
            if (!live && !endedRef.current) handleRef.current?.reconnect()
          }}
          className={`ml-auto text-[10px] shrink-0 px-2 py-0.5 rounded-md border font-semibold ${
            live
              ? 'text-ok border-ok/30 bg-ok/10'
              : connState === 'reconnecting' || connState === 'connecting'
                ? 'text-amber border-amber/30 bg-amber/10'
                : 'text-danger border-danger/30 bg-danger/10'
          }`}
        >
          {connStateLabel(connState)}
        </button>
      </div>
      {ctrlArmed ? (
        <div className="hb-term-ctrl-hint" role="status">
          Ctrl on — tap a letter (Keys → A–Z, or soft keyboard). Esc cancels.
        </div>
      ) : null}

      {actionsOpen && (
        <div
          className="fixed inset-0 z-50 hb-overlay backdrop-blur-sm flex items-end sm:items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Terminal keys"
          onClick={() => setActionsOpen(false)}
        >
          <div
            className="hb-surface hb-term-keys-sheet w-full max-w-sm p-4 space-y-3 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-semibold text-sm">Terminal keys</h2>
              <button
                type="button"
                className="text-mute text-sm px-2 py-1"
                onClick={() => setActionsOpen(false)}
              >
                Close
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-mute leading-snug">
                  Ctrl + any letter — tap below, or arm Ctrl then type.
                </p>
                <button
                  type="button"
                  disabled={!live}
                  onClick={toggleCtrlArmed}
                  className={`hb-btn hb-btn-ghost !min-h-11 !px-3 text-sm font-mono${
                    ctrlArmed ? ' hb-term-key--armed' : ''
                  }`}
                  aria-pressed={ctrlArmed}
                >
                  {ctrlArmed ? 'Ctrl on' : 'Ctrl'}
                </button>
              </div>
              <div className="hb-term-ctrl-grid">
                {TERM_CTRL_LETTERS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    disabled={!live}
                    onClick={() => sendCtrl(k)}
                    className="hb-btn hb-btn-ghost hb-term-ctrl-cell font-mono"
                    title={`Ctrl+${k}`}
                    aria-label={`Ctrl+${k}`}
                  >
                    ^{k}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                disabled={!live}
                onClick={() => runAction(() => sendRaw('\x1b'))}
                className="hb-btn hb-btn-ghost !min-h-11 text-sm font-mono"
              >
                Esc
              </button>
              <button
                type="button"
                disabled={!live}
                onClick={() => runAction(() => sendRaw('\t'))}
                className="hb-btn hb-btn-ghost !min-h-11 text-sm font-mono"
              >
                Tab
              </button>
              {TERM_ARROW_KEYS.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  disabled={!live}
                  onClick={() => runAction(() => sendRaw(k.seq))}
                  className="hb-btn hb-btn-ghost !min-h-11 text-sm font-mono"
                  aria-label={k.title}
                >
                  {k.label}
                </button>
              ))}
              {TERM_SYMBOL_KEYS.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  disabled={!live}
                  onClick={() => runAction(() => sendRaw(k.seq))}
                  className="hb-btn hb-btn-ghost !min-h-11 text-sm font-mono"
                  aria-label={k.title}
                >
                  {k.label}
                </button>
              ))}
              <button
                type="button"
                disabled={!hasSelection}
                onClick={() => runAction(() => void copyActiveSelection())}
                className="hb-btn hb-btn-ghost !min-h-11 text-sm"
              >
                Copy
              </button>
              <button
                type="button"
                disabled={!live}
                onClick={() => runAction(() => void pasteFromClipboard())}
                className="hb-btn hb-btn-ghost !min-h-11 text-sm"
              >
                Paste
              </button>
            </div>
          </div>
        </div>
      )}

      <div
        ref={hostRef}
        className="flex-1 min-h-0 p-2 hb-term-host"
        data-hb-no-ptr="1"
      />

      {ctxMenu ? (
        <div
          className="fixed inset-0 z-[60]"
          role="presentation"
          onClick={closeCtxMenu}
          onContextMenu={(e) => {
            e.preventDefault()
            closeCtxMenu()
          }}
        >
          <div
            className="hb-term-ctx absolute min-w-[9.5rem] py-1 shadow-xl"
            style={{
              left: Math.min(
                Math.max(8, ctxMenu.x),
                typeof window !== 'undefined' ? window.innerWidth - 160 : ctxMenu.x,
              ),
              top: Math.min(
                Math.max(8, ctxMenu.y),
                typeof window !== 'undefined' ? window.innerHeight - 120 : ctxMenu.y,
              ),
            }}
            role="menu"
            aria-label="Terminal clipboard"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              disabled={!hasSelection}
              className="hb-term-ctx-item hb-touch-44"
              onClick={() => void ctxCopy()}
            >
              Copy
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!live}
              className="hb-term-ctx-item hb-touch-44"
              onClick={() => void ctxPaste()}
            >
              Paste
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}
