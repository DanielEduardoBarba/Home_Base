import type { AppArea, Tab } from './types'
import { WORK_ITEMS, type WorkItem } from './uiPrefs'

export type AppLocation = {
  area: AppArea
  tab: Tab
  workItem: WorkItem
  /** Set for /factory/:floorId. Absent on the Floor list. */
  floorId?: string
  /**
   * Nested Factory path after the floor id, or `review/:approvalId` on the list.
   * Examples: `bots`, `bots/b1`, `review/oa_1`.
   */
  factoryRest?: string
}

const FACTORY_ID = /^[A-Za-z0-9_-]+$/

export type ParseResult =
  | { kind: 'ok'; loc: AppLocation }
  | { kind: 'notfound'; path: string }

function normalizePath(pathname: string): string {
  const raw = (pathname.split('?')[0] || '/').replace(/\/+$/, '')
  return raw || '/'
}

/**
 * History paths for the main areas and Work tabs.
 * `/` and `/home` are Home. Work lives under `/work/...` (and `/homework` as an alias).
 */
export function parseAppPath(pathname: string): ParseResult {
  const path = normalizePath(pathname)
  const parts = path === '/' ? [] : path.split('/').filter(Boolean)
  const unknown = (): ParseResult => ({ kind: 'notfound', path })

  if (parts.length === 0 || (parts.length === 1 && parts[0] === 'home')) {
    return { kind: 'ok', loc: { area: 'home', tab: 'work', workItem: 'apps' } }
  }

  const head = parts[0] || ''
  // Retired built-in scene (moved to a separate project) — send bookmarks home.
  if (parts.length === 1 && head === 'doodle') {
    return { kind: 'ok', loc: { area: 'home', tab: 'work', workItem: 'apps' } }
  }
  if (
    parts.length === 1 &&
    (head === 'access' ||
      head === 'agent' ||
      head === 'bots' ||
      head === 'vision' ||
      head === 'usage' ||
      head === 'contingency' ||
      head === 'cloud-agents' ||
      head === 'settings')
  ) {
    return { kind: 'ok', loc: { area: head, tab: 'work', workItem: 'apps' } }
  }
  if (parts.length === 1 && head === 'view') {
    return { kind: 'ok', loc: { area: 'homework', tab: 'view', workItem: 'apps' } }
  }
  if (parts.length === 1 && head === 'logs') {
    return { kind: 'ok', loc: { area: 'homework', tab: 'logs', workItem: 'apps' } }
  }

  if (head === 'factory') {
    if (parts.length === 1) {
      return { kind: 'ok', loc: { area: 'factory', tab: 'work', workItem: 'apps' } }
    }
    if (parts[1] === 'review' && parts.length === 3 && FACTORY_ID.test(parts[2] || '')) {
      return {
        kind: 'ok',
        loc: {
          area: 'factory',
          tab: 'work',
          workItem: 'apps',
          factoryRest: `review/${parts[2]}`,
        },
      }
    }
    if (FACTORY_ID.test(parts[1] || '')) {
      const floorId = parts[1]
      if (parts.length === 2) {
        return {
          kind: 'ok',
          loc: { area: 'factory', tab: 'work', workItem: 'apps', floorId },
        }
      }
      if (parts[2] === 'bots' && parts.length === 3) {
        return {
          kind: 'ok',
          loc: { area: 'factory', tab: 'work', workItem: 'apps', floorId, factoryRest: 'bots' },
        }
      }
      if (parts[2] === 'bots' && parts.length === 4 && FACTORY_ID.test(parts[3] || '')) {
        return {
          kind: 'ok',
          loc: {
            area: 'factory',
            tab: 'work',
            workItem: 'apps',
            floorId,
            factoryRest: `bots/${parts[3]}`,
          },
        }
      }
      if (parts[2] === 'review' && parts.length === 4 && FACTORY_ID.test(parts[3] || '')) {
        return {
          kind: 'ok',
          loc: {
            area: 'factory',
            tab: 'work',
            workItem: 'apps',
            floorId,
            factoryRest: `review/${parts[3]}`,
          },
        }
      }
    }
    return unknown()
  }

  if (head === 'work' || head === 'homework') {
    if (parts.length === 1) {
      return { kind: 'ok', loc: { area: 'homework', tab: 'work', workItem: 'apps' } }
    }
    if (parts.length !== 2) return unknown()
    const sub = parts[1] === 'cursor' ? 'chat' : parts[1]
    if (sub === 'view' || sub === 'logs') {
      return { kind: 'ok', loc: { area: 'homework', tab: sub, workItem: 'apps' } }
    }
    if (WORK_ITEMS.includes(sub as WorkItem)) {
      return { kind: 'ok', loc: { area: 'homework', tab: 'work', workItem: sub as WorkItem } }
    }
    return unknown()
  }

  return unknown()
}

export function serializeAppPath(loc: AppLocation): string {
  if (loc.area === 'home') return '/'
  if (loc.area === 'factory') {
    if (!loc.floorId && loc.factoryRest) return `/factory/${loc.factoryRest}`
    if (loc.floorId && loc.factoryRest) return `/factory/${loc.floorId}/${loc.factoryRest}`
    return loc.floorId ? `/factory/${loc.floorId}` : '/factory'
  }
  if (loc.area === 'access') return '/access'
  if (loc.area === 'agent') return '/agent'
  if (loc.area === 'bots') return '/bots'
  if (loc.area === 'vision') return '/vision'
  if (loc.area === 'usage') return '/usage'
  if (loc.area === 'contingency') return '/contingency'
  if (loc.area === 'cloud-agents') return '/cloud-agents'
  if (loc.area === 'settings') return '/settings'
  if (loc.tab === 'view') return '/view'
  if (loc.tab === 'logs') return '/logs'
  const item = WORK_ITEMS.includes(loc.workItem) ? loc.workItem : 'apps'
  return `/work/${item}`
}
