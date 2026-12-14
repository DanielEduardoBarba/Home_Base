import type { CursorModel, ModelParamValue, ModelParameterDefinition } from './types'

/** Per-model SDK params (effort / fast / context) — Cursor-style. Bump suffix when defaults change. */
export const MODEL_PARAMS_STORAGE_KEY = 'hb-cursor-model-params-v2'

export function readStoredModelParams(): Record<string, ModelParamValue[]> {
  try {
    const raw = localStorage.getItem(MODEL_PARAMS_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, ModelParamValue[]> = {}
    for (const [mid, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue
      const params = list
        .map((p) => {
          if (!p || typeof p !== 'object') return null
          const o = p as { id?: unknown; value?: unknown }
          const id = String(o.id || '').trim()
          const value = String(o.value ?? '').trim()
          return id && value ? { id, value } : null
        })
        .filter((p): p is ModelParamValue => !!p)
      if (params.length) out[mid] = params
    }
    return out
  } catch {
    return {}
  }
}

export function writeStoredModelParams(map: Record<string, ModelParamValue[]>) {
  try {
    localStorage.setItem(MODEL_PARAMS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

/** Parse catalog size strings like 256k / 1m into a comparable token count. */
export function parseContextTokens(value: string): number {
  const s = String(value || '')
    .trim()
    .toLowerCase()
  const m = /^(\d+(?:\.\d+)?)\s*(k|m|b)?$/.exec(s)
  if (!m) return Number.POSITIVE_INFINITY
  const n = Number(m[1])
  if (!Number.isFinite(n)) return Number.POSITIVE_INFINITY
  const unit = m[2]
  if (unit === 'k') return n * 1_000
  if (unit === 'm') return n * 1_000_000
  if (unit === 'b') return n * 1_000_000_000
  return n
}

export function isContextParamId(id: string): boolean {
  const x = id.toLowerCase()
  return x === 'context' || x === 'context_window' || x === 'contextwindow'
}

export function isFastParamId(id: string): boolean {
  return id.toLowerCase() === 'fast'
}

export function isEffortParamId(id: string): boolean {
  const x = id.toLowerCase()
  return (
    x === 'effort' ||
    x === 'reasoning_effort' ||
    x === 'reasoning' ||
    x === 'thinking'
  )
}

export function paramLabel(def: ModelParameterDefinition): string {
  if (def.displayName?.trim()) return def.displayName.trim()
  const id = def.id.toLowerCase()
  if (isFastParamId(id)) return 'Fast'
  if (isEffortParamId(id)) return 'Effort'
  if (isContextParamId(id)) return 'Context'
  return def.id
}

export function isToggleParam(def: ModelParameterDefinition): boolean {
  const vals = def.values.map((v) => v.value.toLowerCase())
  if (vals.length !== 2) return false
  const set = new Set(vals)
  return (
    (set.has('true') && set.has('false')) ||
    (set.has('on') && set.has('off')) ||
    (set.has('1') && set.has('0'))
  )
}

export function toggleOnValue(def: ModelParameterDefinition): string {
  const hit = def.values.find((v) => ['true', 'on', '1'].includes(v.value.toLowerCase()))
  return hit?.value || def.values[0]?.value || 'true'
}

export function toggleOffValue(def: ModelParameterDefinition): string {
  const hit = def.values.find((v) => ['false', 'off', '0'].includes(v.value.toLowerCase()))
  return hit?.value || def.values[1]?.value || def.values[0]?.value || 'false'
}

function minimumContextValue(def: ModelParameterDefinition): string | undefined {
  let best: string | undefined
  let bestN = Number.POSITIVE_INFINITY
  for (const v of def.values) {
    const n = parseContextTokens(v.value)
    if (n < bestN) {
      bestN = n
      best = v.value
    }
  }
  return best || def.values[0]?.value
}

/**
 * Home Base chat defaults (agent Work/Home chats):
 * - Context → smallest window the catalog lists for that model
 * - Fast → off
 * - Effort / reasoning / thinking → Cursor SDK `isDefault` variant (Grok Build / Cursor default)
 */
export function defaultParamsForModel(m: CursorModel | undefined): ModelParamValue[] {
  if (!m?.parameters?.length) return []
  const catalogDefault = m.variants?.find((v) => v.isDefault) || m.variants?.[0]
  const fromVariant = new Map(
    (catalogDefault?.params || []).map((p) => [p.id, p.value] as const),
  )
  const out: ModelParamValue[] = []
  for (const def of m.parameters) {
    if (!def?.id || !def.values?.length) continue
    if (isContextParamId(def.id)) {
      const min = minimumContextValue(def)
      if (min) out.push({ id: def.id, value: min })
      continue
    }
    if (isFastParamId(def.id)) {
      out.push({ id: def.id, value: toggleOffValue(def) })
      continue
    }
    const fromCat = fromVariant.get(def.id)
    if (fromCat && def.values.some((v) => v.value === fromCat)) {
      out.push({ id: def.id, value: fromCat })
    } else if (def.values[0]?.value) {
      out.push({ id: def.id, value: def.values[0].value })
    }
  }
  return out
}

export function paramHint(def: ModelParameterDefinition): string | undefined {
  if (isFastParamId(def.id)) return 'Faster responses (higher usage rate). Default off.'
  if (isContextParamId(def.id)) return 'Smallest context window for this model by default.'
  if (isEffortParamId(def.id)) return 'Matches Cursor / Grok Build default for this model.'
  return undefined
}
