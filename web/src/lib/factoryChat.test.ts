import { describe, expect, test } from 'bun:test'
import type { FactoryTeamBot, FactoryWork } from './factoryApi'
import {
  FLOOR_JOB_TAB,
  defaultFloorChatBot,
  defaultFloorChatTab,
  floorChatMode,
  floorChatModel,
  floorChatReady,
  floorJobChat,
  floorJobEmptyText,
  floorJobLookup,
  floorJobMarkedRunning,
  floorJobQuietNotice,
  floorJobQuietText,
  lastChatActivityAt,
  FLOOR_JOB_QUIET_MS,
} from './factoryChat'

const team: FactoryTeamBot[] = [
  { id: 'b_dev', name: 'Dev One', role: 'developer', projectId: 'p_dev', primaryChatId: 'c_dev' },
  { id: 'b_fm', name: 'Floor Manager', role: 'floor_manager', projectId: 'p_fm', primaryChatId: 'c_fm' },
]

const running: FactoryWork = {
  state: 'running',
  stage: 'feasibility',
  jobId: 'job_1',
  projectId: 'mono',
  chatId: 'chat_1',
}

describe('defaultFloorChatBot', () => {
  test('prefers the Floor Manager, else the first team bot, else none', () => {
    expect(defaultFloorChatBot(team)?.id).toBe('b_fm')
    expect(defaultFloorChatBot([team[0]!])?.id).toBe('b_dev')
    expect(defaultFloorChatBot([])).toBeNull()
  })
})

describe('floorChatReady', () => {
  test('needs both project and primary chat ids', () => {
    expect(floorChatReady(team[1])).toBe(true)
    expect(floorChatReady({ id: 'x', name: 'X', role: 'developer' })).toBe(false)
    expect(floorChatReady({ id: 'x', name: 'X', role: 'developer', projectId: 'p' })).toBe(false)
    expect(floorChatReady(null)).toBe(false)
  })
})

describe('floorChatMode / floorChatModel', () => {
  test('falls back to agent and auto', () => {
    expect(floorChatMode({ id: 'x', name: 'X', role: 'developer' })).toBe('agent')
    expect(floorChatMode({ id: 'x', name: 'X', role: 'developer', chatMode: 'plan' })).toBe('plan')
    expect(floorChatModel({ id: 'x', name: 'X', role: 'developer' })).toBe('auto')
    expect(floorChatModel({ id: 'x', name: 'X', role: 'developer', model: 'composer' })).toBe('composer')
  })
})

describe('floorJobChat', () => {
  test('opens the current step job when job, project, and chat ids are present', () => {
    expect(floorJobChat(running)).toEqual({ jobId: 'job_1', projectId: 'mono', chatId: 'chat_1' })
    expect(floorJobChat({ state: 'running', stage: 'feasibility', jobId: 'job_1' }, 'mono')).toBeNull()
    expect(
      floorJobChat({ state: 'running', stage: 'feasibility', jobId: 'job_1', chatId: 'chat_1' }, 'mono'),
    ).toEqual({ jobId: 'job_1', projectId: 'mono', chatId: 'chat_1' })
    expect(floorJobChat({ state: 'ready', stage: 'feasibility' })).toBeNull()
  })
})

describe('floorJobLookup / defaultFloorChatTab', () => {
  test('looks up a job without a chat id, and defaults to the step when a job exists', () => {
    expect(floorJobLookup({ state: 'failed', stage: 'feasibility', jobId: 'job_1' }, 'mono')).toEqual({
      jobId: 'job_1',
      projectId: 'mono',
    })
    expect(floorJobLookup({ state: 'ready', stage: 'feasibility' }, 'mono')).toBeNull()
    expect(defaultFloorChatTab(running, team)).toBe(FLOOR_JOB_TAB)
    expect(defaultFloorChatTab({ state: 'ready', stage: 'feasibility' }, team)).toBe('b_fm')
    expect(defaultFloorChatTab(undefined, [])).toBe(FLOOR_JOB_TAB)
  })
})

describe('floorJobEmptyText', () => {
  test('says why the step chat is not open yet', () => {
    expect(floorJobEmptyText({ state: 'no_workspace', stage: 'feasibility' })).toContain('project folder')
    expect(floorJobEmptyText({ state: 'ready', stage: 'feasibility' })).toContain('Start the Floor')
    expect(floorJobEmptyText({ state: 'failed', stage: 'feasibility', error: 'model exploded' })).toBe(
      'model exploded',
    )
  })
})

describe('lastChatActivityAt', () => {
  test('uses the newest message at, then chat updatedAt, and never invents a time', () => {
    expect(lastChatActivityAt([{ at: 10 }, { at: 40 }, { at: 25 }])).toBe(40)
    expect(lastChatActivityAt([{}], 90)).toBe(90)
    expect(lastChatActivityAt([], 0)).toBeNull()
    expect(lastChatActivityAt(undefined)).toBeNull()
  })
})

describe('floorJobQuietNotice', () => {
  const now = 1_000_000

  test('warns only after a running job transcript has been quiet', () => {
    expect(floorJobMarkedRunning('running')).toBe(true)
    expect(floorJobMarkedRunning('', 'running')).toBe(true)
    expect(floorJobMarkedRunning('done', 'running')).toBe(false)
    expect(
      floorJobQuietNotice({
        running: true,
        activityLoaded: false,
        lastActivityAt: now - FLOOR_JOB_QUIET_MS,
        now,
      }),
    ).toBeNull()
    expect(
      floorJobQuietNotice({
        running: true,
        activityLoaded: true,
        lastActivityAt: now - 60_000,
        now,
      }),
    ).toBeNull()
    expect(
      floorJobQuietNotice({
        running: false,
        activityLoaded: true,
        lastActivityAt: now - FLOOR_JOB_QUIET_MS,
        now,
      }),
    ).toBeNull()
    expect(
      floorJobQuietNotice({
        running: true,
        activityLoaded: true,
        lastActivityAt: now - FLOOR_JOB_QUIET_MS,
        now,
      }),
    ).toEqual({ kind: 'quiet', lastActivityAt: now - FLOOR_JOB_QUIET_MS })
    expect(
      floorJobQuietNotice({
        running: true,
        activityLoaded: true,
        lastActivityAt: null,
        now,
      }),
    ).toEqual({ kind: 'unknown' })
  })

  test('quiet text names the last activity time, or says it is unknown', () => {
    const at = Date.parse('2026-12-25T08:00:00.000Z')
    const quiet = floorJobQuietText({ kind: 'quiet', lastActivityAt: at }, at + 12 * 60_000)
    expect(quiet).toContain('marked running')
    expect(quiet).toContain('gone quiet')
    expect(quiet).toContain(new Date(at).toLocaleString())
    expect(quiet).toContain('12 min ago')
    expect(floorJobQuietText({ kind: 'unknown' })).toContain('last activity time is unknown')
  })
})
