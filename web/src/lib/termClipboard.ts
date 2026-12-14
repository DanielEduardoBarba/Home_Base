/** Keyboard and clipboard helpers for the desktop terminal. */

/** Long-press duration to open the Copy/Paste context menu on touch. */
export const TERM_LONG_PRESS_MS = 480

/** Cancel long-press when the finger moves more than this many CSS pixels. */
export const TERM_LONG_PRESS_MOVE_PX = 8

/**
 * Pure long-press state machine for the terminal host.
 * Fire opens the Copy/Paste menu (does not copy immediately — selection may still be forming).
 */
export function termLongPressStep(
  state: { armed: boolean; startX: number; startY: number } | null,
  ev: {
    type: 'down' | 'move' | 'up' | 'cancel'
    x: number
    y: number
    /** mouse | touch | pen | … — mouse uses right-click / contextmenu instead */
    pointerType?: string
  },
  movePx = TERM_LONG_PRESS_MOVE_PX,
): {
  state: { armed: boolean; startX: number; startY: number } | null
  /** Start the hold timer */
  startTimer: boolean
  /** Clear the hold timer */
  clearTimer: boolean
  /** Timer should open the menu at these coords when it fires */
  menuAt: { x: number; y: number } | null
} {
  const isMouse = (ev.pointerType || '') === 'mouse'
  if (ev.type === 'down') {
    if (isMouse) {
      return { state: null, startTimer: false, clearTimer: true, menuAt: null }
    }
    return {
      state: { armed: true, startX: ev.x, startY: ev.y },
      startTimer: true,
      clearTimer: false,
      menuAt: null,
    }
  }
  if (!state?.armed) {
    return { state: null, startTimer: false, clearTimer: true, menuAt: null }
  }
  if (ev.type === 'move') {
    const dx = Math.abs(ev.x - state.startX)
    const dy = Math.abs(ev.y - state.startY)
    if (dx > movePx || dy > movePx) {
      return { state: null, startTimer: false, clearTimer: true, menuAt: null }
    }
    return { state, startTimer: false, clearTimer: false, menuAt: null }
  }
  // up / cancel — timer may still fire if already scheduled; callers clear on up
  return { state: null, startTimer: false, clearTimer: true, menuAt: null }
}

export type TermKeyAction = 'copy' | 'paste' | 'interrupt' | null

export type TermKeyEvent = {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  type?: string
}

/** Soft cap so a huge clipboard paste cannot freeze the UI / flood the PTY. */
export const TERM_PASTE_MAX_CHARS = 256 * 1024

/**
 * After a left-button mouseup, copy only when there is a selection *and* the
 * pointer actually dragged (avoids overwriting the clipboard on a plain click).
 * Middle button → paste. Right button is handled by the context menu.
 */
export function termPointerClipboardAction(
  button: number,
  hasSelection: boolean,
  dragged = true,
): TermKeyAction {
  if (button === 1) return 'paste'
  if (button === 0 && hasSelection && dragged) return 'copy'
  return null
}

/** Clamp paste payload; empty stays empty. */
export function clampTermPaste(text: string, max = TERM_PASTE_MAX_CHARS): string {
  if (!text) return ''
  if (text.length <= max) return text
  return text.slice(0, max)
}

export function isApplePlatform(platform = '', userAgent = ''): boolean {
  return /Mac|iPhone|iPad|iPod/.test(platform) || /Mac OS X|iPhone|iPad|iPod/.test(userAgent)
}

function isC(key: string): boolean {
  return key === 'c' || key === 'C'
}

function isV(key: string): boolean {
  return key === 'v' || key === 'V'
}

/**
 * Standard terminal copy/paste shortcuts.
 * - Ctrl+Shift+C / Cmd+C: copy the selection
 * - Ctrl+C: copy when there is a selection, otherwise SIGINT
 * - Ctrl+Shift+V / Cmd+V: paste
 */
export function termClipboardKeyAction(
  ev: TermKeyEvent,
  hasSelection: boolean,
  apple: boolean,
): TermKeyAction {
  if (ev.type && ev.type !== 'keydown') return null
  if (ev.altKey) return null

  const keyC = isC(ev.key)
  const keyV = isV(ev.key)

  if (apple && ev.metaKey && !ev.ctrlKey) {
    if (keyC) return 'copy'
    if (keyV) return 'paste'
    return null
  }

  if (ev.ctrlKey && ev.shiftKey && !ev.metaKey) {
    if (keyC) return 'copy'
    if (keyV) return 'paste'
    return null
  }

  if (ev.ctrlKey && !ev.shiftKey && !ev.metaKey && keyC) {
    return hasSelection ? 'copy' : 'interrupt'
  }

  return null
}

export async function writeClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through to execCommand */
  }
  return fallbackCopy(text)
}

function fallbackCopy(text: string): boolean {
  if (typeof document === 'undefined') return false
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  return ok
}

export async function readClipboard(): Promise<string> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      return (await navigator.clipboard.readText()) || ''
    }
  } catch {
    /* no permission or unsupported */
  }
  return ''
}
