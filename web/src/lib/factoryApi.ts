/**
 * Same-origin Factory API. Session cookie + CSRF, no host or port.
 */
import { getCsrfToken } from './auth'
import type { FactoryEta } from './factoryView'

export type FactorySpendCap = { period?: string; value?: number; unit?: string } | null

export type FactoryFloor = {
  id: string
  slug: string
  name: string
  idea: string
  isDevcon1: boolean
  status: 'active' | 'archived'
  stage: string
  spendCap?: FactorySpendCap
  progress?: { percentVerified: number; eta: FactoryEta; drops?: unknown[] }
  blocked?: boolean
}

export type FactoryTeamBot = {
  id: string
  name: string
  role: string
  hidden?: boolean
}

export type FactoryFloorDetail = {
  floor: FactoryFloor
  team: FactoryTeamBot[]
  spend: { tokens: number; turns: number }
  spendCap: FactorySpendCap
  blocked: boolean
  progress: { percentVerified: number; eta: FactoryEta }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const csrf = getCsrfToken()
  const m = method.toUpperCase()
  if (csrf && m !== 'GET' && m !== 'HEAD') headers['X-CSRF-Token'] = csrf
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
      typeof detail === 'object' && detail && 'detail' in detail
        ? (detail as { detail: unknown }).detail
        : detail
    throw new Error(typeof payload === 'string' ? payload : JSON.stringify(payload))
  }
  return (await res.json()) as T
}

export const fetchFactoryInstance = () =>
  call<{ isDevcon1Instance: boolean }>('GET', '/api/factory/instance')

export const fetchFloors = (includeArchived = false) =>
  call<{ floors: FactoryFloor[] }>(
    'GET',
    `/api/factory/floors${includeArchived ? '?includeArchived=1' : ''}`,
  )

export const createFactoryFloor = (body: {
  name: string
  idea: string
  isDevcon1?: boolean
  workspaceProjectId?: string
  workspaceName?: string
}) => call<{ floor: FactoryFloor; manager: FactoryTeamBot | null }>('POST', '/api/factory/floors', body)

export const fetchFactoryFloor = (id: string) =>
  call<FactoryFloorDetail>('GET', `/api/factory/floors/${encodeURIComponent(id)}`)

export const archiveFactoryFloor = (id: string) =>
  call<{ floor: FactoryFloor }>('POST', `/api/factory/floors/${encodeURIComponent(id)}/archive`, {})

export const restoreFactoryFloor = (id: string) =>
  call<{ floor: FactoryFloor }>('POST', `/api/factory/floors/${encodeURIComponent(id)}/restore`, {})

export const addFactoryBot = (floorId: string, role: string, name?: string) =>
  call<{ bot: FactoryTeamBot }>(
    'POST',
    `/api/factory/floors/${encodeURIComponent(floorId)}/bots`,
    { role, ...(name ? { name } : {}) },
  )
