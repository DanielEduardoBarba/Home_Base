/**
 * Display helpers for Factory progress, settings, ledger, and sign-off.
 * Percent and ETA come from the server. These functions format that payload.
 */
import { etaLabel, FACTORY_STAGES, type FactoryEta } from './factoryView'

export { etaLabel }

export const RESTRICTED_SETTING_KEYS = [
  'spendWithoutAsking',
  'newPaidAccounts',
  'autoMergeDevelopmentMain',
  'autoStoreSubmit',
] as const

/** Phase 1: these four cannot be turned on. */
export const PHASE1_LOCKED_OFF = [
  'autoMergeDevelopmentMain',
  'autoStoreSubmit',
  'spendWithoutAsking',
  'newPaidAccounts',
] as const

export const PHASE1_LIMIT_NOTE = "Needs Dan's approval per action (phase 1 limit)"

export function phase1LimitLocked(key: string): boolean {
  return (PHASE1_LOCKED_OFF as readonly string[]).includes(key)
}

export type SettingGroup = 'Autonomy' | 'Accounts and secrets' | 'Merge and release' | 'Approvals'

export type SettingRow = {
  key: string
  group: SettingGroup
  label: string
  risk: string
}

export const SETTING_ROWS: SettingRow[] = [
  {
    key: 'autoCreateBots',
    group: 'Autonomy',
    label: 'Auto-create bots',
    risk: 'On: the Floor may add Factory Bots up to the cap of 12.',
  },
  {
    key: 'spendWithoutAsking',
    group: 'Autonomy',
    label: 'Spend without asking',
    risk: 'On: the Floor may spend without a new ask. Restricted on a DevCon1 Floor.',
  },
  {
    key: 'autoRollback',
    group: 'Autonomy',
    label: 'Auto rollback',
    risk: 'On: a failed release may roll back without a new ask.',
  },
  {
    key: 'assetsViaChatGpt',
    group: 'Autonomy',
    label: 'Assets via ChatGPT',
    risk: 'On: asset generation may go through ChatGPT.',
  },
  {
    key: 'mailerEscalations',
    group: 'Autonomy',
    label: 'Mailer escalations',
    risk: 'On: escalations may send mail.',
  },
  {
    key: 'createSecrets',
    group: 'Accounts and secrets',
    label: 'Create secrets',
    risk: 'On: secret creation is allowed. On a DevCon1 Floor, test and staging only.',
  },
  {
    key: 'vaultAccountLookup',
    group: 'Accounts and secrets',
    label: 'Vault account lookup',
    risk: 'On: vault lookup is allowed for free and test accounts only.',
  },
  {
    key: 'browserAccountCreation',
    group: 'Accounts and secrets',
    label: 'Browser account creation',
    risk: 'On: browser account creation is allowed for free and test accounts only.',
  },
  {
    key: 'setupCredentials',
    group: 'Accounts and secrets',
    label: 'Credential setup',
    risk: 'On: bundle IDs and webhooks may be set up. On a DevCon1 Floor, test and staging only.',
  },
  {
    key: 'newPaidAccounts',
    group: 'Accounts and secrets',
    label: 'New paid accounts',
    risk: 'On: new paid accounts may be created. Restricted on a DevCon1 Floor.',
  },
  {
    key: 'autoMergeDevelopmentGrok',
    group: 'Merge and release',
    label: 'Auto-merge development_grok',
    risk: 'On: merges to development_grok may proceed without a new ask.',
  },
  {
    key: 'autoDeployTest',
    group: 'Merge and release',
    label: 'Test deploy / OTA',
    risk: 'On: test and staging deploys may proceed. Production deploys keep their existing gates.',
  },
  {
    key: 'autoMergeDevelopmentMain',
    group: 'Merge and release',
    label: 'Auto-merge development / main',
    risk: 'On: merges to development or main may proceed without a new ask. Restricted on a DevCon1 Floor.',
  },
  {
    key: 'autoStoreSubmit',
    group: 'Merge and release',
    label: 'Auto store submit',
    risk: 'On: store submit may proceed without a new ask. Restricted on a DevCon1 Floor.',
  },
  {
    key: 'phase4Enabled',
    group: 'Merge and release',
    label: 'Release plan',
    risk: 'Off until a human turns it on. Records a dry-run plan for development_grok. Nothing is pushed, tagged, or deployed.',
  },
  {
    key: 'auditorEnabled',
    group: 'Approvals',
    label: 'Auditor',
    risk: 'On: the Floor Auditor checks claims against raw evidence. Off: claims are not audited.',
  },
  {
    key: 'diamond1Required',
    group: 'Approvals',
    label: 'Diamond 1 required',
    risk: 'On: Diamond 1 approval is required before that stage clears.',
  },
  {
    key: 'diamond2Required',
    group: 'Approvals',
    label: 'Diamond 2 required',
    risk: 'On: Diamond 2 approval is required. Turning this off on a DevCon1 Floor is restricted.',
  },
  {
    key: 'finalProvingEnabled',
    group: 'Approvals',
    label: 'Final proving',
    risk: 'Off until a human turns it on. Starts the last acceptance run for this Floor.',
  },
  {
    key: 'changeLanesEnabled',
    group: 'Approvals',
    label: 'Change lanes',
    risk: 'Off until a human turns it on. Records an add, change, or remove after the lock.',
  },
  {
    key: 'externalOperator',
    group: 'Approvals',
    label: 'External operator',
    risk: 'On: stages are worked outside Home Base. Start and advance do not launch Cursor jobs. The operator submits evidence over MCP.',
  },
  {
    key: 'qaAttestedVerify',
    group: 'Approvals',
    label: 'QA-attested verification',
    risk: 'On: a QA verifier whose id differs from the producer may attest an item. Off: verification stays human-only. Bots never self-verify.',
  },
]

export function scopeChip(key: string, floorIsDevcon1: boolean): string | null {
  if (key === 'vaultAccountLookup' || key === 'browserAccountCreation') {
    return 'free/test accounts only'
  }
  if (
    floorIsDevcon1 &&
    (key === 'createSecrets' || key === 'setupCredentials' || key === 'autoDeployTest')
  ) {
    return 'test/staging only'
  }
  return null
}

export function settingChangeNeedsHold(
  floorIsDevcon1: boolean,
  key: string,
  next: boolean,
): boolean {
  if (!floorIsDevcon1) return false
  if ((RESTRICTED_SETTING_KEYS as readonly string[]).includes(key)) return true
  if (key === 'diamond2Required' && next === false) return true
  return false
}

export function devcon1FlagChange(
  instanceLocked: boolean,
  next: boolean,
): { ok: true; isDevcon1: boolean } | { ok: false; error: string } {
  if (instanceLocked && next === false) {
    return { ok: false, error: 'DevCon1 Floor stays on for this Home Base' }
  }
  return { ok: true, isDevcon1: next }
}

export function settingsPatchBody(input: {
  key: string
  value: unknown
  confirmRestricted?: boolean
  confirmAutoMergeDevelopmentGrok?: boolean
}): Record<string, unknown> {
  const confirm = input.confirmRestricted === true ? { confirmRestricted: true } : {}
  const merge =
    input.confirmAutoMergeDevelopmentGrok === true ? { confirmAutoMergeDevelopmentGrok: true } : {}
  if (input.key === 'isDevcon1') {
    return { isDevcon1: input.value === true, ...confirm, ...merge }
  }
  return { settings: { [input.key]: input.value }, ...confirm, ...merge }
}

export function numberSettingValue(
  key: 'auditorRetries' | 'recursiveMaxRounds',
  raw: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (!/^-?\d+$/.test(raw.trim())) return { ok: false, error: 'Enter a whole number' }
  const n = Number(raw)
  if (key === 'auditorRetries' && (n < 0 || n > 10)) {
    return { ok: false, error: 'auditorRetries is 0–10' }
  }
  if (key === 'recursiveMaxRounds' && (n < 1 || n > 20)) {
    return { ok: false, error: 'recursiveMaxRounds is 1–20' }
  }
  return { ok: true, value: n }
}

/** Header percent is the stored server figure. Claims are not an input. */
export function formatStoredPercent(percent: number): string {
  if (!Number.isFinite(percent)) return '0%'
  return `${Math.round(percent * 10) / 10}%`
}

export function displayedPercent(serverPercent: number): number {
  return Number.isFinite(serverPercent) ? serverPercent : 0
}

export type DropView = {
  stage?: string
  reason?: string
  delta?: number
}

export function latestDropBanner(
  drops: DropView[] | null | undefined,
): { text: string; reason: string; stage: string } | null {
  if (!drops?.length) return null
  const drop = drops[drops.length - 1]
  if (!drop) return null
  const reason = String(drop.reason || '').trim()
  if (!reason) return null
  const stage = String(drop.stage || '')
  return {
    reason,
    stage,
    text: `Progress dropped${stage ? ` on ${stage}` : ''}: ${reason}`,
  }
}

export function spendCapDisplay(
  cap: { value?: number; unit?: string; period?: string } | null | undefined,
  spendTokens: number,
): { text: string; over: boolean; blocksFloor: false; refusesWrite: false } | null {
  if (!cap || typeof cap.value !== 'number' || !Number.isFinite(cap.value)) return null
  const unit = cap.unit ? ` ${cap.unit}` : ''
  const period = cap.period ? ` / ${cap.period}` : ''
  return {
    text: `Spend cap ${cap.value}${unit}${period} (display only)`,
    over: Number.isFinite(spendTokens) && spendTokens > cap.value,
    blocksFloor: false,
    refusesWrite: false,
  }
}

export function settingsSurface(widthPx: number): 'sheet' | 'popover' {
  return widthPx >= 1280 ? 'popover' : 'sheet'
}

export function stageStatusLabel(status: string): string {
  if (status === 'done') return 'done'
  if (status === 'in_progress') return 'in progress'
  return 'not started'
}

/** Item ratio stays the server percent. A done stage with no criteria is not "0% · done". */
export function stageProgressDetail(stage: {
  percent: number
  status: string
  itemWeight: number
}): string {
  const status = stageStatusLabel(stage.status)
  if (stage.itemWeight > 0) {
    return `${formatStoredPercent(stage.percent)} of criteria · ${status}`
  }
  if (stage.status === 'done') return 'Done · no criteria on this stage'
  return `${status} · no criteria yet`
}

const LEDGER_KIND_LABELS: Record<string, string> = {
  floor_created: 'Floor created',
  floor_archived: 'Floor archived',
  floor_restored: 'Floor restored',
  setting_changed: 'Setting changed',
  bot_added: 'Bot added',
  claim: 'Claim',
  signoff: 'Sign-off',
  items_registered: 'Criteria registered',
  item_verified: 'Criterion verified',
  item_failed: 'Criterion failed',
  item_reopened: 'Criterion reopened',
  note: 'Note',
  spot_check: 'Spot check',
  escalation: 'Escalation',
  merge: 'Merge',
  deploy: 'Deploy',
  secret_ref: 'Secret reference',
  owner_approval: 'Owner approval',
  verifier_registered: 'Verifier registered',
}

export const LEDGER_FILTER_KINDS = [
  'floor_created',
  'floor_archived',
  'floor_restored',
  'setting_changed',
  'bot_added',
  'claim',
  'signoff',
  'items_registered',
  'item_verified',
  'item_failed',
  'item_reopened',
  'note',
  'escalation',
  'merge',
  'owner_approval',
  'verifier_registered',
] as const

export function ledgerKindLabel(kind: string): string {
  return LEDGER_KIND_LABELS[kind] || String(kind || 'Entry').replace(/_/g, ' ')
}

const FAIL_NOTE_KINDS = new Set(['item_failed', 'item_reopened'])

/**
 * A fail or reopen stores the reason on the item row and again on the sign-off.
 * Both rows stay. The reason text is shown on the item row only, unless the
 * sign-off is on screen by itself.
 */
export function ledgerShowsNote(
  entries: Array<{ kind: string; evidenceNote?: string; claim?: string }>,
  index: number,
): boolean {
  const entry = entries[index]
  if (!entry) return false
  const note = String(entry.evidenceNote || entry.claim || '').trim()
  if (!note) return false
  if (entry.kind !== 'signoff') return true
  for (const other of [entries[index - 1], entries[index + 1]]) {
    if (!other || !FAIL_NOTE_KINDS.has(other.kind)) continue
    const otherNote = String(other.evidenceNote || other.claim || '').trim()
    if (otherNote === note) return false
  }
  return true
}

/** Clock time for a ledger row. Not an ETA. */
export function ledgerTimeLabel(ts: number): string {
  if (!Number.isFinite(ts)) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

export function claimCaption(text: string | null | undefined): string {
  const claim = String(text || '').trim()
  if (!claim) return 'No claim yet'
  return `Claim, not a fact: ${claim}`
}

export function sparklinePoints(history: Array<{ percent: number }> | null | undefined): string | null {
  if (!history?.length) return null
  const yOf = (percent: number) => {
    const clamped = Math.max(0, Math.min(100, percent))
    return 100 - clamped
  }
  if (history.length === 1) {
    const y = yOf(history[0]!.percent)
    return `0,${y} 100,${y}`
  }
  return history
    .map((point, i) => {
      const x = (i / (history.length - 1)) * 100
      return `${x},${yOf(point.percent)}`
    })
    .join(' ')
}

export type LedgerRowInput = {
  actor: { type: string; id: string; role?: string }
  ts: number
  kind: string
  stage?: string
  evidence?: Array<{ type: string; ref: string; kind?: string }>
  evidenceNote?: string
  claim?: string
}

export function ledgerRowView(entry: LedgerRowInput): {
  actor: string
  time: string
  evidence: string[]
  kind: string
  stage: string
  note: string
} {
  const id = entry.actor.id ? ` ${entry.actor.id}` : ''
  const role = entry.actor.role ? ` (${entry.actor.role})` : ''
  const evidence = (entry.evidence || [])
    .filter((ev) => String(ev.ref || '').trim())
    .map((ev) => (ev.kind ? `${ev.type}:${ev.kind}:${ev.ref}` : `${ev.type}:${ev.ref}`))
  const note = String(entry.evidenceNote || entry.claim || '').trim()
  return {
    actor: `${entry.actor.type}${id}${role}`,
    time: new Date(entry.ts).toISOString(),
    evidence,
    kind: entry.kind,
    stage: entry.stage || '',
    note,
  }
}

export type FocusBot = { id: string; name: string; role: string }
export type FocusEntry = {
  kind: string
  actor: { id: string; type: string }
  claim?: string
  ts: number
}

export function developmentFocus<T extends FocusBot>(
  team: T[],
  entries: FocusEntry[],
): Array<T & { caption: string }> {
  return team.map((bot) => {
    const claims = entries.filter((e) => e.kind === 'claim' && e.actor.id === bot.id)
    const last = claims[claims.length - 1]
    return { ...bot, caption: claimCaption(last?.claim) }
  })
}

export type SignoffDraft = {
  stage: string
  itemId: string
  role: string
  verdict: string
  reportRef: string
  reason: string
}

export type SignoffBody = {
  stage: string
  role: 'qa' | 'ops'
  verdict: 'pass' | 'fail' | 'reopen'
  evidence: Array<{ type: 'report'; kind: 'qa_report' | 'ops_report'; ref: string }>
  evidenceNote: string
  itemId?: string
  reason?: string
}

export function buildSignoffBody(
  draft: SignoffDraft,
): { ok: true; body: SignoffBody } | { ok: false; error: string } {
  if (draft.role !== 'qa' && draft.role !== 'ops') {
    return { ok: false, error: 'Role must be QA or Ops. A bot cannot sign.' }
  }
  if (draft.verdict !== 'pass' && draft.verdict !== 'fail' && draft.verdict !== 'reopen') {
    return { ok: false, error: 'Verdict must be pass, fail, or reopen' }
  }
  const ref = draft.reportRef.trim()
  if (!ref) return { ok: false, error: 'A QA or Ops report is required' }
  if (!FACTORY_STAGES.includes(draft.stage as (typeof FACTORY_STAGES)[number])) {
    return { ok: false, error: 'Stage is required' }
  }
  if ((draft.verdict === 'fail' || draft.verdict === 'reopen') && !draft.reason.trim()) {
    return { ok: false, error: 'A reason is required for fail or reopen' }
  }
  if ((draft.verdict === 'fail' || draft.verdict === 'reopen') && !draft.itemId.trim()) {
    return { ok: false, error: 'An item is required for fail or reopen' }
  }
  const kind = draft.role === 'ops' ? 'ops_report' : 'qa_report'
  const reason = draft.reason.trim()
  const body: SignoffBody = {
    stage: draft.stage,
    role: draft.role,
    verdict: draft.verdict,
    evidence: [{ type: 'report', kind, ref }],
    evidenceNote: reason || `${draft.role} ${draft.verdict}`,
  }
  if (draft.itemId.trim()) body.itemId = draft.itemId.trim()
  if (draft.verdict === 'fail' || draft.verdict === 'reopen') body.reason = reason
  return { ok: true, body }
}

export function laterSlots(): Array<{ id: string; label: string; state: 'Not started' }> {
  return [
    { id: 'feature-bars', label: 'Feature bar graph', state: 'Not started' },
    { id: 'screen-match', label: 'Screen-match thumbnails', state: 'Not started' },
  ]
}

export function etaIsRange(eta: FactoryEta | null | undefined): boolean {
  const label = etaLabel(eta)
  return (
    label === 'unknown' ||
    label === 'under one day' ||
    /^\d+(?:\.\d+)?–\d+(?:\.\d+)? days · (low|medium|high)$/.test(label)
  )
}
