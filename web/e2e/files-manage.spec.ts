/**
 * Work → Files manage actions against a real Home Base (throwaway HOMEBASE_* dirs).
 * HB_URL + HB_FILES_ROOT (a registered project's path) + optional HB_FILES_PASSWORD.
 */
import { expect, test, type Page } from '@playwright/test'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

test.describe.configure({ timeout: 120_000 })

const PASSWORD = process.env.HB_FILES_PASSWORD || 'FilesManage-7c2e!'
const root = realpathSync(
  process.env.HB_FILES_ROOT ||
    (() => {
      throw new Error('HB_FILES_ROOT must point at the project path registered on the test server')
    })(),
)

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
  if (await create.isVisible()) {
    const inputs = page.locator('input')
    await inputs.nth(0).fill(PASSWORD)
    await inputs.nth(1).fill(PASSWORD)
    await create.click()
  } else {
    await page.locator('input[type="password"], input[type="text"]').first().fill(PASSWORD)
    await enter.click()
  }
  await expect(page.getByRole('button', { name: /^Enter$/ })).toBeHidden({ timeout: 30_000 })
}

const row = (page: Page, name: string) => page.locator('.hb-files-row', { hasText: name })

async function showList(page: Page) {
  const back = page.getByRole('button', { name: '← Files' })
  if (await back.isVisible().catch(() => false)) await back.click()
}

test('new, edit + save, rename, download, upload, replace, delete', async ({ page }, info) => {
  const tag = info.project.name
  const created = `notes-${tag}.md`
  const renamed = `renamed-${tag}.md`
  const upload = `up-${tag}.bin`
  const folder = `dir-${tag}`

  await signIn(page)
  await page.goto('/work/files')
  await expect(row(page, 'seed.txt')).toBeVisible({ timeout: 30_000 })

  // New file opens in the editor; Ctrl/⌘+S asks to save.
  await page.getByRole('button', { name: 'File', exact: true }).click()
  let dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'New file' })).toBeVisible()
  await dialog.getByRole('textbox').fill(created)
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('.cm-content')).toBeVisible()
  expect(existsSync(join(root, created))).toBe(true)
  await page.locator('.cm-content').click()
  await page.keyboard.type('hello files')
  await page.keyboard.press('Control+s')
  dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Are you sure?' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => readFileSync(join(root, created), 'utf8')).toBe('hello files')

  // Rename the open file from its bar; the editor follows it.
  await page.getByRole('button', { name: `More actions for ${created}` }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  dialog = page.getByRole('dialog')
  // The name stem is preselected, so typing keeps the extension.
  await expect(dialog.getByRole('textbox')).toBeFocused()
  await page.keyboard.type(`renamed-${tag}`)
  await expect(dialog.getByRole('textbox')).toHaveValue(renamed)
  await dialog.getByRole('button', { name: 'Rename' }).click()
  await expect(page.locator('.hb-files-path-nav')).toContainText(renamed)
  expect(existsSync(join(root, created))).toBe(false)
  expect(readFileSync(join(root, renamed), 'utf8')).toBe('hello files')

  // Download the open file.
  const fileDl = page.waitForEvent('download')
  await page.getByRole('button', { name: `Download ${renamed}` }).click()
  const got = await fileDl
  expect(got.suggestedFilename()).toBe(renamed)
  expect(readFileSync((await got.path())!, 'utf8')).toBe('hello files')

  // Upload, then upload again → replace prompt.
  await showList(page)
  const uploadInput = page.locator('.hb-files-actions input[type="file"]')
  await uploadInput.setInputFiles({
    name: upload,
    mimeType: 'application/octet-stream',
    buffer: Buffer.from([0, 1, 2, 0, 3]),
  })
  await expect(row(page, upload)).toBeVisible()
  expect([...readFileSync(join(root, upload))]).toEqual([0, 1, 2, 0, 3])
  await uploadInput.setInputFiles({
    name: upload,
    mimeType: 'application/octet-stream',
    buffer: Buffer.from([0, 9, 0]),
  })
  dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'Replace existing file?' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Replace' }).click()
  await expect.poll(() => [...readFileSync(join(root, upload))]).toEqual([0, 9, 0])

  // Binary files offer Download instead of the editor.
  await row(page, upload).click()
  await expect(page.getByText(/Binary file/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeVisible()

  // Delete from the row menu.
  await showList(page)
  await page.getByRole('button', { name: `Actions for ${upload}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: `Delete ${upload}?` })).toBeVisible()
  await dialog.getByRole('button', { name: 'Delete' }).click()
  await expect(row(page, upload)).toHaveCount(0)
  expect(existsSync(join(root, upload))).toBe(false)

  // New folder, download it as a tarball, then delete it.
  await page.getByRole('button', { name: 'Folder', exact: true }).click()
  dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').fill(folder)
  await dialog.getByRole('button', { name: 'Create' }).click()
  await expect(row(page, folder)).toBeVisible()
  await page.getByRole('button', { name: `Actions for ${folder}`, exact: true }).click()
  const dirDl = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: 'Download as .tar.gz' }).click()
  expect((await dirDl).suggestedFilename()).toBe(`${folder}.tar.gz`)
  await page.getByRole('button', { name: `Actions for ${folder}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(row(page, folder)).toHaveCount(0)
  expect(existsSync(join(root, folder))).toBe(false)

  // Deleting the open file clears the editor.
  await row(page, renamed).click()
  await expect(page.locator('.cm-content')).toContainText('hello files')
  await page.getByRole('button', { name: `More actions for ${renamed}` }).click()
  await page.getByRole('menuitem', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.locator('.cm-content')).toHaveCount(0)
  expect(existsSync(join(root, renamed))).toBe(false)
})

/**
 * iPhone soft keyboard: a shrunken visualViewport while a field is focused, and
 * Safari's tap order — mousedown blurs the field, then mouseup is hit-tested and
 * click goes to the common ancestor of both targets.
 */
test('rename submits when the tap dismisses the soft keyboard', async ({ page }, info) => {
  const tag = info.project.name
  const before = `kb-${tag}.txt`
  const after = `kb-renamed-${tag}.txt`
  rmSync(join(root, after), { force: true })
  writeFileSync(join(root, before), 'kb')

  await page.addInitScript(() => {
    if (sessionStorage.getItem('hb-fake-keyboard') !== '1') return
    const keyboard = 320
    const typing = () => /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '')
    const vv = new EventTarget()
    Object.defineProperty(vv, 'height', { get: () => window.innerHeight - (typing() ? keyboard : 0) })
    Object.defineProperty(vv, 'width', { get: () => window.innerWidth })
    Object.defineProperty(vv, 'offsetTop', { get: () => 0 })
    Object.defineProperty(window, 'visualViewport', { get: () => vv, configurable: true })
    const resize = () => setTimeout(() => vv.dispatchEvent(new Event('resize')), 50)
    document.addEventListener('focusin', resize)
    document.addEventListener('focusout', resize)
  })
  await signIn(page)
  await page.evaluate(() => sessionStorage.setItem('hb-fake-keyboard', '1'))
  await page.goto('/work/files')
  await showList(page)
  await page.getByRole('button', { name: `Actions for ${before}`, exact: true }).click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('textbox')).toBeFocused()
  await dialog.getByRole('textbox').click()
  await dialog.getByRole('textbox').fill(after)
  await expect(dialog.getByRole('textbox')).toHaveValue(after)
  await expect(page.locator('html')).toHaveAttribute('data-hb-keyboard', '')

  const landed = await page.evaluate(() => {
    const btn = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find(
      (b) => b.textContent?.trim() === 'Rename',
    )!
    const r = btn.getBoundingClientRect()
    const at = { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }
    btn.dispatchEvent(new PointerEvent('pointerdown', { ...at, pointerType: 'touch' }))
    btn.dispatchEvent(new MouseEvent('mousedown', at))
    ;(document.activeElement as HTMLElement | null)?.blur()
    const up = document.elementFromPoint(at.clientX, at.clientY)!
    up.dispatchEvent(new PointerEvent('pointerup', { ...at, pointerType: 'touch' }))
    up.dispatchEvent(new MouseEvent('mouseup', at))
    let common: Element | null = btn
    while (common && !common.contains(up)) common = common.parentElement
    common?.dispatchEvent(new MouseEvent('click', at))
    return btn.contains(up)
  })
  expect(landed).toBe(true)
  await expect(row(page, after)).toBeVisible()
  expect(existsSync(join(root, before))).toBe(false)
  expect(readFileSync(join(root, after), 'utf8')).toBe('kb')
  rmSync(join(root, after), { force: true })
})
