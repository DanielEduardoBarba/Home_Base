import { describe, expect, test } from 'bun:test'
import {
  termCellFromPoint,
  termExtendWordSelection,
  termSelectLength,
  termWordAt,
} from './termTouchSelect'

describe('termCellFromPoint', () => {
  const screen = { left: 10, top: 20, width: 200, height: 100 }

  test('maps the top-left cell and adds viewport scrollback', () => {
    expect(
      termCellFromPoint({
        clientX: 10,
        clientY: 20,
        screen,
        cols: 10,
        rows: 5,
        viewportY: 12,
      }),
    ).toEqual({ col: 0, row: 12 })
  })

  test('clamps past the last column and row', () => {
    expect(
      termCellFromPoint({
        clientX: 400,
        clientY: 400,
        screen,
        cols: 10,
        rows: 5,
        viewportY: 0,
      }),
    ).toEqual({ col: 9, row: 4 })
  })
})

describe('termWordAt', () => {
  test('selects a whitespace-delimited shell token', () => {
    expect(termWordAt('git status --short', 5)).toEqual({ col: 4, length: 6 })
    expect(termWordAt('/tmp/foo.log', 3)).toEqual({ col: 0, length: 12 })
  })

  test('returns null on spaces and empty lines', () => {
    expect(termWordAt('git status', 3)).toBe(null)
    expect(termWordAt('', 0)).toBe(null)
    expect(termWordAt('   ', 1)).toBe(null)
  })
})

describe('termSelectLength', () => {
  test('covers a single-line range inclusive', () => {
    expect(termSelectLength({ col: 2, row: 1 }, { col: 5, row: 1 }, 10)).toEqual({
      column: 2,
      row: 1,
      length: 4,
    })
  })

  test('wraps across rows', () => {
    expect(termSelectLength({ col: 8, row: 0 }, { col: 1, row: 1 }, 10)).toEqual({
      column: 8,
      row: 0,
      length: 4,
    })
  })
})

describe('termExtendWordSelection', () => {
  test('keeps the word when the finger stays inside it', () => {
    expect(
      termExtendWordSelection({ col: 4, row: 2 }, { col: 9, row: 2 }, { col: 6, row: 2 }, 20),
    ).toEqual({ column: 4, row: 2, length: 6 })
  })

  test('extends backward and forward from the held word', () => {
    expect(
      termExtendWordSelection({ col: 4, row: 2 }, { col: 9, row: 2 }, { col: 1, row: 2 }, 20),
    ).toEqual({ column: 1, row: 2, length: 9 })
    expect(
      termExtendWordSelection({ col: 4, row: 2 }, { col: 9, row: 2 }, { col: 3, row: 3 }, 20),
    ).toEqual({ column: 4, row: 2, length: 20 })
  })
})
