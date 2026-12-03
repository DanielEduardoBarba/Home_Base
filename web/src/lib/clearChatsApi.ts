/**
 * Settings → Clear chats: client for the scoped bulk-delete endpoints plus the pure
 * helpers the panel (and its tests) share. Kept out of api.ts like webhookHealthApi.
 */
import { getCsrfToken } from './auth'
import { readAgentScene, readOpenWorkChat } from './uiPrefs'

export const CLEAR_ALL_WORD = 'CLEAR ALL'

export type ClearScopeKind = 'workspace' | 'all'

export type ClearScope = {
  scope: ClearScopeKind
  projectId?: string
  includeWork: boolean
  includeLegacy: boolean
  /** Chat ids currently open in this window (Home Agent + Work/project chat). */
  keepChatIds?: string[]
}

export type ClearSkipReason =
  | 'open_in_ui'
  | 'open_elsewhere'
  | 'recently_active'
  | 'running'
  | 'job_running'
  | 'recursive_active'
  | 'recursive_awaiting_approval'

export type ClearPreview = {
  ok: boolean
  confirmWord: string
  scope: ClearScopeKind
  projectId?: string
  includeWork: boolean
  includeLegacy: boolean
  willClear: number
  willSkip: number
  skippedByReason: Partial<Record<ClearSkipReason, number>>
  untouched: number
  projects: Array<{ projectId: string; clear: number; skipped: number; untouched: number }>
  /** Older chats without an origin marker, across the workspaces this scope covers. */
  legacyCount?: number
  /** Scope "all": chats in workspaces that are no longer registered. Cleared with "all". */
  unregistered?: { workspaces: number; clear: number; skipped: number; untouched: number }
}

export type ClearResult = {
  ok: boolean
  cleared: number
  skipped: number
  skippedByReason: Partial<Record<ClearSkipReason, number>>
  untouched: number
  permanent: boolean
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const csrf = getCsrfToken()
  if (csrf) headers['X-CSRF-Token'] = csrf
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail: unknown = res.statusText
    try {
      detail = await res.json()
    } catch {
      /* ignore */
    }
    const payload =
      typeof detail === 'object' && detail && 'detail' in detail
        ? (detail as { detail: unknown }).detail
        : detail
    const message =
      typeof payload === 'string' ? payload : payload != null ? JSON.stringify(payload) : String(detail)
    const err = new Error(message) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return (await res.json()) as T
}

/**
 * Chat ids currently open in the UI: the Home Agent chat (if a chat is open)
 * and the Work / project chat last selected in this browser.
 */
export function keepChatIdsFromUi(): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  const add = (id: string | undefined | null) => {
    const v = (id || '').trim()
    if (!v || seen.has(v) || ids.length >= 50) return
    seen.add(v)
    ids.push(v)
  }
  const scene = readAgentScene()
  if (scene?.kind === 'chat') add(scene.chatId)
  const work = readOpenWorkChat()
  if (work) add(work.chatId)
  return ids
}

/** Body shared by preview and clear: scope is always explicit (never defaulted). */
export function scopeBody(s: ClearScope): Record<string, unknown> {
  const body: Record<string, unknown> = {
    scope: s.scope,
    includeWork: s.includeWork,
    includeLegacy: s.includeLegacy,
  }
  if (s.scope === 'workspace') body.projectId = s.projectId
  if (s.keepChatIds && s.keepChatIds.length > 0) body.keepChatIds = s.keepChatIds
  return body
}

export function previewClearChats(s: ClearScope): Promise<ClearPreview> {
  return post<ClearPreview>('/api/chats/clear/preview', scopeBody(s))
}

export function runClearChats(
  s: ClearScope,
  expectedCount: number,
  confirm?: string,
): Promise<ClearResult> {
  const body: Record<string, unknown> = { ...scopeBody(s), expectedCount }
  if (s.scope === 'all') body.confirm = confirm ?? ''
  return post<ClearResult>('/api/chats/clear', body)
}

/** Hint text for the "older chats" switch, with the live count of such chats. */
export function legacyHint(count: number | undefined): string {
  const n = typeof count === 'number' ? ` — ${plural(count, 'older chat')} found` : ''
  return `Chats made before Home Base tagged where they started. Home Agent lists them, so they are on by default${n}.`
}

/** Extra line for the unregistered-workspace chats that "all" also clears, or ''. */
export function unregisteredNote(p: ClearPreview | null): string {
  const u = p?.unregistered
  if (!u || u.workspaces <= 0) return ''
  return `Includes ${plural(u.clear, 'chat')} in ${plural(u.workspaces, 'unregistered workspace')} (removed or unknown workspaces).`
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Can the Clear button be pressed for this scope and preview? */
export function canClear(s: ClearScope, preview: ClearPreview | null): boolean {
  if (!preview || preview.willClear <= 0) return false
  if (s.scope === 'workspace' && !s.projectId) return false
  return true
}

/** Is the typed confirmation good enough to send? (all-scope needs the exact word.) */
export function confirmTypedOk(s: ClearScope, typed: string): boolean {
  if (s.scope !== 'all') return true
  return typed.trim().toUpperCase() === CLEAR_ALL_WORD
}

export function scopeLabel(s: ClearScope, projectName?: string): string {
  const what = s.includeWork ? 'Home Agent and Work chats' : 'Home Agent chats'
  return s.scope === 'all'
    ? `${what} in ALL workspaces`
    : `${what} in ${projectName || s.projectId || 'this workspace'}`
}

const SKIP_TEXT: Record<ClearSkipReason, string> = {
  open_in_ui: 'open in this window',
  open_elsewhere: 'open in another window',
  recently_active: 'active in the last 15 minutes',
  running: 'running now',
  job_running: 'has a running job',
  recursive_active: 'has an active Recursive job',
  recursive_awaiting_approval: 'Recursive job awaiting approval',
}

export function skipSummary(by: Partial<Record<ClearSkipReason, number>>): string {
  return (Object.keys(SKIP_TEXT) as ClearSkipReason[])
    .filter((k) => (by[k] || 0) > 0)
    .map((k) => `${by[k]} ${SKIP_TEXT[k]}`)
    .join(', ')
}

/** Plain-language skip line, e.g. "Skipped 2: 1 open in this window, 1 active in the last 15 minutes". */
export function skippedSentence(count: number, by: Partial<Record<ClearSkipReason, number>>): string {
  if (count <= 0) return ''
  const why = skipSummary(by)
  return why ? `Skipped ${count}: ${why}` : `Skipped ${count}`
}

export function resultMessage(r: ClearResult): string {
  const base = `Cleared ${plural(r.cleared, 'chat')}`
  const skip = skippedSentence(r.skipped, r.skippedByReason)
  return skip ? `${base}. ${skip}.` : `${base}, skipped 0.`
}
