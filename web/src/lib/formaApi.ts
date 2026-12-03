/**
 * Forma 3D viewer (opt-in, third-party): client for /api/forma/* plus pure helpers.
 * Kept out of api.ts like webhookHealthApi / clearChatsApi.
 */
import { getCsrfToken } from './auth'

export type FormaInstallStatus = 'none' | 'installing' | 'ready' | 'failed'

export type FormaStatus = {
  ok: boolean
  enabled: boolean
  pinned: { repo: string; commit: string; npmVersion: string }
  install: {
    status: FormaInstallStatus
    method?: 'cargo' | 'npm'
    commit?: string
    version?: string
    error?: string
    startedAt?: number
    finishedAt?: number
  }
  installing: boolean
  log: string
  tools: { git: boolean; cargo: boolean; npm: boolean }
  note: string
}

export type FormaPreview = { ok: boolean; id: string; url: string; bytes: number; summary: string }

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const csrf = getCsrfToken()
  if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf
  const res = await fetch(path, {
    method,
    credentials: 'include',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    let detail: unknown = res.statusText
    try {
      detail = await res.json()
    } catch {
      /* ignore */
    }
    const payload =
      typeof detail === 'object' && detail && 'detail' in detail ? (detail as { detail: unknown }).detail : detail
    throw new Error(typeof payload === 'string' ? payload : JSON.stringify(payload))
  }
  return (await res.json()) as T
}

export const fetchFormaStatus = () => call<FormaStatus>('GET', '/api/forma/status')
export const setFormaEnabled = (enabled: boolean) => call<FormaStatus>('POST', '/api/forma/enabled', { enabled })
/** Only ever called from the Install button's onClick, with the pinned SHA the user can see. */
export const installForma = (confirmCommit: string) =>
  call<FormaStatus>('POST', '/api/forma/install', { confirmCommit })
export const previewModel = (projectId: string, path: string, view?: string) =>
  call<FormaPreview>('POST', '/api/forma/preview', { projectId, path, ...(view ? { view } : {}) })

/** Chat text that names a printable model file (inline code like `models/bracket.glb`). */
export function modelPathFromText(text: string): string | null {
  const t = String(text || '').trim()
  if (!t || t.length > 500 || /[\s"'`<>|;&$\n\0]/.test(t)) return null
  return /\.(glb|obj|stl)$/i.test(t) ? t : null
}

export type PanelMode = 'off' | 'ready' | 'installing' | 'failed' | 'needs-install'

/** What the Forma panel should show for a status. */
export function panelMode(s: Pick<FormaStatus, 'enabled' | 'install' | 'installing'> | null): PanelMode {
  if (!s || !s.enabled) return 'off'
  if (s.installing || s.install.status === 'installing') return 'installing'
  if (s.install.status === 'ready') return 'ready'
  if (s.install.status === 'failed') return 'failed'
  return 'needs-install'
}

export const shortSha = (sha: string) => sha.slice(0, 12)

/** Shared 20s cache so many chat buttons do not each hit the server. */
let cached: { at: number; p: Promise<FormaStatus | null> } | null = null
export function formaReadyCached(): Promise<boolean> {
  const now = Date.now()
  if (!cached || now - cached.at > 20_000) {
    cached = { at: now, p: fetchFormaStatus().catch(() => null) }
  }
  return cached.p.then((s) => panelMode(s) === 'ready')
}
export function resetFormaCache(): void {
  cached = null
}
