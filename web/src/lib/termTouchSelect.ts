/** Touch selection helpers for the canvas terminal (iPhone hold-to-select). */

export type TermCell = { col: number; row: number }

export type TermScreenBox = {
  left: number
  top: number
  width: number
  height: number
}

/** Map a screen point onto a buffer cell. Returns null when the grid is unusable. */
export function termCellFromPoint(opts: {
  clientX: number
  clientY: number
  screen: TermScreenBox
  cols: number
  rows: number
  viewportY: number
}): TermCell | null {
  const cols = Math.floor(opts.cols)
  const rows = Math.floor(opts.rows)
  if (cols < 1 || rows < 1) return null
  if (!(opts.screen.width > 0) || !(opts.screen.height > 0)) return null
  const x = opts.clientX - opts.screen.left
  const y = opts.clientY - opts.screen.top
  const col = Math.min(cols - 1, Math.max(0, Math.floor((x / opts.screen.width) * cols)))
  const viewRow = Math.min(rows - 1, Math.max(0, Math.floor((y / opts.screen.height) * rows)))
  const viewportY = Math.max(0, Math.floor(opts.viewportY) || 0)
  return { col, row: viewportY + viewRow }
}

/**
 * Whitespace-delimited token under `col` — best match for copying shell output.
 * Empty / whitespace cells return null.
 */
export function termWordAt(line: string, col: number): { col: number; length: number } | null {
  if (!line) return null
  const i = Math.min(Math.max(0, col), Math.max(0, line.length - 1))
  if (!line[i] || /\s/.test(line[i]!)) return null
  let start = i
  let end = i
  while (start > 0 && !/\s/.test(line[start - 1]!)) start--
  while (end + 1 < line.length && !/\s/.test(line[end + 1]!)) end++
  return { col: start, length: end - start + 1 }
}

function cellIndex(cell: TermCell, cols: number): number {
  return cell.row * cols + cell.col
}

/** Linear xterm selection covering start→end inclusive. */
export function termSelectLength(
  start: TermCell,
  end: TermCell,
  cols: number,
): { column: number; row: number; length: number } {
  const width = Math.max(1, Math.floor(cols) || 1)
  const a = cellIndex(start, width)
  const b = cellIndex(end, width)
  const from = a <= b ? start : end
  const length = Math.abs(b - a) + 1
  return { column: from.col, row: from.row, length }
}

/**
 * After a long-press word select, grow the range so the drag cell is included
 * while keeping the original word as the anchor.
 */
export function termExtendWordSelection(
  wordStart: TermCell,
  wordEnd: TermCell,
  current: TermCell,
  cols: number,
): { column: number; row: number; length: number } {
  const width = Math.max(1, Math.floor(cols) || 1)
  const cur = cellIndex(current, width)
  const a = cellIndex(wordStart, width)
  const b = cellIndex(wordEnd, width)
  if (cur < a) return termSelectLength(current, wordEnd, width)
  if (cur > b) return termSelectLength(wordStart, current, width)
  return termSelectLength(wordStart, wordEnd, width)
}
