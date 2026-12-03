import type { ChatMsg } from './chatTypes'
import { formatToolDetail, prettyToolName } from './toolFormat'

/** File/search style tool names that clutter the transcript when stacked. */
const COLLAPSIBLE_LABELS = new Set([
  'read',
  'write',
  'edit',
  'search',
  'glob',
  'delete',
  'fetch',
])

export function toolActivityLabel(m: ChatMsg): string {
  if (m.role === 'file') {
    const action = String(m.file?.action || 'file').toLowerCase()
    if (action.includes('write')) return 'write'
    if (action.includes('delete')) return 'delete'
    if (action.includes('read')) return 'read'
    if (action.includes('edit') || action.includes('strreplace') || action.includes('search_replace')) {
      return 'edit'
    }
    return prettyToolName(action) || 'file'
  }
  if (m.role === 'tool') {
    return prettyToolName(m.tool?.name || 'tool')
  }
  return 'tool'
}

/** True when this bubble is a search/read/write(-style) card we can collapse. */
export function isCollapsibleToolActivity(m: ChatMsg): boolean {
  if (m.role === 'file') return true
  if (m.role !== 'tool') return false
  const label = toolActivityLabel(m)
  if (COLLAPSIBLE_LABELS.has(label)) return true
  // Generic "tool" with a path looks like a read/write; keep shell/task out.
  const name = String(m.tool?.name || '').toLowerCase()
  if (!name || name === 'tool') {
    return !!(m.tool?.path || /path|file|pattern|query|glob/i.test(m.tool?.detail || ''))
  }
  return false
}

export type ChatRenderItem =
  | { kind: 'single'; message: ChatMsg; index: number }
  | { kind: 'tool_group'; messages: ChatMsg[]; startIndex: number; endIndex: number }

/** Collapse consecutive search/read/write/file cards into one dropdown group. */
export function groupChatMessages(messages: ChatMsg[]): ChatRenderItem[] {
  const out: ChatRenderItem[] = []
  let i = 0
  while (i < messages.length) {
    const m = messages[i]!
    if (!isCollapsibleToolActivity(m)) {
      out.push({ kind: 'single', message: m, index: i })
      i++
      continue
    }
    const start = i
    const batch: ChatMsg[] = [m]
    i++
    while (i < messages.length && isCollapsibleToolActivity(messages[i]!)) {
      batch.push(messages[i]!)
      i++
    }
    if (batch.length === 1) {
      out.push({ kind: 'single', message: batch[0]!, index: start })
    } else {
      out.push({ kind: 'tool_group', messages: batch, startIndex: start, endIndex: i - 1 })
    }
  }
  return out
}

export function toolGroupSummary(messages: ChatMsg[]): {
  title: string
  counts: string
  running: boolean
  hasError: boolean
} {
  const counts = new Map<string, number>()
  let running = false
  let hasError = false
  for (const m of messages) {
    const label = toolActivityLabel(m)
    counts.set(label, (counts.get(label) || 0) + 1)
    if (m.role === 'tool') {
      const st = (m.tool?.status || '').toLowerCase()
      if (st === 'running' || st === 'pending') running = true
      if (st === 'error') hasError = true
    }
  }
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => (n > 1 ? `${n} ${k}` : k))
  const n = messages.length
  return {
    title: `${n} file action${n === 1 ? '' : 's'}`,
    counts: parts.slice(0, 4).join(' · '),
    running,
    hasError,
  }
}

export function toolGroupLine(m: ChatMsg): string {
  if (m.role === 'file') {
    const action = m.file?.action || 'file'
    const path = m.file?.path || ''
    return path ? `${action} ${path}` : String(action)
  }
  const label = prettyToolName(m.tool?.name || 'tool')
  const detail = formatToolDetail(m.tool?.name || '', m.tool?.detail)
  return detail ? `${label} · ${detail}` : label
}
