/**
 * Same-origin reads for final proving and change lanes.
 */
import { getCsrfToken } from './auth'
import type { Phase5Lane, Phase5Run } from './factoryPhase5'

export type Phase5Snapshot = {
  provingEnabled: boolean
  lanesEnabled: boolean
  runs: Phase5Run[]
  lanes: Phase5Lane[]
  specVersion: number | null
}

async function call<T>(method: string, path: string): Promise<T> {
  const headers: Record<string, string> = {}
  const csrf = getCsrfToken()
  if (csrf && method !== 'GET' && method !== 'HEAD') headers['X-CSRF-Token'] = csrf
  const res = await fetch(path, { method, credentials: 'include', headers })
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
    throw new Error(typeof payload === 'string' ? payload : JSON.stringify(payload))
  }
  return (await res.json()) as T
}

export async function fetchPhase5(floorId: string): Promise<Phase5Snapshot> {
  const id = encodeURIComponent(floorId)
  const [proving, lanes] = await Promise.all([
    call<{ enabled?: boolean; runs?: Phase5Run[] }>('GET', `/api/factory/floors/${id}/proving`),
    call<{
      enabled?: boolean
      lanes?: Phase5Lane[]
      spec?: { revisions?: Array<{ version: number }> }
    }>('GET', `/api/factory/floors/${id}/lanes`),
  ])
  const revisions = lanes.spec?.revisions || []
  const latest = revisions.length ? revisions[revisions.length - 1]?.version : null
  return {
    provingEnabled: proving.enabled === true,
    lanesEnabled: lanes.enabled === true,
    runs: proving.runs || [],
    lanes: lanes.lanes || [],
    specVersion: typeof latest === 'number' ? latest : null,
  }
}
