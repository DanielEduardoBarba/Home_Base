/**
 * Factory simple mode: plain-language status, the "Needs you" list, and what
 * the advanced screens must keep reachable. Pure helpers plus the mode hook.
 */
import { useCallback, useEffect, useState } from 'react'
import type {
  FactoryFloorDetail,
  FactoryLedgerEntry,
  FactoryPendingGate,
  FactoryProgress,
} from './factoryApi'
import { SETTING_ROWS, formatStoredPercent, type SettingGroup } from './factoryProgress'
import { etaLabel, stageCountLabel } from './factoryView'

export const FACTORY_MODE_KEY = 'hb-factory-mode'
export type FactoryMode = 'simple' | 'advanced'

export function readFactoryMode(storage?: Pick<Storage, 'getItem'> | null): FactoryMode {
  try {
    return storage?.getItem(FACTORY_MODE_KEY) === 'advanced' ? 'advanced' : 'simple'
  } catch {
    return 'simple'
  }
}

export function writeFactoryMode(mode: FactoryMode, storage?: Pick<Storage, 'setItem'> | null) {
  try {
    storage?.setItem(FACTORY_MODE_KEY, mode)
  } catch {
    /* private mode / quota: the toggle still works for this page */
  }
}

const MODE_EVENT = 'hb-factory-mode'

/** Simple by default (and on the server render); advanced is remembered per browser. */
export function useFactoryMode(forced?: FactoryMode): [FactoryMode, (next: FactoryMode) => void] {
  const [mode, setMode] = useState<FactoryMode>(forced ?? 'simple')
  useEffect(() => {
    if (forced) return
    const sync = () => setMode(readFactoryMode(window.localStorage))
    sync()
    window.addEventListener(MODE_EVENT, sync)
    return () => window.removeEventListener(MODE_EVENT, sync)
  }, [forced])
  const change = useCallback((next: FactoryMode) => {
    setMode(next)
    if (typeof window === 'undefined') return
    writeFactoryMode(next, window.localStorage)
    window.dispatchEvent(new Event(MODE_EVENT))
  }, [])
  return [forced ?? mode, change]
}

const STAGE_PLAIN: Record<string, string> = {
  feasibility: 'Checking the idea',
  spec1: 'Writing the spec',
  spec2: 'Refining the spec',
  diamond1: 'First review',
  plan: 'Planning the build',
  build: 'Building',
  qa: 'Testing',
  ui_judge: 'Reviewing the screens',
  release: 'Preparing the release',
  final_proving: 'Final checks',
  diamond2: 'Final review',
}

export function stagePlain(stage: string): string {
  return STAGE_PLAIN[stage] || String(stage || 'Stage')
}

const DAN_GATE_TITLES: Record<string, string> = {
  brief: 'Approve the brief',
  spec: 'Approve the spec',
  plan: 'Approve the plan',
}

export type NeedsYouAction = 'dan_gate' | 'signoff' | 'usage' | null

export type NeedsYouItem = {
  id: string
  title: string
  body: string
  note?: string
  action: NeedsYouAction
  gate?: string
}

function gateItem(gate: FactoryPendingGate): NeedsYouItem {
  if (gate.kind === 'dan_gate') {
    return {
      id: `dan_gate:${gate.gate}`,
      title: DAN_GATE_TITLES[gate.gate] || `Approve ${gate.gate}`,
      body: gate.asks,
      note: gate.expiryNote,
      action: 'dan_gate',
      gate: gate.gate,
    }
  }
  if (gate.kind === 'signoff') {
    return {
      id: `signoff:${gate.gate}`,
      title: gate.gate === 'diamond1' ? 'Sign off the first review' : 'Sign off the final review',
      body: gate.asks,
      note: gate.expiryNote,
      action: 'signoff',
      gate: gate.gate,
    }
  }
  return {
    id: 'usage',
    title: 'Usage is high',
    body: gate.asks,
    note: gate.expiryNote,
    action: 'usage',
    gate: 'usage',
  }
}

/** Don't ask Dan to approve a step whose work is not there to read yet. */
function notWrittenYet(detail: FactoryFloorDetail, gate: FactoryPendingGate): boolean {
  const state = detail.work?.state
  if (gate.kind === 'usage') return state === 'running'
  if (state === 'running' || state === 'failed') return true
  // The brief is Dan's own words, so it can be approved before anything runs.
  return state === 'ready' && detail.floor.stage !== 'feasibility'
}

/**
 * Everything waiting on a human, one card each. Approving still goes through
 * the gate and sign-off routes one at a time; there is no approve-all.
 */
export function needsYouItems(detail: FactoryFloorDetail): NeedsYouItem[] {
  const items: NeedsYouItem[] = []
  if (detail.needsYou) {
    items.push({
      id: 'ledger',
      title: 'The Floor record needs a look',
      body: detail.needsYouMessage || 'claims ledger damaged',
      action: null,
    })
  }
  if (detail.pendingGates) {
    const ownerSpec =
      detail.ownerApproval &&
      (detail.ownerApproval.status === 'pending' || detail.ownerApproval.status === 'rejected')
    items.push(
      ...detail.pendingGates
        .filter((g) => !notWrittenYet(detail, g))
        .filter((g) => !(ownerSpec && g.kind === 'dan_gate' && g.gate === 'spec'))
        .map(gateItem),
    )
  } else if (!detail.usageOverride && detail.usageStartGated !== false) {
    items.push({
      id: 'usage',
      title: 'Usage is high',
      body: 'Usage is at or over the pause line (or unknown). Allow this Floor to start anyway?',
      action: 'usage',
      gate: 'usage',
    })
  }
  if (detail.codeQuality?.status === 'needs_you') {
    items.push({
      id: 'code_quality',
      title: 'Code quality needs you',
      body: detail.codeQuality.reasons.slice(0, 2).join(' ') || 'A code-quality check failed.',
      note: 'Details are under Health & activity in Advanced.',
      action: null,
    })
  }
  return items
}

export type FloorStatus = {
  headline: string
  tone: 'ok' | 'warn' | 'danger' | 'mute'
  line: string
}

export function floorStatus(detail: FactoryFloorDetail, needs: number): FloorStatus {
  const { floor, progress } = detail
  const where = `${stagePlain(floor.stage)} (step ${stageCountLabel(floor.stage)})`
  const done = `${formatStoredPercent(progress?.percentVerified ?? 0)} verified`
  const eta = etaLabel(progress?.eta)
  const line = `${where} · ${done} · ETA ${eta}`
  if (floor.status === 'archived') return { headline: 'Archived', tone: 'mute', line }
  if (detail.paused) return { headline: 'Paused', tone: 'warn', line }
  if (detail.blocked) return { headline: 'Blocked', tone: 'danger', line }
  if (needs > 0) {
    return { headline: needs === 1 ? 'Waiting for you' : `Waiting for you (${needs})`, tone: 'warn', line }
  }
  switch (detail.work?.state) {
    case 'running':
    case undefined:
      return { headline: 'Working', tone: 'ok', line }
    case 'failed':
      return { headline: 'Stopped', tone: 'danger', line }
    case 'no_workspace':
      return { headline: 'Needs a project folder', tone: 'warn', line }
    case 'done':
      return { headline: 'Finished', tone: 'ok', line }
    default:
      return { headline: 'Not running', tone: 'mute', line }
  }
}

export type BuiltSoFar = {
  stagesDone: string[]
  verified: string[]
  verifiedCount: number
  merges: number
  deploys: number
}

export function builtSoFar(
  progress: FactoryProgress | undefined,
  entries: FactoryLedgerEntry[],
  limit = 6,
): BuiltSoFar {
  const stagesDone = (progress?.stages || [])
    .filter((s) => s.status === 'done')
    .map((s) => stagePlain(s.stage))
  const verifiedItems = (progress?.items || []).filter((i) => i.status === 'verified')
  return {
    stagesDone,
    verified: verifiedItems.slice(-limit).map((i) => i.label),
    verifiedCount: verifiedItems.length,
    merges: entries.filter((e) => e.kind === 'merge').length,
    deploys: entries.filter((e) => e.kind === 'deploy').length,
  }
}

const KIND_PLAIN: Record<string, string> = {
  floor_created: 'Floor created',
  floor_archived: 'Floor archived',
  floor_restored: 'Floor restored',
  setting_changed: 'Setting changed',
  bot_added: 'Bot added',
  claim: 'Claim',
  signoff: 'Sign-off',
  items_registered: 'Checks added',
  item_verified: 'Check verified',
  item_failed: 'Check failed',
  item_reopened: 'Check reopened',
  note: 'Note',
  spot_check: 'Spot check',
  escalation: 'Escalation',
  merge: 'Merge',
  deploy: 'Deploy',
}

export function latestActivity(entries: FactoryLedgerEntry[]): { label: string; ts: number } | null {
  let last: FactoryLedgerEntry | null = null
  for (const e of entries) if (!last || e.seq > last.seq) last = e
  if (!last) return null
  const kind = KIND_PLAIN[last.kind] || last.kind
  const text = (last.claim || last.evidenceNote || '').trim()
  return { label: text ? `${kind}: ${text}` : kind, ts: last.ts }
}

/** Advanced settings sections, in screen order, with the one line Dan reads first. */
export const ADVANCED_SECTIONS: Array<{ id: string; title: string; hint: string; group?: SettingGroup }> = [
  {
    id: 'floor-quality',
    title: 'Quality & speed',
    hint: 'Which model works each stage, how hard the reviews are, and the per-job token cap.',
  },
  {
    id: 'floor-permissions-0',
    title: 'What bots may do on their own',
    hint: 'Things the Floor may do without asking you first.',
    group: 'Autonomy',
  },
  {
    id: 'floor-permissions-1',
    title: 'Accounts & secrets',
    hint: 'Whether bots may create secrets, look up vault accounts, or open accounts.',
    group: 'Accounts and secrets',
  },
  {
    id: 'floor-permissions-2',
    title: 'Merge & release',
    hint: 'How far finished work may travel without you: merges, test deploys, store submits.',
    group: 'Merge and release',
  },
  {
    id: 'floor-permissions-3',
    title: 'Approvals & checks',
    hint: 'Which reviews and proofs must pass before the Floor moves on.',
    group: 'Approvals',
  },
  {
    id: 'floor-identity',
    title: 'Floor identity',
    hint: 'DevCon1 status and fixed limits. Some of these are read-only.',
  },
]

/** Keys edited in Quality & speed (beyond the toggle rows). */
export const QUALITY_KEYS = [
  'defaultModel',
  'stageModels',
  'auditorRetries',
  'recursiveMaxRounds',
  'maxTokensPerJob',
  'codeQualityEnabled',
] as const

/** Shown read-only under Floor identity. */
export const IDENTITY_READONLY_KEYS = [
  'environmentScope',
  'stageWeights',
  'phase5SpendCap',
  'phase5RunCap',
] as const

/** Every Floor setting key the advanced screen shows. A test checks this against the server list. */
export function advancedSettingKeys(): string[] {
  return [
    ...QUALITY_KEYS,
    ...SETTING_ROWS.map((r) => r.key),
    ...IDENTITY_READONLY_KEYS,
  ]
}

export function describeSettingValue(value: unknown): string {
  if (value === true) return 'on'
  if (value === false) return 'off'
  if (value == null || value === '') return 'not set'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

const KEY_PLAIN: Record<string, string> = {
  defaultModel: 'Model',
  auditorEnabled: 'Auditor',
  auditorRetries: 'Auditor retries',
  recursiveMaxRounds: 'Review rounds',
  codeQualityEnabled: 'Code-quality check',
  finalProvingEnabled: 'Final proving',
  maxTokensPerJob: 'Token cap per job',
  externalOperator: 'External operator',
  qaAttestedVerify: 'QA-attested verification',
}

export function settingKeyLabel(key: string): string {
  return KEY_PLAIN[key] || SETTING_ROWS.find((r) => r.key === key)?.label || key
}
