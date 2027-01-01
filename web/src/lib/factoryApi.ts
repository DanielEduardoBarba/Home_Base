/**
 * Same-origin Factory API. Session cookie + CSRF, no host or port.
 */
import { getCsrfToken } from './auth'
import type { FactoryEta } from './factoryView'
import type { BotPresenceForm } from './types'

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
  spend?: { tokens: number; turns: number }
  /** What Dan wants to see at the end (operator text, shown back as data). */
  wantToSee?: string
  paused?: { at: number; by?: { type: string; id: string } } | null
  /** Floor bots, on the list response only. */
  team?: FactoryTeamBot[]
  /** Registered project this Floor builds in. */
  workspaceProjectId?: string
  ownerApproval?: FactoryOwnerApproval | null
}

export type FactoryPresetName = 'careful' | 'balanced' | 'fast'

export type FactoryPreset = {
  name: FactoryPresetName
  label: string
  description: string
  values: Record<string, unknown>
}

/** A decision waiting on a human. Approving goes through the existing gate / sign-off routes. */
export type FactoryPendingGate = {
  kind: 'dan_gate' | 'signoff' | 'usage'
  gate: string
  stage: string
  asks: string
  expiresAt: number | null
  expiryNote: string
}

export type FactoryOwnerApproval = {
  id: string
  floorId: string
  projectId: string
  stage: string
  gate: 'spec'
  status: 'pending' | 'approved' | 'rejected'
  createdAt: number
  decidedAt?: number
  decidedBy?: string
  decision?: 'approve' | 'reject'
  note?: string
  requester?: string
}

export type FactoryOwnerApprovalDetail = {
  request: FactoryOwnerApproval
  stage: string
  floorId: string
  requester: string
  sha: string
  shaSource?: 'request' | 'spec_gate' | 'workspace_head'
  specPath: string
  spec: string
}

export type CursorApprovalCard = {
  id: string
  kind: string
  tool: string
  detail: string
  specFloor?: string
  requestId?: string
}

export type FactorySettingChange = { key: string; old: unknown; new: unknown }

export type FactoryTeamBot = {
  id: string
  name: string
  role: string
  hidden?: boolean
  /** Short initials or glyph, as on the Bots list. */
  avatar?: string
  color?: string
  form?: BotPresenceForm
  /** Human Floor page: BotChatPanel wiring. Absent on the list and on MCP list. */
  projectId?: string
  primaryChatId?: string
  model?: string
  chatMode?: string
}

export type FactoryDrop = {
  entryId: string
  ts: number
  stage: string
  itemId?: string
  delta: number
  reason: string
}

export type FactoryProgressItem = {
  id: string
  stage: string
  label: string
  weight: number
  status: 'open' | 'verified' | 'failed'
}

export type FactoryStageProgress = {
  stage: string
  planWeight: number
  itemWeight: number
  percent: number
  status: 'not_started' | 'in_progress' | 'done'
  signoff: { actorId: string; ts: number; role: string } | null
}

export type FactoryProgress = {
  percentVerified: number
  verifiedWeight?: number
  totalWeight?: number
  eta: FactoryEta
  drops?: FactoryDrop[]
  items?: FactoryProgressItem[]
  stages?: FactoryStageProgress[]
  history?: Array<{ seq: number; ts: number; percent: number }>
}

export type FactorySettings = Record<string, unknown>

export type FactoryLedgerEntry = {
  id: string
  seq: number
  ts: number
  kind: string
  stage?: string
  actor: { type: string; id: string; role?: string }
  evidence: Array<{ type: string; ref: string; kind?: string }>
  evidenceNote?: string
  claim?: string
}

/** Where the Floor's current step stands, as the server sees it. */
export type FactoryWork = {
  state: 'no_workspace' | 'ready' | 'running' | 'failed' | 'waiting_you' | 'done'
  stage: string
  jobId?: string
  /** Workspace project the step job runs in. */
  projectId?: string
  /** Cursor chat the step job writes to. */
  chatId?: string
  startedAt?: number
  finishedAt?: number
  error?: string
  note?: string
}

export type FactoryFloorDetail = {
  work?: FactoryWork
  floor: FactoryFloor & { settings?: FactorySettings }
  team: FactoryTeamBot[]
  spend: { tokens: number; turns: number }
  jobUsage?: {
    inputTokens: number
    outputTokens: number
    totalTokens: number
    complete: boolean
    bySource?: {
      cursor: number
      grok: number
      other: number
      unknown: number
    }
    /** Pending producer lanes are "no data source yet" at 0 instead of a silent 0. */
    bySourceDisplay?: {
      cursor: number | string
      grok: number | string
      other: number | string
      unknown: number | string
    }
    byDay?: Array<Record<string, unknown>>
    jobs: Array<Record<string, unknown>>
    overCap: Array<{ id: string; totalTokens: number }>
  }
  codeQuality?: { status: 'pass' | 'needs_you'; reasons: string[] }
  spendCap: FactorySpendCap
  /** Dan's per-Floor usage pause override (web UI only). */
  usageOverride?: boolean
  /** When false, start is not usage-gated — hide/disable the override button. */
  usageStartGated?: boolean
  blocked: boolean
  needsYou?: boolean
  needsYouMessage?: string | null
  progress: FactoryProgress
  /** Paused: nothing runs on this Floor until a human resumes it. */
  paused?: boolean
  pendingGates?: FactoryPendingGate[]
  ownerApproval?: FactoryOwnerApproval | null
  preset?: FactoryPresetName | 'custom'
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
  spendCap?: { value: number }
  wantToSee?: string
}) => call<{ floor: FactoryFloor; manager: FactoryTeamBot | null }>('POST', '/api/factory/floors', body)

/** Human-only. While paused nothing runs on the Floor, including direct messages to its bots. */
export const pauseFactoryFloor = (id: string) =>
  call<{ floor: FactoryFloor; paused: true }>('POST', `/api/factory/floors/${encodeURIComponent(id)}/pause`, {})

export const resumeFactoryFloor = (id: string) =>
  call<{ floor: FactoryFloor; paused: false }>('POST', `/api/factory/floors/${encodeURIComponent(id)}/resume`, {})

/** Human-only. The server only accepts preset keys; anything else is a 400. */
export const applyFactoryPreset = (
  id: string,
  body: { preset?: FactoryPresetName; model?: string; settings?: Record<string, unknown> },
) =>
  call<{ floor: FactoryFloor; changes: FactorySettingChange[]; preset: FactoryPresetName | 'custom' }>(
    'POST',
    `/api/factory/floors/${encodeURIComponent(id)}/preset`,
    body,
  )

export const registerFactoryItems = (id: string, stage: string, label: string) =>
  call<{ items: FactoryProgressItem[] }>(
    'POST',
    `/api/factory/floors/${encodeURIComponent(id)}/items`,
    { stage, items: [{ label, weight: 1 }] },
  )

export const fetchFactoryFloor = (id: string) =>
  call<FactoryFloorDetail>('GET', `/api/factory/floors/${encodeURIComponent(id)}`)

export const fetchOwnerApprovals = (status?: FactoryOwnerApproval['status']) =>
  call<{ requests: FactoryOwnerApproval[] }>(
    'GET',
    `/api/factory/owner-approvals${status ? `?status=${encodeURIComponent(status)}` : ''}`,
  )

export const fetchOwnerApprovalDetail = (id: string, sha?: string) =>
  call<FactoryOwnerApprovalDetail>(
    'GET',
    `/api/factory/owner-approvals/${encodeURIComponent(id)}${sha ? `?sha=${encodeURIComponent(sha)}` : ''}`,
  )

export const fetchCursorApprovals = () =>
  call<{ pending: CursorApprovalCard[] }>('GET', '/api/cursor/approvals')

export const decideOwnerApproval = (
  id: string,
  decision: 'approve' | 'reject',
  note?: string,
  sha?: string,
) =>
  call<{ request: FactoryOwnerApproval; advanced: boolean; idempotent: boolean }>(
    'POST',
    `/api/factory/owner-approvals/${encodeURIComponent(id)}/decide`,
    { decision, ...(note ? { note } : {}), ...(sha ? { sha } : {}) },
  )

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

export const fetchFactorySettings = (id: string) =>
  call<{
    floorId: string
    isDevcon1: boolean
    isDevcon1Instance: boolean
    settings: FactorySettings
    spendCap: FactorySpendCap
    preset?: FactoryPresetName | 'custom'
    presets?: FactoryPreset[]
    presetKeys?: string[]
  }>('GET', `/api/factory/floors/${encodeURIComponent(id)}/settings`)

export const patchFactorySettings = (
  id: string,
  body: { settings?: Record<string, unknown>; isDevcon1?: boolean; confirmRestricted?: boolean },
) =>
  call<{ floor: FactoryFloor }>(
    'PATCH',
    `/api/factory/floors/${encodeURIComponent(id)}/settings`,
    body,
  )

export const fetchFactoryLedger = (
  id: string,
  query: { kind?: string; stage?: string; actor?: string; limit?: number } = {},
) => {
  const params = new URLSearchParams()
  if (query.kind) params.set('kind', query.kind)
  if (query.stage) params.set('stage', query.stage)
  if (query.actor) params.set('actor', query.actor)
  params.set('limit', String(query.limit ?? 200))
  return call<{ entries: FactoryLedgerEntry[] }>(
    'GET',
    `/api/factory/floors/${encodeURIComponent(id)}/ledger?${params.toString()}`,
  )
}

export const postFactorySignoff = (id: string, body: Record<string, unknown>) =>
  call<{ ok: true; entryId: string }>('POST', `/api/factory/floors/${encodeURIComponent(id)}/signoffs`, body)

/** Human-only Dan gate / usage override. MCP has no equivalent. UI source is dan. */
export const postFactoryDanGate = (id: string, gate: 'brief' | 'spec' | 'plan' | 'usage') =>
  call<{ ok: true; gate: string; floorId: string }>(
    'POST',
    `/api/factory/floors/${encodeURIComponent(id)}/dan-gates/${encodeURIComponent(gate)}`,
    { source: 'dan' },
  )

/** Dan-only usage pause line (default 40). Not settable via MCP. */
export type UsagePauseResponse =
  | { status: 'ok'; percent: number; default: number }
  | { status: 'UNKNOWN'; note: string; default: number; percent?: never }

export const fetchUsagePause = () => call<UsagePauseResponse>('GET', '/api/factory/usage-pause')

export const putUsagePause = (percent: number) =>
  call<{ status: 'ok'; percent: number; default: number }>(
    'PUT',
    '/api/factory/usage-pause',
    { percent },
  )

export const postFactoryFloorStart = (id: string) =>
  call<Record<string, unknown>>('POST', `/api/factory/floors/${encodeURIComponent(id)}/start`, {})

export const postFactoryFloorWorkspace = (id: string, projectId: string) =>
  call<Record<string, unknown>>('POST', `/api/factory/floors/${encodeURIComponent(id)}/workspace`, {
    projectId,
  })

export const postFactoryFloorAdvance = (id: string, body: { toStage?: string } = {}) =>
  call<Record<string, unknown>>(
    'POST',
    `/api/factory/floors/${encodeURIComponent(id)}/advance`,
    body,
  )

export const fetchCursorModels = () =>
  call<{ models?: Array<{ id: string; displayName?: string }> }>('GET', '/api/cursor/models')
