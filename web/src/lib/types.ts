/** Top-level areas after login (dashboard / homework / access / agent / bots / vision / usage / contingency / settings / factory). */
export type AppArea =
  | 'home'
  | 'homework'
  | 'access'
  | 'agent'
  | 'bots'
  | 'vision'
  | 'usage'
  | 'contingency'
  | 'cloud-agents'
  | 'settings'
  | 'factory'

export type BotMemoryKind = 'preference' | 'rule' | 'fact' | 'work_log' | 'workstream' | 'entity'

export type BotMemoryItem = {
  id: string
  kind: BotMemoryKind
  text: string
  shared?: boolean
  createdAt: number
  updatedAt: number
  source?: string
}

export type BotSection = {
  id: string
  name: string
  order: number
}

/** Enforced per-bot flags (1.26 removed the never-enforced git/notify). */
export type BotSkills = {
  browser?: boolean
  vision?: boolean
}

export type BotChatMode = 'agent' | 'ask' | 'plan' | 'debug'

export type BotPresenceForm =
  | 'pill'
  | 'cloud'
  | 'drop'
  | 'circle'
  | 'hex'
  | 'diamond'
  | 'soft'
  | 'cluster'

export type BotProfile = {
  id: string
  name: string
  slug: string
  label?: string
  color: string
  avatar: string
  instructions: string
  sectionId?: string | null
  pinned: boolean
  hidden: boolean
  projectId: string
  workspacePath: string
  primaryChatId: string
  model?: string
  chatMode?: BotChatMode
  form?: BotPresenceForm
  skills: BotSkills
  /** 1.26: Chrome profile mode; default (absent) = its side's profile. */
  browserProfile?: 'side' | 'own'
  /** 1.26: devcon1 / personal / unassigned — keeps logins apart. */
  side?: 'devcon1' | 'personal' | 'unassigned'
  /** 1.27: test (QA) bot — set only at creation by the operator MCP. */
  isTest?: boolean
  createdAt: number
  updatedAt: number
}

export type BotGroup = {
  id: string
  name: string
  botIds: string[]
  projectId: string
  chatId: string
  sectionId?: string | null
  /** Member who triages unaddressed messages and wraps up (default: primary bot, else first). */
  leadBotId?: string | null
  createdAt: number
  updatedAt: number
}

/** One step of the Collaboration / Reasoning depth dials (Settings → Bots). */
export type BotLevelMeta = { level: number; name: string; hint: string }

export type BotsSettings = {
  defaultModel: string
  /** 1..5 — how much bots work with each other. Default 5. */
  collabLevel: number
  /** 1..5 — how hard each bot thinks and verifies. Default 5. */
  reasoningDepth: number
  /** 1.27 — double-check pass from depth 3 up (default off). */
  verifyFromDepth3?: boolean
  /** Cloud Agents provider. Default cursor. */
  aiProvider?: string
  levels?: { collab: BotLevelMeta[]; depth: BotLevelMeta[]; max: number }
}

/** Live roster status: who is working, plus a last-message preview. */
export type BotsActivity = {
  bots: Record<string, { working: boolean; where?: string; preview?: string; at?: number }>
  groups: Record<string, { working: string[]; preview?: string; who?: string; at?: number }>
}

/** The shared virtual browser every bot drives (never the operator's own). */
export type BotBrowserStatus = {
  ok?: boolean
  running: boolean
  url?: string | null
  controller?: 'agent' | 'human' | null
  displayMode?: 'xvfb' | 'headless' | 'seat' | null
  display?: string | null
  /** Who is driving right now (bots take turns), or null when free. */
  driver?: { key: string; name: string; since: number } | null
  askPending?: { id: string; prompt: string; createdAt?: number } | null
  viewport?: { width: number; height: number } | null
  chromium?: string | null
}

/** Cron/scheduled bot routine (server preflight → conditional model wake). */
export type BotRoutine = {
  id: string
  botId: string
  name: string
  enabled: boolean
  schedule: Record<string, unknown>
  preflight: Record<string, unknown>
  wakeWhen: Record<string, unknown>
  wakePrompt: string
  lastRunAt?: number
  lastResult?: {
    at: number
    woke: boolean
    reason: string
    preflightOk?: boolean
    preflightDetail?: string
  }
  nextRunAt?: number | null
  createdAt: number
  updatedAt: number
}

export type Tab =
  | 'apps'
  | 'work'
  | 'shell'
  | 'files'
  | 'view'
  | 'cursor'
  | 'logs'

export type AccessWidgetKind = 'button' | 'toggle' | 'slider' | 'gauge'
export type AccessHookType = 'script' | 'http' | 'websocket' | 'static'

export type AccessHook = {
  type: AccessHookType
  command?: string
  cwd?: string
  timeoutMs?: number
  url?: string
  method?: string
  headers?: Record<string, string>
  bodyTemplate?: string
  wsUrl?: string
  wsMessage?: string
  pollMs?: number
  valuePath?: string
  detailPath?: string
}

export type AccessWidget = {
  id: string
  kind: AccessWidgetKind
  label: string
  description?: string
  group?: string
  order: number
  value?: boolean | number | string | null
  detail?: string
  min?: number
  max?: number
  step?: number
  unit?: string
  hook: AccessHook
  updatedAt: number
  lastResult?: {
    ok: boolean
    at: number
    stdout?: string
    stderr?: string
    status?: number
    error?: string
  }
}

/** True only when the page itself is loaded from loopback (not .local / LAN). */
export function isLocalHostPage(): boolean {
  const h = location.hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
}

export interface TraceLine {
  id: number
  ts: number
  level: string
  source: string
  message: string
}

export interface PortDef {
  id: string
  label: string
  port: number
  health?: string | null
}

export interface PortStatus {
  id: string
  label: string
  port: number
  up: boolean
  /** Bun compat alias — prefer `up`. */
  listening?: boolean
  health?: { ok: boolean; url: string; status?: number | null } | null
  /** Unity WebGL: Builds/WebGL/index.html present. */
  buildExists?: boolean
  /** Why the port is down / placeholder (Unity). */
  downReason?: string
  suggestAction?: string
}

export interface ActionDef {
  id: string
  label: string
  type: string
  script: string
  args: string[]
  kind: string
  group: string
  variant: string
  hint: string
  compose?: string[]
}

export interface Session {
  id: string
  kind: string
  projectId: string | null
  cwd: string
  cmdline: string[]
  label: string
  pid: number | null
  alive: boolean
  createdAt: number
}

export interface OwnershipHealth {
  ok: boolean
  owner?: { uid: number; gid: number; name: string; home: string }
  foreignCount: number
  samples: string[]
}

export interface Project {
  id: string
  name: string
  path: string
  ports: PortDef[]
  actions: ActionDef[]
  portsStatus?: PortStatus[]
  sessions?: Session[]
  exists: boolean
  /** Linked in place — folder was not copied into a Home Base workspace. */
  linked?: boolean
  stateDir?: string
  cursor?: {
    projectId: string
    agentId?: string | null
    configured: boolean
    active: boolean
    running: boolean
    model?: string
    defaultModel?: string
  }
  logs?: { path: string; exists: boolean; text: string }
  /** HB-OWN-01: files under the checkout not owned by the repo owner. */
  ownership?: OwnershipHealth
  /** Unity WebGL build card status (building / last error + timestamp). */
  unityBuild?: {
    state: 'idle' | 'building' | 'ok' | 'error'
    message?: string
    at: number
    sessionId?: string
    jobId?: string
  }
}

/** Cursor SDK model parameter value (e.g. effort=high, fast=true, context=500k). */
export interface ModelParamValue {
  id: string
  value: string
}

export interface ModelParameterDefinition {
  id: string
  displayName?: string
  values: Array<{ value: string; displayName?: string }>
}

export interface ModelVariant {
  params: ModelParamValue[]
  displayName: string
  description?: string
  isDefault?: boolean
  isMaxMode?: boolean
}

export interface CursorModel {
  id: string
  displayName: string
  description: string
  /** Other ids that run this model (e.g. "opus-5-5", CLI variant ids). Not picker rows. */
  aliases?: string[]
  parameters?: ModelParameterDefinition[]
  variants?: ModelVariant[]
}

export interface NotificationItem {
  id: string
  ts: string
  title: string
  body: string
  level: string
  category: string
  read: boolean
  meta?: Record<string, unknown>
}

export interface FsEntry {
  name: string
  path: string
  type: 'file' | 'dir'
  size?: number
  ignored?: boolean
}

/** Recursive mode (Agent + verify-and-fix loop): public view of a job's report. */
export type RecursiveVerdict = 'pass' | 'fail' | 'unverifiable' | 'unverified'

export type ChecklistItemVerificationVerdict = 'done' | 'n/a' | 'open'

export interface ChecklistItemVerification {
  itemId: string
  verdict: ChecklistItemVerificationVerdict
  verifiedAt: number
  verifiedBy: string
  evidence: string
}

export interface RecursiveItemInfo {
  id: string
  text: string
  kind: 'RUNNABLE' | 'MANUAL' | string
  verdict: RecursiveVerdict | string
  evidence: string
  /** Acceptance-criterion id (e.g. AC12) when the checklist item has one. */
  criterionId?: string
  scopeGuard?: boolean
  /** Latest human overlay; does not replace `verdict`. */
  verification?: ChecklistItemVerification
}

export interface RecursiveRoundInfo {
  round: number
  workerMs: number
  workerOk: boolean
  workerError?: string
  reviewerModel?: string
  reviewerMs?: number
  reviewerError?: string
  items: Array<{ id: string; verdict: string; evidence: string; criterionId?: string }>
  blockedAttempts: number
  scope: { ok: boolean; offending: string[]; note?: string }
  commandLog: Array<{ command: string; allowed: boolean; reason?: string; exitCode?: number | null }>
}

export interface RecursiveOffer {
  id: string
  kind: 'correction' | 'repeat'
  text: string
  why: string
  createdAt: number
}

export interface RecursiveInfo {
  status: 'running' | 'pass' | 'needs_you'
  reason?: string
  plainReason?: string
  roundsUsed: number
  maxRounds: number
  budget: { percent: number; roundsUsed: number; roundsAllowed: number; msUsed: number; msAllowed: number | null }
  workerModel: string
  reviewerModel: string
  reviewerModelNote?: string
  stub?: boolean
  items: RecursiveItemInfo[]
  locked: boolean
  allowedPaths: string[]
  awaitingApproval?: { since: number; deadline: number }
  userForced?: { at: number; by?: 'user' }
  /** Which post-exit buttons make sense right now (server-decided; the routes re-check). */
  actions?: { recheck: boolean; forceDone: boolean; editChecklist: boolean; busy: boolean; unavailableReason?: string }
  actionLog?: Array<{ at: number; kind: string; note: string }>
  /** Unsaved suggestions ("Add this as a check?"). Nothing is saved until the user accepts. */
  offers?: RecursiveOffer[]
  openItems: string[]
  notes: string[]
  blockedAttempts: number
  rounds?: RecursiveRoundInfo[]
}

/** AI provider lane for job tokens. Missing/unrecognized → unknown (never invents cursor). */
export type UsageSource = 'cursor' | 'grok' | 'other' | 'unknown'

/** Tokens the Cursor CLI reported for one job. Null means that field was omitted. */
export interface CursorJobUsage {
  inputTokens: number | null
  outputTokens: number | null
  totalTokens: number | null
  model: string | null
  source: UsageSource
}

export interface CursorJobRow {
  id: string
  projectId: string
  chatId: string
  status: string
  prompt: string
  startedAt: number
  finishedAt?: number
  summary?: string
  error?: string
  mode?: string
  usage?: CursorJobUsage
  startingSha?: string
  overTokenCap?: boolean
  codeQuality?: {
    ok: boolean
    reason:
      | 'pass'
      | 'empty'
      | 'secret'
      | 'slop'
      | 'gitleaks_missing'
      | 'gitleaks_report'
      | 'diff_failed'
    secrets: Array<{ id: string; path: string; line: number; rule: string; text: string }>
    slop: Array<{ id: string; path: string; line: number; rule: string; text: string }>
    at: number
  }
  recursive?: RecursiveInfo
  dismissedAt?: number
  dismissedBy?: string
  dismissHistory?: Array<{ at: number; by: string; action: 'dismiss' | 'undismiss' }>
  itemVerifications?: ChecklistItemVerification[]
  resolved?: boolean
  listLabel?: string
  openItemCount?: number
  superseded?: boolean
  supersededBy?: string
  lastActivityAt?: number
  idleSeconds?: number
  idleMs?: number
  idleWarning?: boolean
  progressState?: 'ok' | 'idle_warning'
  followups?: Array<{ at: number; instruction: string; actor?: string }>
}

export interface RecursiveSettingsDto {
  checklistModel: string
  reviewerModel: string
  preferDifferentModel: boolean
  maxRounds: number
  jobBudget: { rounds?: number; ms?: number }
  stuckRule: boolean
  strictness: 'lenient' | 'normal' | 'strict'
  requireChecklistApproval: boolean
  checklistApprovalTimeoutHours: number
  evidence: Record<string, boolean>
  profile: { default: string[]; projects: Record<string, string[]> }
  defaultForNewChats: boolean
  suggestChecksFromFollowUps: boolean
}
