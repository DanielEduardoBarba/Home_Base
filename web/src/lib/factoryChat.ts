/**
 * Floor page chat: current-step Cursor job, plus chat with the Floor bots.
 */
import type { FactoryTeamBot, FactoryWork } from './factoryApi'
import { normalizeBotChatMode, type BotChatMode } from './botChatTypes'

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
