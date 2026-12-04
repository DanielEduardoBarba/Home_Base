/** Home Base Bot seatmate projects — belong in Bots, not Work. */

export function isBotWorkspaceProject(p: { id?: string; path?: string } | null | undefined): boolean {
  const id = String(p?.id || '').trim()
  if (id.startsWith('hb-bot-')) return true
  const path = String(p?.path || '').replace(/\\/g, '/')
  if (!path) return false
  return /\/BOT_WORKSPACES(\/|$)/i.test(path)
}

export function workProjectsOnly<T extends { id?: string; path?: string }>(projects: T[]): T[] {
  return projects.filter((p) => !isBotWorkspaceProject(p))
}
