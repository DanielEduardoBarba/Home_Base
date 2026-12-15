import { expect, test, type Page } from '@playwright/test'

// These tests need only the static web app. No device, account, or agent operations.
test.describe.configure({ timeout: 35_000 })

const project = {
  id: 'notes',
  name: 'Field Notes',
  path: '/projects/notes',
  ports: [],
  sessions: [],
  actions: [],
}
const runs = [
  { id: 'local', name: 'Map tiles', status: 'ACTIVE', homebase: true },
  { id: 'external', name: 'Paths', status: 'ARCHIVED', homebase: false },
]

test.beforeEach(async ({ page }) => {
  const fixtures: Record<string, unknown> = {
    '/api/auth/status': {
      initialized: true,
      passwordSet: true,
      legal: { accepted: true, version: '1' },
    },
    '/api/auth/session': {
      authenticated: true,
      csrfToken: 'fixture',
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
    '/api/server/identity': { displayName: 'Home Base', suggestedName: 'Home Base' },
    '/api/legal': { accepted: true, version: '1' },
    '/api/app-pin/status': { enabled: false, locked: false, idleMs: 300000 },
    '/api/onboarding': { complete: true },
    '/api/projects': { projects: [project] },
    '/api/projects/notes/fs': { entries: [{ type: 'dir', name: 'Maps', path: 'Maps' }] },
    '/api/projects/notes/git': {
      branch: 'main',
      ahead: 0,
      behind: 0,
      changed: [],
      commits: [],
      stash: [],
    },
    '/api/home-access': { widgets: [] },
    '/api/browser/status': { running: false },
    '/api/bots/activity': { bots: {}, groups: {} },
    '/api/bots/settings': { defaultModel: 'auto', collabLevel: 3, reasoningDepth: 3 },
    '/api/bots/scout/routines': { routines: [] },
    '/api/health': { ok: true, cursorConfigured: true, version: '1' },
    '/api/notifications': { items: [], total: 0, unread: 0 },
    '/api/cloud-agents/settings': { aiProvider: 'cursor' },
    '/api/cloud-agents': { agents: runs },
    '/api/cloud-agents/local': runs[0],
    '/api/cloud-agents/local/log': { result: 'Preparing map' },
    '/api/cloud-agents/external': runs[1],
    '/api/cloud-agents/external/log': { result: 'Finished' },
    '/api/cursor/models': {
      configured: true,
      default: 'auto',
      models: [
        { id: 'auto', displayName: 'Auto' },
        { id: 'test', displayName: 'Test model' },
      ],
    },
    '/api/recursive/settings': {
      settings: { requireChecklistApproval: false, defaultForNewChats: false },
    },
    '/api/ws-ticket': { ticket: 'fixture' },
  }
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({ json: fixtures[path] ?? { items: [], entries: [], jobs: [] } })
  })
  await page.routeWebSocket('**/ws/**', (socket) => {
    if (!socket.url().includes('/ws/cursor')) return
    socket.send(
      JSON.stringify({
        type: 'workspace',
        activeId: 'one',
        configured: true,
        approvalPolicy: 'ask',
        tabs: ['one', 'two'].map((id) => ({ id, title: id, cwd: '', messages: [] })),
      }),
    )
  })
})

async function checkWidth(page: Page) {
  const overflow = await page
    .locator('main, .hb-dialog-panel, .hb-topbar, .hb-nav-dock, .hb-surface')
    .evaluateAll((els) =>
      els
        .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className),
    )
  expect(overflow).toEqual([])
}

test('Home and Settings remember presentation, disclosure and return focus', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('factory-nav')).toBeVisible()
  await expect(page.locator('.hb-home-card--access')).toHaveCount(0)
  await page.getByRole('button', { name: 'Compact list' }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const search = page.getByRole('searchbox', { name: 'Search settings' })
  await search.fill('vision browser')
  await expect(page.locator('.hb-settings-row')).toHaveCount(1)
  await expect(page.locator('.hb-settings-row')).toContainText('MCP Server')
  await search.fill('show access')
  const appearance = page.getByRole('button', { name: /Appearance/ })
  await appearance.click()
  await page.getByRole('button', { name: 'Day', exact: true }).click()
  await page.getByRole('switch', { name: /Show Home Access/ }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(appearance).toBeFocused()
  await expect(search).toHaveValue('show access')
  await page.getByRole('button', { name: 'Home dashboard' }).click()
  await expect(page.getByRole('button', { name: 'Compact list' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(page.locator('.hb-home-card--access')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'day')
  await checkWidth(page)
  await page.getByRole('button', { name: 'Alerts' }).click()
  await page.getByRole('button', { name: 'History' }).click()
  await expect(page.getByRole('dialog', { name: 'Alert history' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('button', { name: 'Alerts' })).toBeFocused()
})

test('Chat options preserve mode, model, recursive review and confirmation focus', async ({
  page,
}) => {
  await page.goto('/work/chat')
  await expect(page.getByRole('button', { name: 'Delete two' })).toBeVisible()
  const options = page.getByRole('button', { name: 'Chat options', exact: true })
  await options.click()
  const sheet = page.getByRole('dialog', { name: 'Chat options' })
  await sheet.getByRole('button', { name: 'Plan', exact: true }).click()
  await sheet.getByLabel('Model', { exact: true }).selectOption('test')
  await expect(sheet.getByTestId('recursive-review-toggle')).toBeDisabled()
  await sheet.getByTestId('recursive-toggle').click()
  await sheet.getByTestId('recursive-review-toggle').click()
  await expect(sheet.getByTestId('recursive-review-toggle')).toHaveAttribute('aria-checked', 'true')
  await expect(sheet.getByRole('button', { name: /Ask before tools/ })).toBeVisible()
  await checkWidth(page)
  await page.keyboard.press('Escape')
  await expect(options).toBeFocused()
  await expect(options).toContainText('Plan')
  await expect(options).toContainText('Test model')
  await expect(options).toContainText('Recursive')
  const remove = page.getByRole('button', { name: 'Delete two' })
  await remove.click()
  await expect(page.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(remove).toBeFocused()
  const folder = page.getByRole('button', { name: 'Folder…' })
  await folder.click()
  const picker = page.getByRole('dialog', { name: 'Choose folder' })
  await expect(picker.getByRole('button', { name: /Maps/ })).toBeVisible()
  await picker.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('dialog', { name: 'New chat' })).toContainText('Whole app')
  await page.keyboard.press('Escape')
  await expect(folder).toBeFocused()
  const nav = page.getByRole('navigation', { name: 'Primary' })
  await page.setViewportSize({ width: 320, height: 680 })
  await nav.getByRole('button', { name: 'More' }).click()
  await nav.getByRole('button', { name: 'Git' }).click()
  await expect(page).toHaveURL(/\/work\/git$/)
  await page.goBack()
  await expect(options).toContainText('Recursive')
})

test('Fullscreen browser stays inside the chat workflow without taking control', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('hb-ui-show-access', '1'))
  await page.route('**/api/browser/status', (route) =>
    route.fulfill({
      json: { running: true, controller: 'agent', url: 'about:blank' },
    }),
  )
  await page.goto('/access')
  await page.getByRole('button', { name: 'Open chat' }).click()
  const expand = page.getByRole('button', { name: 'Fullscreen', exact: true })
  await expand.click()
  const viewer = page.getByRole('dialog', { name: 'Isolated Chrome fullscreen' })
  await expect(viewer.getByRole('button', { name: 'Exit full' })).toBeFocused()
  await expect(viewer.getByRole('button', { name: 'Take control' })).toBeVisible()
  await viewer.getByText('Waiting for live frames…').click()
  await expect(viewer).toContainText('AI driving')
  await page.keyboard.press('Escape')
  await expect(expand).toBeFocused()
  await expect(page.getByRole('button', { name: 'Chat options', exact: true })).toBeVisible()
  await checkWidth(page)
})

test('Bot menus support keyboard navigation and switching profile sections', async ({ page }) => {
  const bot = {
    id: 'scout',
    name: 'Scout',
    color: '#52dbe7',
    avatar: 'S',
    slug: 'scout',
    label: 'Map editor',
    instructions: 'Check field notes.',
    skills: {},
    projectId: 'notes',
    primaryChatId: 'one',
    workspacePath: project.path,
  }
  await page.route('**/api/bots', (route) =>
    route.fulfill({
      json: { sections: [], bots: [bot], groups: [], root: '/projects', defaultModel: 'auto' },
    }),
  )
  await page.goto('/bots')
  const more = page.getByRole('button', { name: 'More for Scout' })
  await more.click()
  await expect(page.getByRole('menuitem', { name: 'Profile' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: 'Customize' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  await more.click()
  await page.getByRole('menuitem', { name: 'Profile' }).click()
  const profile = page.getByRole('dialog', { name: 'Scout' })
  await expect(profile).toContainText(bot.instructions)
  await profile.getByLabel('Profile section').selectOption('customize')
  await expect(profile.getByLabel('Name', { exact: true })).toHaveValue('Scout')
  await checkWidth(page)
  await profile.getByRole('button', { name: 'Chat' }).click()
  await expect(page.getByRole('textbox', { name: 'Message Scout' })).toBeVisible()
  await checkWidth(page)
})

test('Cloud Agent detail keeps outside runs read only and launch within reach', async ({
  page,
}) => {
  await page.goto('/cloud-agents')
  await page.getByTestId('ca-row-local').click()
  await expect(page.getByTestId('ca-log')).toContainText('Preparing map')
  await page.getByRole('button', { name: 'Follow up' }).click()
  await expect(page.getByLabel('Follow-up prompt')).toBeFocused()
  await page.keyboard.press('Escape')
  if (await page.getByTestId('ca-back').isVisible()) await page.getByTestId('ca-back').click()
  await page.getByTestId('ca-row-external').click()
  await expect(page.getByTestId('ca-log')).toHaveText('Finished')
  await expect(page.getByText(/Read only\./)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Follow up' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Cancel' })).toHaveCount(0)
  const launch = page.getByTestId('ca-launch')
  await launch.click()
  await expect(page.getByLabel('Repository URL')).toBeFocused()
  await checkWidth(page)
  await page.keyboard.press('Escape')
  await expect(launch).toBeFocused()
})
