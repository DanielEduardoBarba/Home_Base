import { describe, expect, test } from 'bun:test'
import {
  clampTermPaste,
  termClipboardKeyAction,
  termLongPressStep,
  termPointerClipboardAction,
  TERM_PASTE_MAX_CHARS,
  writeClipboard,
  type TermKeyEvent,
} from './termClipboard'

function ev(partial: Partial<TermKeyEvent> & Pick<TermKeyEvent, 'key'>): TermKeyEvent {
  return {
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    type: 'keydown',
    ...partial,
  }
}

describe('termClipboardKeyAction', () => {
  test('Ctrl+Shift+C copies, Ctrl+Shift+V pastes', () => {
    expect(termClipboardKeyAction(ev({ key: 'c', ctrlKey: true, shiftKey: true }), false, false)).toBe(
      'copy',
    )
    expect(termClipboardKeyAction(ev({ key: 'v', ctrlKey: true, shiftKey: true }), false, false)).toBe(
      'paste',
    )
  })

  test('Cmd+C copies and Cmd+V pastes on Apple', () => {
    expect(termClipboardKeyAction(ev({ key: 'c', metaKey: true }), true, true)).toBe('copy')
    expect(termClipboardKeyAction(ev({ key: 'c', metaKey: true }), false, true)).toBe('copy')
    expect(termClipboardKeyAction(ev({ key: 'v', metaKey: true }), false, true)).toBe('paste')
  })

  test('Ctrl+C copies when there is a selection, otherwise interrupts', () => {
    expect(termClipboardKeyAction(ev({ key: 'c', ctrlKey: true }), true, false)).toBe('copy')
    expect(termClipboardKeyAction(ev({ key: 'c', ctrlKey: true }), false, false)).toBe('interrupt')
    // On a Mac, Ctrl+C is still the shell interrupt (Cmd is the copy modifier).
    expect(termClipboardKeyAction(ev({ key: 'c', ctrlKey: true }), false, true)).toBe('interrupt')
    expect(termClipboardKeyAction(ev({ key: 'c', ctrlKey: true }), true, true)).toBe('copy')
  })

  test('plain keys and Alt combinations are ignored', () => {
    expect(termClipboardKeyAction(ev({ key: 'c' }), true, false)).toBe(null)
    expect(termClipboardKeyAction(ev({ key: 'c', ctrlKey: true, altKey: true }), true, false)).toBe(
      null,
    )
    expect(termClipboardKeyAction(ev({ key: 'v', ctrlKey: true }), false, false)).toBe(null)
  })

  test('keyup is ignored', () => {
    expect(
      termClipboardKeyAction(ev({ key: 'c', ctrlKey: true, shiftKey: true, type: 'keyup' }), true, false),
    ).toBe(null)
  })
})

describe('termPointerClipboardAction', () => {
  test('left mouseup with a selection copies only after a drag', () => {
    expect(termPointerClipboardAction(0, true, true)).toBe('copy')
    expect(termPointerClipboardAction(0, true, false)).toBe(null)
    expect(termPointerClipboardAction(0, false, true)).toBe(null)
  })

  test('middle click pastes', () => {
    expect(termPointerClipboardAction(1, false)).toBe('paste')
    expect(termPointerClipboardAction(1, true)).toBe('paste')
  })

  test('right click is left to the context menu', () => {
    expect(termPointerClipboardAction(2, true)).toBe(null)
  })
})

describe('clampTermPaste', () => {
  test('passes through short text and empty', () => {
    expect(clampTermPaste('')).toBe('')
    expect(clampTermPaste('hello')).toBe('hello')
  })

  test('truncates oversized pastes', () => {
    const big = 'x'.repeat(TERM_PASTE_MAX_CHARS + 50)
    const out = clampTermPaste(big)
    expect(out.length).toBe(TERM_PASTE_MAX_CHARS)
  })
})

describe('termLongPressStep', () => {
  test('arms a timer on touch down, clears on move past threshold', () => {
    const down = termLongPressStep(null, {
      type: 'down',
      x: 10,
      y: 20,
      pointerType: 'touch',
    })
    expect(down.startTimer).toBe(true)
    expect(down.state?.armed).toBe(true)

    const moved = termLongPressStep(down.state, {
      type: 'move',
      x: 10 + 20,
      y: 20,
      pointerType: 'touch',
    })
    expect(moved.clearTimer).toBe(true)
    expect(moved.state).toBe(null)
  })

  test('ignores mouse downs (contextmenu owns that path)', () => {
    const down = termLongPressStep(null, {
      type: 'down',
      x: 1,
      y: 1,
      pointerType: 'mouse',
    })
    expect(down.startTimer).toBe(false)
    expect(down.state).toBe(null)
  })

  test('up clears without opening until the timer fires', () => {
    const down = termLongPressStep(null, {
      type: 'down',
      x: 5,
      y: 5,
      pointerType: 'touch',
    })
    const up = termLongPressStep(down.state, {
      type: 'up',
      x: 5,
      y: 5,
      pointerType: 'touch',
    })
    expect(up.clearTimer).toBe(true)
    expect(up.menuAt).toBe(null)
  })
})

describe('writeClipboard', () => {
  test('uses navigator.clipboard.writeText when available', async () => {
    const written: string[] = []
    const prev = globalThis.navigator
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            written.push(text)
          },
        },
      },
    })
    try {
      expect(await writeClipboard('QA_COPY_ME')).toBe(true)
      expect(written).toEqual(['QA_COPY_ME'])
      expect(await writeClipboard('')).toBe(false)
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prev })
    }
  })
})
