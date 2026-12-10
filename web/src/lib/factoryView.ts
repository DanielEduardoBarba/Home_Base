/**
 * Pure helpers for the Factory scene. The server owns percent and ETA.
 */

export const FACTORY_BOT_CAP = 12

export const FACTORY_STAGES = [
  'feasibility',
  'spec1',
  'spec2',
  'diamond1',
  'plan',
  'build',
  'qa',
  'ui_judge',
  'release',
  'final_proving',
  'diamond2',
] as const

export type EtaUnknown = { range: null; confidence: 'unknown' }
export type EtaRange = {
  minDays: number
  maxDays: number
  confidence: 'low' | 'medium' | 'high'
}
export type FactoryEta = EtaUnknown | EtaRange

export function devcon1SwitchLocked(isDevcon1Instance: boolean): boolean {
  return isDevcon1Instance === true
}

/** Body flag for create. A DevCon1 instance never sends false. */
export function devcon1CreateFlag(
  isDevcon1Instance: boolean,
  switchOn: boolean,
): { isDevcon1: true } | { isDevcon1: false } | Record<string, never> {
  if (isDevcon1Instance) return { isDevcon1: true }
  if (switchOn) return { isDevcon1: true }
  return { isDevcon1: false }
}

export function canAddFactoryBot(count: number): boolean {
  return Number.isFinite(count) && count < FACTORY_BOT_CAP
}

export function isHomeBaseTargetRow(row: { id?: string; name?: string }): boolean {
  const id = String(row.id || '').trim().toLowerCase()
  const name = String(row.name || '').trim().toLowerCase()
  if (id === 'homebase' || id === 'home_base') return true
  if (name === 'home base' || name === 'home_base' || name === 'homebase') return true
  return false
}

/** Floor Manager and Factory Bot workspaces are internal. They are not Floor targets. */
export function isInternalFactoryWorkspace(row: { id?: string; name?: string }): boolean {
  const id = String(row.id || '').trim().toLowerCase()
  const name = String(row.name || '').trim().toLowerCase()
  return id.startsWith('fm-') || id.startsWith('fx-') || name.startsWith('fm-') || name.startsWith('fx-')
}

export function filterFactoryTargets<T extends { id?: string; name?: string }>(rows: T[]): T[] {
  return rows.filter((row) => !isHomeBaseTargetRow(row) && !isInternalFactoryWorkspace(row))
}

export type FloorTargetRow = { id: string; name: string }

/**
 * Options for the New Floor target control.
 * The sign-in list is a cache. A workspace created after that fetch (Notes, while
 * My App is already registered) must not appear in the dropdown until the load
 * started when the dialog opens has finished. Until then the control stays hidden
 * so a non-empty cache is not treated as current.
 * `projects: null` means that load failed; fall back to the cache.
 */
export function floorTargetOptions(
  cached: FloorTargetRow[],
  load: { ready: boolean; projects: FloorTargetRow[] | null },
): { ready: boolean; rows: FloorTargetRow[] } {
  if (!load.ready) return { ready: false, rows: [] }
  const source = load.projects ?? cached
  return { ready: true, rows: filterFactoryTargets(source) }
}

const STAGE_TITLES: Record<string, string> = {
  feasibility: 'Feasibility',
  spec1: 'Spec 1',
  spec2: 'Spec 2',
  diamond1: 'Diamond 1',
  plan: 'Plan',
  build: 'Build',
  qa: 'QA',
  ui_judge: 'UI judge',
  release: 'Release',
  final_proving: 'Final proving',
  diamond2: 'Diamond 2',
}

export function stageTitle(stage: string): string {
  return STAGE_TITLES[stage] || String(stage || 'Stage')
}

export function stageCountLabel(stage: string): string {
  const idx = FACTORY_STAGES.indexOf(stage as (typeof FACTORY_STAGES)[number])
  const n = idx >= 0 ? idx + 1 : 0
  return `${n} of 11`
}

export function stageLabel(stage: string): string {
  const name = String(stage || 'stage').toUpperCase()
  return `${name} (${stageCountLabel(stage)})`
}

const ROLE_TITLES: Record<string, string> = {
  floor_manager: 'Floor Manager',
  feasibility: 'Feasibility',
  spec_writer: 'Spec writer',
  designer: 'Designer',
  planner: 'Planner',
  developer: 'Developer',
  qa_manager: 'QA manager',
  qa_tester: 'QA tester',
  code_quality: 'Code Quality',
  secrets: 'Secrets',
  release: 'Release',
  auditor: 'Auditor',
}

export const FACTORY_ADD_ROLES = [
  'feasibility',
  'spec_writer',
  'designer',
  'planner',
  'developer',
  'qa_manager',
  'qa_tester',
  'code_quality',
  'secrets',
  'release',
  'auditor',
] as const

const REPEATABLE_ROLES = new Set(['developer', 'qa_tester'])

/** Where Code Quality sits beside the existing roles. Not a second runner. */
export const FACTORY_FLOW = [
  { stage: 'spec1', roles: ['spec_writer', 'code_quality'] },
  { stage: 'plan', roles: ['planner', 'code_quality'] },
  { stage: 'build', roles: ['developer', 'qa_tester', 'code_quality'] },
  { stage: 'qa', roles: ['qa_manager', 'qa_tester', 'code_quality'] },
  { stage: 'release', roles: ['release', 'code_quality'] },
] as const

export function roleLabel(role: string): string {
  const key = String(role || '').trim()
  if (ROLE_TITLES[key]) return ROLE_TITLES[key]
  return key.replace(/_/g, ' ') || 'Bot'
}

/** True when the bot name already says the role, so the focus line should not repeat it. */
export function nameAlreadyHasRole(name: string, roleText: string): boolean {
  const bot = name.trim().toLowerCase()
  const role = roleText.trim().toLowerCase()
  if (!bot || !role) return false
  return bot.includes(role)
}

/** Roles still offered in the add-bot control. Developer and QA tester may repeat. */
export function addableFactoryRoles(taken: string[]): string[] {
  const used = new Set(taken.map((role) => String(role || '')))
  return FACTORY_ADD_ROLES.filter((role) => REPEATABLE_ROLES.has(role) || !used.has(role))
}

export function defaultsBlurb(isDevcon1: boolean, locked = false): string {
  if (locked) {
    return 'Locked on for this Home Base. Diamond 2 approval is required. Spend without asking, new paid accounts, auto-merge to development or main, and auto store submit stay off. Secrets, credential setup, and test deploys stay on test and staging only.'
  }
  if (isDevcon1) {
    return 'On: Diamond 2 approval is required. Spend without asking, new paid accounts, auto-merge to development or main, and auto store submit stay off. Secrets, credential setup, and test deploys stay on test and staging only.'
  }
  return 'Off: product defaults. The Floor may spend without asking, open paid accounts, and auto-merge to development or main. Diamond 2 approval stays off.'
}

/** Blank is no cap. A number is stored for display and never enforced. */
export function spendCapFromInput(
  raw: string,
): { ok: true; spendCap?: { value: number } } | { ok: false; error: string } {
  const text = raw.trim()
  if (!text) return { ok: true }
  if (!/^\d+(\.\d+)?$/.test(text)) {
    return { ok: false, error: 'Spend cap is a number, or leave it blank' }
  }
  const value = Number(text)
  if (!Number.isFinite(value) || value < 0) {
    return { ok: false, error: 'Spend cap is a number, or leave it blank' }
  }
  return { ok: true, spendCap: { value } }
}

/** Day range and a confidence word. Never a calendar date. */
export function etaLabel(eta: FactoryEta | null | undefined): string {
  if (!eta || ('range' in eta && eta.range === null) || eta.confidence === 'unknown') {
    return 'unknown'
  }
  if ('minDays' in eta && 'maxDays' in eta) {
    if (eta.minDays === 0 && eta.maxDays === 0) return 'under one day'
    if (eta.maxDays < 1) return 'under one day'
    return `${eta.minDays}–${eta.maxDays} days · ${eta.confidence}`
  }
  return 'unknown'
}
