/**
 * Factory UI at phone (390×844) and desktop (1280×800).
 * Run against a throwaway runtime with node scripts/factory-ui-audit.mjs --ux.
 * Needs a local Home Base with HB_BOT_RUNTIME=stub and HB_ALLOW_STUB_RUNTIME=1.
 * Password is created on first run (localhost) and reused after that.
 */
import { expect, test, type Page } from '@playwright/test'

const PASSWORD = process.env.HB_UX_PASSWORD || 'UxPass-9d1b!'

async function pageOverflow(page: Page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
}

async function csrf(page: Page): Promise<string> {
  const raw = await page.evaluate(() => document.cookie)
  const hit = raw.split('; ').find((part) => part.startsWith('hb_csrf='))
  if (!hit) throw new Error('missing csrf cookie')
  return decodeURIComponent(hit.slice('hb_csrf='.length))
}

async function signIn(page: Page) {
  await page.goto('/')
  const agree = page.getByRole('button', { name: /I agree/i })
  if (await agree.isVisible().catch(() => false)) {
    await page.getByRole('checkbox').check()
    await agree.click()
  }
  const create = page.getByRole('button', { name: /Create password/i })
  const enter = page.getByRole('button', { name: /^Enter$/ })
  await expect(create.or(enter)).toBeVisible()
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
  await expect(page.getByTestId('factory-nav')).toBeVisible()
}

async function seedNotesProject(page: Page) {
  const token = await csrf(page)
  const folder = `notes-${Date.now().toString().slice(-8)}`
  const res = await page.evaluate(
    async ({ token, folder, parentPath }) => {
      const response = await fetch('/api/workspaces/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': token },
        body: JSON.stringify({
          parentPath,
          folderName: folder,
          displayName: 'Notes',
        }),
      })
      const text = await response.text()
      return { ok: response.ok, status: response.status, text }
    },
    { token, folder, parentPath: process.env.HB_UX_WORKSPACES || '/tmp' },
  )
  if (!res.ok) throw new Error(`seed Notes ${res.status} ${res.text}`)
}

test('factory screens: create, cap, progress, ledger, settings, sign-off', async ({ page }, testInfo) => {
  const errors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  page.on('pageerror', (err) => errors.push(String(err)))

  await signIn(page)
  await seedNotesProject(page)
  await page.getByTestId('factory-nav').click()
  await expect(page.getByRole('heading', { name: 'Factory' })).toBeVisible()
  const empty = page.getByTestId('factory-empty')
  await expect(empty.or(page.getByTestId('factory-floor-row').first())).toBeVisible()
  if (await empty.count()) {
    await expect(empty).toContainText('Floor Manager')
  } else {
    await expect(page.getByTestId('factory-floor-row').first()).toBeVisible()
  }

  const overflowEmpty = await pageOverflow(page)
  expect(overflowEmpty.scrollWidth).toBeLessThanOrEqual(overflowEmpty.clientWidth + 1)

  await page.getByTestId('factory-create').click()
  await expect(page.getByRole('heading', { name: 'New Floor' })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'DevCon1 Floor' })).toBeChecked()
  await expect(page.getByText(/Diamond 2/)).toBeVisible()
  const target = page.getByLabel('Target workspace')
  await expect(target).toBeVisible()
  const labels = await target.locator('option').allTextContents()
  expect(labels.join(' ')).not.toMatch(/home base/i)
  expect(labels.join(' ')).not.toMatch(/\bfm-|\bfx-/)
  expect(labels.join(' ')).toMatch(/Notes/)
  const nameBox = page.getByLabel('Name', { exact: true })
  await expect(nameBox).toBeVisible()
  const nameBoxStyle = await nameBox.evaluate((el) => getComputedStyle(el).borderTopWidth)
  expect(nameBoxStyle).not.toBe('0px')

  const stamp = `${testInfo.project.name}-${Date.now().toString().slice(-6)}`
  await nameBox.fill(`Notes ${stamp}`)
  await page.getByLabel('Idea').fill('A notes app for the Factory UX pass.')
  await page.getByLabel('Spend cap', { exact: true }).fill('25')
  await page.getByTestId('factory-create-submit').click()

  await expect(page.getByTestId('floor-header')).toBeVisible()
  await expect(page.getByTestId('floor-team-bot').first()).toContainText('Floor Manager')
  const focus = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Development focus' }) })
  await expect(focus).toContainText('No claim yet')
  await expect(focus).not.toContainText(/· Floor Manager ·/)
  await expect(page.getByTestId('floor-header')).toContainText('Spend cap 25')
  await expect(page.getByTestId('floor-header')).toContainText('display only')
  await expect(page.getByText('Scroll sideways for all 11 stages.')).toBeVisible()
  const current = page.getByTestId('floor-stage-feasibility')
  const last = page.getByTestId('floor-stage-diamond2')
  await current.press('ArrowRight')
  await expect(page.getByTestId('floor-stage-spec1')).toBeFocused()
  await page.keyboard.press('End')
  await expect(last).toBeFocused()
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  await expect(last).toBeInViewport({ ratio: 0.95 })
  await expect(current).toHaveAttribute('aria-current', 'step')
  await page.keyboard.press('Home')
  await expect(current).toBeFocused()
  const jump = page.getByLabel('Jump to', { exact: true })
  await jump.selectOption('floor-log')
  await expect(page.getByRole('region', { name: 'Ledger', exact: true })).toBeFocused()
  await expect(page.getByTestId('floor-ledger')).toBeInViewport()
  await expect(page.getByTestId('floor-ledger')).toBeVisible()
  await expect(page.getByTestId('floor-ledger-row').first()).toBeVisible()
  const filters = page.getByRole('button', { name: /^Filters/ })
  await filters.click()
  await page.getByLabel('Filter by stage').selectOption('build')
  await expect(filters).toContainText('(1)')
  await page.getByRole('button', { name: 'Reset filters' }).click()
  await expect(page.getByLabel('Filter by stage')).toHaveValue('')
  await filters.click()

  await jump.selectOption('floor-criteria')
  await page.getByRole('textbox', { name: 'Criterion', exact: true }).fill('Login screen')
  await page.getByRole('button', { name: 'Add criterion' }).click()
  await expect(page.getByText('Login screen · Build · open')).toBeVisible()

  const phase3 = page.getByTestId('phase3-panel')
  await jump.selectOption('floor-design')
  await expect(phase3.locator('summary')).toBeFocused()
  await expect(phase3.getByLabel('Go to')).toBeInViewport()
  for (const name of ['Spec stage', 'Design pack', 'Style playground', 'Screenshot judge', 'Vision model judge']) {
    const box = phase3.getByRole('checkbox', { name })
    await box.click()
    await expect(box).toBeChecked()
  }
  await phase3.locator('summary').click()

  const signoff = page.getByRole('dialog', { name: 'QA / Ops sign-off' })
  const stage = signoff.getByRole('combobox', { name: 'Stage' })
  const item = signoff.getByRole('combobox', { name: 'Item' })
  const report = signoff.getByRole('textbox', { name: /QA or Ops report/i })
  const record = signoff.getByRole('button', { name: 'Record sign-off' })
  await page.getByTestId('floor-signoff-open').click()
  await expect(signoff.getByRole('heading', { name: /sign-off/i })).toBeVisible()
  await expect(stage.getByRole('option').first()).toHaveText(/Feasibility/)
  await item.selectOption({ label: 'Login screen · Build · open' })
  await expect(stage).toHaveValue('build')
  await report.fill('reports/qa-ux.txt')
  await record.click()
  await expect(page.getByText('Login screen · Build · verified')).toBeVisible()
  await expect(page.getByTestId('floor-percent')).not.toHaveText(/^0%/)

  await page.getByTestId('floor-signoff-open').click()
  await signoff.getByLabel('Verdict').selectOption('fail')
  await item.selectOption({ label: 'Login screen · Build · verified' })
  await signoff.getByLabel('Reason').fill('Layout still overflows')
  await report.fill('reports/qa-ux-fail.txt')
  await record.click()
  await expect(page.getByTestId('floor-header').getByRole('status')).toContainText('Layout still overflows')
  await expect(page.getByTestId('floor-ledger')).toContainText('Layout still overflows')
  const ledgerAfterFail = await page.getByTestId('floor-ledger').innerText()
  expect(ledgerAfterFail.split('Layout still overflows').length - 1).toBe(1)

  await page.getByTestId('floor-signoff-open').click()
  await signoff.getByLabel('Verdict').selectOption('reopen')
  await item.selectOption({ label: 'Login screen · Build · failed' })
  await signoff.getByLabel('Reason').fill('Needs another pass')
  await report.fill('reports/qa-ux-reopen.txt')
  await record.click()
  await expect(page.getByText('Login screen · Build · open')).toBeVisible()
  await expect(page.getByTestId('floor-ledger')).toContainText('Criterion reopened')

  await page.getByTestId('floor-settings-open').click()
  const settings = page
    .getByRole('dialog', { name: 'Floor settings' })
    .or(page.getByRole('region', { name: 'Floor settings' }))
  await expect(settings).toBeVisible()
  await settings.getByLabel('Sections').selectOption({ label: 'Merge and release' })
  await expect(settings.getByRole('heading', { name: 'Merge and release' })).toBeInViewport()
  await expect(settings.getByRole('button', { name: 'Close' })).toBeInViewport()
  if (testInfo.project.name === 'desktop') {
    const covered = await page.evaluate(() => {
      const panel = document.querySelector('.hb-factory-settings-pop')
      const ledger = document.querySelector('[data-testid="floor-ledger"]')
      if (!panel || !ledger) return true
      const a = panel.getBoundingClientRect()
      const b = ledger.getBoundingClientRect()
      return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    })
    expect(covered).toBe(false)
  }
  await settings.getByTestId('toggle-autoMergeDevelopmentGrok').getByRole('switch').click()
  const confirmHeading = page.getByRole('heading', { name: /auto-merge to development_grok/i })
  await expect(confirmHeading).toBeVisible()
  if (testInfo.project.name === 'phone') {
    await page.keyboard.press('Escape')
    await expect(confirmHeading).toHaveCount(0)
    await expect(page.getByRole('dialog', { name: 'Floor settings' })).toBeVisible()
    await expect(settings.getByTestId('toggle-autoMergeDevelopmentGrok').getByRole('switch')).toBeFocused()
    // IosToggle intentionally ignores a second tap for 450 ms.
    await page.waitForTimeout(500)
    await settings.getByTestId('toggle-autoMergeDevelopmentGrok').getByRole('switch').click()
    await expect(confirmHeading).toBeVisible()
  }
  await page.getByRole('button', { name: 'Confirm enable' }).click()
  await expect(page.getByTestId('floor-ledger')).toContainText('Setting changed')

  if (testInfo.project.name === 'desktop') {
    await page.keyboard.press('Escape')
    await expect(page.getByRole('region', { name: 'Floor settings' })).toHaveCount(0)
  } else {
    await page.getByRole('button', { name: 'Close' }).click()
    await expect(page.getByRole('dialog', { name: 'Floor settings' })).toHaveCount(0)
  }

  const name = page.getByRole('textbox', { name: 'Bot name' })
  await expect(name).toBeVisible()
  for (let i = 0; i < 12; i++) {
    if (await page.getByText(/12 Factory Bots is the maximum/i).count()) break
    await page.getByLabel('Role').selectOption('developer')
    if (i > 0) await name.fill(`Dev ${i}`)
    await page.getByRole('button', { name: 'Add bot' }).click()
    await expect(page.getByTestId('floor-team-bot')).toHaveCount(i + 2)
  }
  await expect(page.getByText(/12 Factory Bots is the maximum/i)).toBeVisible()
  await expect(page.getByTestId('floor-team-bot')).toHaveCount(12)

  await page.getByTestId('floor-archive').click()
  await expect(page.getByRole('heading', { name: 'Archive this Floor?' })).toBeVisible()
  await page.getByTestId('floor-archive-confirm').click()
  await expect(page.getByTestId('floor-restore')).toBeVisible()
  await page.getByTestId('floor-restore').click()
  await expect(page.getByTestId('floor-archive')).toBeVisible()

  const overflowFloor = await pageOverflow(page)
  expect(overflowFloor.scrollWidth).toBeLessThanOrEqual(overflowFloor.clientWidth + 1)

  const noisy = errors.filter(
    (line) => !/favicon|Download the React DevTools|webpack-hmr|Failed to load resource/i.test(line),
  )
  expect(noisy).toEqual([])
})
