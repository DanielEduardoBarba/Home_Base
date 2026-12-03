/**
 * Settings → Clear chats: client for the scoped bulk-delete endpoints plus the pure
 * helpers the panel (and its tests) share. Kept out of api.ts like webhookHealthApi.
 */
import { getCsrfToken } from './auth'

export const CLEAR_ALL_WORD = 'CLEAR ALL'

export type ClearScopeKind = 'workspace' | 'all'

export type ClearScope = {
  scope: ClearScopeKind
  projectId?: string
  includeWork: boolean
  includeLegacy: boolean
}

export type ClearSkipReason =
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

/** Body shared by preview and clear: scope is always explicit (never defaulted). */
export function scopeBody(s: ClearScope): Record<string, unknown> {
  const body: Record<string, unknown> = {
    scope: s.scope,
    includeWork: s.includeWork,
    includeLegacy: s.includeLegacy,
  }
  if (s.scope === 'workspace') body.projectId = s.projectId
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
  running: 'running now',
  job_running: 'has a running job',
  recursive_active: 'has an active Recursive job',
  recursive_awaiting_approval: 'Recursive job awaiting approval',
}

export function skipSummary(by: Partial<Record<ClearSkipReason, number>>): string {
  return (Object.keys(SKIP_TEXT) as ClearSkipReason[])
    .filter((k) => (by[k] || 0) > 0)
    .map((k) => `${by[k]} ${SKIP_TEXT[k]}`)
    .join(' · ')
}

export function resultMessage(r: ClearResult): string {
  const base = `Cleared ${plural(r.cleared, 'chat')}, skipped ${r.skipped}.`
  const why = skipSummary(r.skippedByReason)
  return r.skipped > 0 && why ? `${base} Skipped: ${why}.` : base
}
