/**
 * Work-dock Link folder against a real Home Base (throwaway HOMEBASE_* dirs).
 * Boot like factory-ui-audit.mjs: HB_URL + HB_FOLDER_LINK_ALLOW (+ password).
 */
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

test.describe.configure({ timeout: 90_000 })

const PASSWORD = process.env.HB_FOLDER_LINK_PASSWORD || 'FolderLink-9d1b!'
const allowRootRaw =
  process.env.HB_FOLDER_LINK_ALLOW ||
  (() => {
    throw new Error('HB_FOLDER_LINK_ALLOW must point at the allow root used by the test server')
  })()
const allowRoot = realpathSync(allowRootRaw)
const childName = 'my-cool-app'
const childPath = join(allowRoot, childName)
const allowLabel = basename(allowRoot)

async function signIn(page: Page) {
  await page.goto('/')
  const agree = page.getByRole('button', { name: /I agree/i })
  if (await agree.isVisible().catch(() => false)) {
    await page.getByRole('checkbox').check()
    await agree.click()
  }
  const create = page.getByRole('button', { name: /Create password/i })
  const enter = page.getByRole('button', { name: /^Enter$/ })
  await expect(create.or(enter)).toBeVisible({ timeout: 30_000 })
  const creating = await create.isVisible()
  const session = page.waitForResponse((res) => {
    const path = new URL(res.url()).pathname
    return (path === '/api/auth/bootstrap' || path === '/api/login') && res.ok()
  })
  if (creating) {
    const inputs = page.locator('input')
    await inputs.nth(0).fill(PASSWORD)
    await inputs.nth(1).fill(PASSWORD)
    await create.click()
  } else {
    await page.locator('input[type="password"], input[type="text"]').first().fill(PASSWORD)
    await enter.click()
  }
  await session
}

async function holdRemove(page: Page) {
  const btn = page.getByRole('button', { name: 'Remove', exact: true }).first()
  await expect(btn).toBeVisible()
  const box = await btn.boundingBox()
  expect(box).toBeTruthy()
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(1400)
  await page.mouse.up()
}

test.beforeAll(() => {
  mkdirSync(childPath, { recursive: true })
  writeFileSync(join(childPath, 'README.md'), 'folder-link e2e\n')
})

test('Work dock browse, link, and unlink an existing folder', async ({ page }) => {
  await signIn(page)
  await page.goto('/work/apps')
  await page.getByRole('button', { name: 'New workspace' }).first().click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'New workspace' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Link folder', exact: true }).click()

  // Browse roots → allow root → child. Prefer full-width child rows (not crumbs).
  const childRow = (name: string) =>
    dialog.locator('button.w-full.text-left', { hasText: name }).first()
  await expect(childRow(allowLabel)).toBeVisible({ timeout: 15_000 })
  await childRow(allowLabel).click()
  await expect(childRow(childName)).toBeVisible({ timeout: 10_000 })
  await childRow(childName).click()
  await expect(dialog.locator('#hb-add-path')).toHaveValue(childPath)

  // Also exercise search (controlled input → pressSequentially).
  await dialog.locator('#hb-folder-search').click()
  await dialog.locator('#hb-folder-search').fill('')
  await dialog.locator('#hb-folder-search').pressSequentially('cool', { delay: 20 })
  await expect(dialog.getByRole('button', { name: 'Search', exact: true })).toBeEnabled({
    timeout: 10_000,
  })
  await dialog.getByRole('button', { name: 'Search', exact: true }).click()
  await expect(dialog.locator('button.w-full.text-left', { hasText: /my-cool-app/ }).first()).toBeVisible({
    timeout: 10_000,
  })
  await dialog.locator('button.w-full.text-left', { hasText: /my-cool-app/ }).first().click()
  await expect(dialog.locator('#hb-add-path')).toHaveValue(childPath)

  await dialog.getByRole('button', { name: 'Continue' }).click()
  // Step 1: Own project without Chat wire-up → primary label is "Link folder".
  await expect(dialog.getByText('How to integrate')).toBeVisible({ timeout: 10_000 })
  const askChat = dialog.getByRole('checkbox', { name: /Ask Chat to wire it/i })
  if (await askChat.isChecked().catch(() => false)) await askChat.uncheck()
  await dialog.getByRole('button', { name: 'Link folder', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  await expect(page.getByText(childName).first()).toBeVisible({ timeout: 15_000 })

  // Unlink: hold Remove; empty Work state proves registry drop (msg vanishes when last app goes).
  const deleted = page.waitForResponse(
    (res) =>
      res.request().method() === 'DELETE' &&
      /\/api\/projects\//.test(new URL(res.url()).pathname) &&
      res.ok(),
  )
  await holdRemove(page)
  await deleted
  await expect(page.getByText('No apps yet.')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText(childName)).toHaveCount(0)
})
