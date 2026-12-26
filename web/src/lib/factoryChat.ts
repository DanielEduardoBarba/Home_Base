/**
 * Floor page chat: current-step Cursor job, plus chat with the Floor bots.
 */
import type { FactoryTeamBot, FactoryWork } from './factoryApi'
import { normalizeBotChatMode, type BotChatMode } from './botChatTypes'
import { relativeTime } from './factoryLive'

export const FLOOR_MANAGER_ROLE = 'floor_manager'
export const FLOOR_JOB_TAB = 'job'

export type FloorJobChat = {
  jobId: string
  projectId: string
  chatId: string
}

/** Floor Manager when present, otherwise the first team bot. */
export function defaultFloorChatBot(team: FactoryTeamBot[]): FactoryTeamBot | null {
  if (!team.length) return null
  return team.find((b) => b.role === FLOOR_MANAGER_ROLE) || team[0] || null
}

export function floorChatReady(
  bot: FactoryTeamBot | null | undefined,
): bot is FactoryTeamBot & { projectId: string; primaryChatId: string } {
  return Boolean(bot?.projectId && bot?.primaryChatId)
}

export function floorChatMode(bot: FactoryTeamBot | null | undefined): BotChatMode {
  return normalizeBotChatMode(bot?.chatMode)
}

export function floorChatModel(bot: FactoryTeamBot | null | undefined): string {
  const model = String(bot?.model || '').trim()
  return model || 'auto'
}

/** Current step job chat, when the Floor view named the job, project, and chat. */
export function floorJobChat(
  work: FactoryWork | undefined,
  workspaceProjectId?: string,
): FloorJobChat | null {
  const jobId = String(work?.jobId || '').trim()
  const projectId = String(work?.projectId || workspaceProjectId || '').trim()
  const chatId = String(work?.chatId || '').trim()
  if (!jobId || !projectId || !chatId) return null
  return { jobId, projectId, chatId }
}

/** A step job exists, so the page can still look up its chat if work.chatId is missing. */
export function floorJobLookup(
  work: FactoryWork | undefined,
  workspaceProjectId?: string,
): { jobId: string; projectId: string } | null {
  const jobId = String(work?.jobId || '').trim()
  const projectId = String(work?.projectId || workspaceProjectId || '').trim()
  if (!jobId || !projectId) return null
  return { jobId, projectId }
}

/** Current step when a job exists; otherwise the Floor Manager (or first bot). */
export function defaultFloorChatTab(
  work: FactoryWork | undefined,
  team: FactoryTeamBot[],
): string {
  if (String(work?.jobId || '').trim()) return FLOOR_JOB_TAB
  return defaultFloorChatBot(team)?.id || FLOOR_JOB_TAB
}

export function floorJobEmptyText(work: FactoryWork | undefined): string {
  if (!work || work.state === 'no_workspace') {
    return 'Choose a project folder first. The step chat shows here once work starts.'
  }
  if (!work.jobId) {
    if (work.state === 'failed' && work.error) return work.error
    return 'No step job yet. Start the Floor to see the work.'
  }
  if (work.error) return work.error
  return "This step's job chat is not available."
}

/** How long a running step job may go without a transcript timestamp before the Floor warns. */
export const FLOOR_JOB_QUIET_MS = 5 * 60_000

export type FloorJobQuietNotice =
  | { kind: 'quiet'; lastActivityAt: number }
  | { kind: 'unknown' }

/** Newest message `at`, else chat `updatedAt`. Null when the chat API gave no real time. */
export function lastChatActivityAt(
  messages: Array<{ at?: number }> | undefined,
  updatedAt?: number,
): number | null {
  let latest = 0
  for (const message of messages || []) {
    const at = Number(message.at)
    if (Number.isFinite(at) && at > latest) latest = at
  }
  if (latest > 0) return latest
  const updated = Number(updatedAt)
  if (Number.isFinite(updated) && updated > 0) return updated
  return null
}

/** True when the current-step job is marked running. */
export function floorJobMarkedRunning(jobStatus: string, workState?: string): boolean {
  if (jobStatus === 'running') return true
  return !jobStatus && workState === 'running'
}

/**
 * Quiet warning for a running step job. Null until the chat activity lookup
 * finishes, and null while the transcript is still moving.
 */
export function floorJobQuietNotice(opts: {
  running: boolean
  activityLoaded: boolean
  lastActivityAt: number | null
  now: number
  quietMs?: number
}): FloorJobQuietNotice | null {
  if (!opts.running || !opts.activityLoaded) return null
  const at = opts.lastActivityAt
  if (at == null || !Number.isFinite(at) || at <= 0) return { kind: 'unknown' }
  const quietMs = opts.quietMs ?? FLOOR_JOB_QUIET_MS
  if (opts.now - at >= quietMs) return { kind: 'quiet', lastActivityAt: at }
  return null
}

export function floorJobQuietText(notice: FloorJobQuietNotice, now = Date.now()): string {
  if (notice.kind === 'unknown') {
    return 'This job is marked running. The last activity time is unknown.'
  }
  const when = new Date(notice.lastActivityAt).toLocaleString()
  return `This job is marked running, but the transcript has gone quiet. Last activity: ${when} (${relativeTime(notice.lastActivityAt, now)}).`
}
