import { describe, expect, test } from 'bun:test'
import { folderLinkBreadcrumbs } from './folderLinkBreadcrumb'

describe('folderLinkBreadcrumbs', () => {
  const roots = ['/home/you', '/home/you/APP_PROJECTS']

  test('lists roots when current is empty', () => {
    expect(folderLinkBreadcrumbs(null, roots)).toEqual([
      { label: 'you', path: '/home/you' },
      { label: 'APP_PROJECTS', path: '/home/you/APP_PROJECTS' },
    ])
  })

  test('builds crumbs from matching root', () => {
    expect(
      folderLinkBreadcrumbs('/home/you/APP_PROJECTS/GENERAL/demo', roots),
    ).toEqual([
      { label: 'APP_PROJECTS', path: '/home/you/APP_PROJECTS' },
      { label: 'GENERAL', path: '/home/you/APP_PROJECTS/GENERAL' },
      { label: 'demo', path: '/home/you/APP_PROJECTS/GENERAL/demo' },
    ])
  })

  test('root alone is a single crumb', () => {
    expect(folderLinkBreadcrumbs('/home/you', roots)).toEqual([
      { label: 'you', path: '/home/you' },
    ])
  })
})
