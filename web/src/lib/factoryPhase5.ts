/**
 * Display helpers for final proving and change lanes.
 * The server decides pass or gap. These functions only format that payload.
 */

export type Phase5Screen = {
  screenId: string
  similarity: number
  differences?: string[]
  pass?: boolean
}

export type Phase5Run = {
  id: string
  status: string
  pass: boolean
  passBar?: number
  visionJudge?: boolean
  gaps?: string[]
  screens?: Phase5Screen[]
  report?: {
    coverage?: Array<{ criterionId: string; proven: boolean }>
    diamond2?: { status?: string; humanOnly?: boolean }
  } | null
  journeys?: Array<{ id: string; name: string; status: string }>
}

export type Phase5Lane = {
  id: string
  title: string
  kind: string
  status: string
  diamond?: string
  branchName?: string
  queuedBehind?: string
  specVersion?: number
}

export function phase5Visible(settings: Record<string, unknown> | null | undefined): boolean {
  return settings?.finalProvingEnabled === true || settings?.changeLanesEnabled === true
}

export function screenLine(screen: Phase5Screen): string {
  const pct = Math.round(Number(screen.similarity) * 100)
  const diffs = (screen.differences || []).map((item) => item.trim()).filter(Boolean)
  const extra = diffs.length ? ` (${diffs.join(', ')})` : ''
  return `${screen.screenId} ${Number.isFinite(pct) ? pct : 0}%${extra}`
}

export function gapSummary(gaps: string[] | null | undefined): string {
  const list = (gaps || []).map((gap) => gap.trim()).filter(Boolean)
  if (list.length === 0) return 'No gaps.'
  return list.join('\n')
}

export function coverageSummary(run: Phase5Run): string {
  const rows = run.report?.coverage || []
  if (rows.length === 0) return 'No coverage yet.'
  const proven = rows.filter((row) => row.proven).length
  return `${proven} of ${rows.length} criteria evidenced`
}
