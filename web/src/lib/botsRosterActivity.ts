/**
 * Bots roster: unread dots, activity-ordered rows, and in-app toast candidates.
 * Pure helpers so HomeBotsTab stays thin and unit tests stay free of React.
 */

export type BotsActivitySlice = {
  bots: Record<string, { at?: number; preview?: string }>
  groups: Record<string, { at?: number; preview?: string; who?: string }>
}

export type RosterSeenMap = Record<string, number>

export function botSeenKey(botId: string): string {
  return `bot:${botId}`
}

export function groupSeenKey(groupId: string): string {
  return `group:${groupId}`
}

/** Unread when activity.at is newer than the last time this chat was focused. */
export function isUnread(seen: RosterSeenMap, key: string, at?: number): boolean {
  if (!at) return false
  const since = seen[key] || seen.__init
  return !!since && at > since
}

/** Missing / zero at sorts to the bottom (least recent). */
export function activitySortKey(at?: number): number {
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : 0
}

export function compareActivityDesc(aAt?: number, bAt?: number): number {
  return activitySortKey(bAt) - activitySortKey(aAt)
}

export type SectionRosterItem =
  | { kind: 'bot'; id: string; at?: number }
  | { kind: 'group'; id: string; at?: number }

/** Mix groups + bots in one section, newest messaging activity first. */
export function sortSectionRosterByActivity(
  bots: Array<{ id: string }>,
  groups: Array<{ id: string }>,
  activity: BotsActivitySlice,
): SectionRosterItem[] {
  const rows: SectionRosterItem[] = [
    ...groups.map((g) => ({
      kind: 'group' as const,
      id: g.id,
      at: activity.groups[g.id]?.at,
    })),
    ...bots.map((b) => ({
      kind: 'bot' as const,
      id: b.id,
      at: activity.bots[b.id]?.at,
    })),
  ]
  rows.sort((a, b) => {
    const byAt = compareActivityDesc(a.at, b.at)
    if (byAt !== 0) return byAt
    // Stable-ish tie-break: groups before bots, then id.
    if (a.kind !== b.kind) return a.kind === 'group' ? -1 : 1
    return a.id.localeCompare(b.id)
  })
  return rows
}

export type ActivityToastCandidate = {
  key: string
  title: string
  body: string
  category: string
}

/**
 * After an activity poll, return toasts for chats that got newer `at` while
 * unfocused. First snapshot (prev empty) only seeds — no toast storm.
 */
export function activityToastCandidates(opts: {
  prev: BotsActivitySlice | null
  next: BotsActivitySlice
  /** `bot:id` / `group:id` when that chat is open/focused; else ''. */
  focusedKey: string
  seen: RosterSeenMap
  botNames: Record<string, string>
  groupNames: Record<string, string>
}): ActivityToastCandidate[] {
  const { prev, next, focusedKey, seen, botNames, groupNames } = opts
  if (!prev) return []

  const out: ActivityToastCandidate[] = []

  for (const [id, act] of Object.entries(next.bots)) {
    const at = act?.at
    if (!at) continue
    const key = botSeenKey(id)
    if (key === focusedKey) continue
    const prevAt = prev.bots[id]?.at || 0
    if (at <= prevAt) continue
    if (!isUnread(seen, key, at)) continue
    const preview = (act.preview || '').trim()
    out.push({
      key,
      title: botNames[id] || 'Bot',
      body: preview || 'New message',
      category: `bots-chat:${key}`,
    })
  }

  for (const [id, act] of Object.entries(next.groups)) {
    const at = act?.at
    if (!at) continue
    const key = groupSeenKey(id)
    if (key === focusedKey) continue
    const prevAt = prev.groups[id]?.at || 0
    if (at <= prevAt) continue
    if (!isUnread(seen, key, at)) continue
    const who = (act.who || '').trim()
    const preview = (act.preview || '').trim()
    const body = who && preview ? `${who}: ${preview}` : preview || who || 'New message'
    out.push({
      key,
      title: groupNames[id] || 'Group',
      body,
      category: `bots-chat:${key}`,
    })
  }

  return out
}

/** Snapshot only the `at` (+ preview) fields we need for toast diffs. */
export function slimActivity(activity: BotsActivitySlice): BotsActivitySlice {
  const bots: BotsActivitySlice['bots'] = {}
  const groups: BotsActivitySlice['groups'] = {}
  for (const [id, v] of Object.entries(activity.bots || {})) {
    bots[id] = { at: v?.at, preview: v?.preview }
  }
  for (const [id, v] of Object.entries(activity.groups || {})) {
    groups[id] = { at: v?.at, preview: v?.preview, who: v?.who }
  }
  return { bots, groups }
}
