/**
 * Factory live view: who is working now, the stage track, ETA words, why
 * nobody is working, and the latest ledger events. Pure helpers only.
 */
import type {
  FactoryFloorDetail,
  FactoryLedgerEntry,
  FactoryProgress,
  FactoryStageProgress,
  FactoryTeamBot,
} from './factoryApi'
import type { NeedsYouItem } from './factorySimple'
import { latestActivity, stagePlain } from './factorySimple'
import { FACTORY_STAGES, etaLabel, roleLabel } from './factoryView'

export type StageStepState = 'done' | 'current' | 'next'

export type StageStep = {
  stage: string
  label: string
  state: StageStepState
}

/** All 11 stages in order: earlier or signed-off ones done, the Floor's stage current, the rest next. */
export function stageTrack(stage: string, stages: FactoryStageProgress[] = []): StageStep[] {
  const at = FACTORY_STAGES.indexOf(stage as (typeof FACTORY_STAGES)[number])
  const doneSet = new Set(stages.filter((s) => s.status === 'done').map((s) => s.stage))
  return FACTORY_STAGES.map((s, i) => {
    const state: StageStepState =
      s === stage ? 'current' : (at >= 0 && i < at) || doneSet.has(s) ? 'done' : 'next'
    return { stage: s, label: stagePlain(s), state }
  })
}

export const ETA_ESTIMATING = 'Estimating after the first stage'

/** "about 25 min", "about 3 h", "about 2 days". */
export function aboutDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `about ${min} min`
  const h = Math.round(min / 60)
  if (h < 36) return `about ${h} h`
  return `about ${Math.round(h / 24)} days`
}

/**
 * Time left in plain words. Uses the verified-percent history once it has
 * moved, then the server's day range, else says it is still estimating.
 */
export function etaText(
  progress: Partial<Pick<FactoryProgress, 'eta' | 'history'>> | undefined,
  now = Date.now(),
): string {
  const history = (progress?.history || []).filter((h) => Number.isFinite(h.ts) && Number.isFinite(h.percent))
  if (history.length >= 2) {
    const first = history[0]!
    const last = history[history.length - 1]!
    const gained = last.percent - first.percent
    const spent = Math.max(0, Math.min(now, last.ts) - first.ts)
    if (gained > 0 && spent > 0 && last.percent < 100) {
      return aboutDuration(((100 - last.percent) / gained) * spent)
    }
  }
  const label = etaLabel(progress?.eta)
  if (label === 'unknown') return ETA_ESTIMATING
  if (label === 'under one day') return 'under a day'
  return `about ${label}`
}

/** "just now", "4 min ago", "3 h ago", "yesterday", "5 days ago". */
export function relativeTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  return d === 1 ? 'yesterday' : `${d} days ago`
}

/** "under a minute", "4 min", "1 h 20 min". */
export function elapsedText(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000)
  if (min < 1) return 'under a minute'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  const rest = min % 60
  return rest ? `${h} h ${rest} min` : `${h} h`
}

const FILE_RE = /([\w.-]+\.(?:tsx?|jsx?|css|scss|html|md|json|ya?ml|py|go|rs|sh|sql|swift|kt|cs))\b/i

/** The bot's latest step (its newest chat line) in a few plain words. */
export function stepPlain(text: string | undefined): string {
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  if (!line) return 'Working'
  const file = line.match(FILE_RE)?.[1]
  if (/\b(bun|npm|pnpm|yarn|vitest|jest|pytest)\b[^.]*\btest|\brunning (the )?tests?\b|\btests? (pass|fail)/i.test(line)) {
    return 'Running tests'
  }
  if (/\btsc\b|\btype-?check/i.test(line)) return 'Checking types'
  if (/\b(npm run build|bun run build|building|webgl build)\b/i.test(line)) return 'Building'
  if (/\b(commit|push)(ing|ed)?\b/i.test(line)) return 'Saving work to git'
  if (file && /\b(edit|updat|chang|writ|fix|add|refactor|patch)/i.test(line)) return `Editing ${file}`
  if (file && /\b(read|look|open|check|inspect|review)/i.test(line)) return `Reading ${file}`
  if (/\breview/i.test(line)) return 'Reviewing'
  if (/\bplan/i.test(line)) return 'Planning'
  if (/\bspec\b/i.test(line)) return 'Writing the spec'
  if (file) return `Working on ${file}`
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line
}

export type BotLive = { working: boolean; where?: string; preview?: string; at?: number }

export type WorkingCard = {
  id: string
  name: string
  roleKey: string
  /** Plain role title, e.g. "Developer". */
  role: string
  avatar: string
  color: string
  form?: FactoryTeamBot['form']
  doing: string
  since: number
}

/**
 * One card per Floor bot with a run going. `since` keeps the first time this
 * page saw the run; a bot new to the map starts at its latest message time.
 */
export function workingCards(
  team: FactoryTeamBot[],
  activity: Record<string, BotLive>,
  since: Record<string, number>,
  now = Date.now(),
): WorkingCard[] {
  const cards: WorkingCard[] = []
  for (const bot of team) {
    const act = activity[bot.id]
    if (!act?.working) continue
    const at = since[bot.id] ?? (act.at && act.at <= now ? act.at : now)
    cards.push({
      id: bot.id,
      name: bot.name,
      roleKey: bot.role,
      role: roleLabel(bot.role),
      avatar: bot.avatar || bot.name.slice(0, 1),
      color: bot.color || '#64748b',
      form: bot.form,
      doing: act.where && act.where !== 'chat' ? `In ${act.where}: ${stepPlain(act.preview)}` : stepPlain(act.preview),
      since: at,
    })
  }
  return cards.sort((a, b) => a.since - b.since)
}

/** Remembers when each run started; drops bots that stopped. */
export function nextSince(
  prev: Record<string, number>,
  activity: Record<string, BotLive>,
  now = Date.now(),
): Record<string, number> {
  const next: Record<string, number> = {}
  for (const [id, act] of Object.entries(activity)) {
    if (!act.working) continue
    next[id] = prev[id] ?? (act.at && act.at <= now ? act.at : now)
  }
  return next
}

export type IdleAction =
  | 'resume'
  | 'restore'
  | 'start'
  | 'workspace'
  | 'dan_gate'
  | 'signoff'
  | 'usage'
  | 'advanced'
  | 'refresh'

export type IdleReason = {
  text: string
  action: IdleAction
  button: string
  /** The needs-you item the button acts on, when there is one. */
  item?: NeedsYouItem
}

/** Why no bot on this Floor has a run going, and the one button that helps. */
export function idleReason(
  detail: FactoryFloorDetail,
  needs: NeedsYouItem[],
  queuedBehind?: string,
): IdleReason {
  if (detail.floor.status === 'archived') {
    return { text: 'Archived: nothing runs here', action: 'restore', button: 'Restore' }
  }
  if (detail.paused) {
    const text =
      detail.work?.state === 'running'
        ? 'Paused: the running step is still finishing'
        : 'Paused: nothing runs until you resume'
    return { text, action: 'resume', button: 'Resume' }
  }
  const work = detail.work
  if (work?.state === 'no_workspace') {
    return {
      text: 'Choose the project folder this Floor builds in',
      action: 'workspace',
      button: 'Choose folder',
    }
  }
  if (work?.state === 'failed') {
    return {
      text: `This step stopped: ${work.error || 'no reason was given'}`,
      action: 'start',
      button: 'Retry',
    }
  }
  const ask = needs.find((n) => n.action !== null)
  if (ask) {
    const button =
      ask.action === 'dan_gate' ? 'Review & approve' : ask.action === 'signoff' ? 'Record sign-off' : 'Allow start'
    return {
      text: `Waiting on you: ${ask.title.charAt(0).toLowerCase()}${ask.title.slice(1)}`,
      action: ask.action as IdleAction,
      button,
      item: ask,
    }
  }
  if (detail.blocked || needs.length > 0) {
    return { text: 'Blocked: the Floor record needs a look', action: 'advanced', button: 'Open details' }
  }
  if (queuedBehind) {
    return {
      text: `Queued: starts when ${queuedBehind}'s current job finishes`,
      action: 'refresh',
      button: 'Check again',
    }
  }
  if (work?.state === 'ready') {
    const stage = stagePlain(detail.floor.stage).toLowerCase()
    // A job id means this step already ran and is only waiting to move on.
    return work.jobId
      ? {
          text: `Finished ${stage}. ${work.note || 'Not carrying on by itself.'}`,
          action: 'start',
          button: 'Continue',
        }
      : { text: `Not running. Next: ${stage}`, action: 'start', button: 'Start' }
  }
  if (work?.state === 'done') {
    return { text: 'Every step is finished', action: 'advanced', button: 'Open details' }
  }
  return {
    text: 'Between steps: the Floor Manager hands out the next job',
    action: 'refresh',
    button: 'Check again',
  }
}

export type FeedEvent = {
  id: string
  label: string
  ts: number
  bot: FactoryTeamBot | null
  who: string
}

/** Newest ledger events first, each with the bot who wrote it when it is on the team. */
export function recentEvents(
  entries: FactoryLedgerEntry[],
  team: FactoryTeamBot[],
  limit = 5,
): FeedEvent[] {
  const byId = new Map(team.map((b) => [b.id, b]))
  return [...entries]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, limit)
    .map((e) => {
      const bot = byId.get(e.actor.id) || null
      const who = bot?.name || (e.actor.type === 'human' ? 'You' : roleLabel(e.actor.role || e.actor.type))
      return { id: e.id, label: latestActivity([e])?.label || e.kind, ts: e.ts, bot, who }
    })
}
