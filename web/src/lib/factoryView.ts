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

export function filterFactoryTargets<T extends { id?: string; name?: string }>(rows: T[]): T[] {
  return rows.filter((row) => !isHomeBaseTargetRow(row))
}

export function stageLabel(stage: string): string {
  const idx = FACTORY_STAGES.indexOf(stage as (typeof FACTORY_STAGES)[number])
  const n = idx >= 0 ? idx + 1 : 0
  const name = String(stage || 'stage').toUpperCase()
  return `${name} (${n} of 11)`
}

/** Day range and a confidence word. Never a calendar date. */
export function etaLabel(eta: FactoryEta | null | undefined): string {
  if (!eta || ('range' in eta && eta.range === null) || eta.confidence === 'unknown') {
    return 'unknown'
  }
  if ('minDays' in eta && 'maxDays' in eta) {
    return `${eta.minDays}–${eta.maxDays} days · ${eta.confidence}`
  }
  return 'unknown'
}
