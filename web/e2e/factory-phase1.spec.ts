/**
 * Factory phase 1 UI, headless against a locally booted server.
 * The server is started by scripts/factory-ui-audit.mjs with the stub runtime
 * (no Cursor key). Viewports 390 and 1280 cover F1-AC19 and F1-AC20.
 */
import { expect, test, type Page } from '@playwright/test'

const PASSWORD = 'Factory-Ui-Audit-1!'

async function csrf(page: Page): Promise<string> {
  const raw = await page.evaluate(() => document.cookie)
  const hit = raw.split('; ').find((part) => part.startsWith('hb_csrf='))
  if (!hit) throw new Error('missing csrf cookie')
  return decodeURIComponent(hit.slice('hb_csrf='.length))
}

async function postJson(page: Page, path: string, body: unknown) {
  const token = await csrf(page)
  const res = await page.evaluate(
    async ({ path, body, token }) => {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': token },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      return { ok: response.ok, status: response.status, text }
    },
    { path, body, token },
  )
  if (!res.ok) throw new Error(`${path} ${res.status} ${res.text}`)
  return JSON.parse(res.text) as Record<string, unknown>
}

async function signIn(page: Page) {
  // These checks cover the advanced Floor screens; simple mode is the default.
  await page.addInitScript(() => window.localStorage.setItem('hb-factory-mode', 'advanced'))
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
    await page.getByLabel('New password').fill(PASSWORD)
    await page.getByLabel('Confirm').fill(PASSWORD)
    await create.click()
  } else {
    await page.locator('input[type="password"], input[type="text"]').first().fill(PASSWORD)
    await enter.click()
  }
  await session
  await expect(page.getByTestId('factory-nav')).toBeVisible()
}

async function noHorizontalOverflow(page: Page) {
  const box = await page.evaluate(() => {
    const el = document.documentElement
    return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }
  })
  expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1)
}

test('factory scene, team, layout, and scrolling ledger', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await signIn(page)

  const order = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.hb-home-actions .hb-home-card')].map((el) =>
      el.className.includes('hb-home-card--')
        ? (el.className.match(/hb-home-card--([a-z]+)/) || [])[1]
        : '',
    )
    return cards
  })
  expect(order.indexOf('work')).toBeGreaterThanOrEqual(0)
  expect(order.indexOf('work')).toBeLessThan(order.indexOf('factory'))
  expect(order.indexOf('factory')).toBeLessThan(order.indexOf('bots'))
  expect(order.indexOf('bots')).toBeLessThan(order.indexOf('agent'))

  await page.getByTestId('factory-nav').click()
  const empty = page.getByTestId('factory-empty')
  const rows = page.getByTestId('factory-floor-row')
  await expect(empty.or(rows.first())).toBeVisible()
  if (await rows.count()) {
    await expect(rows.first()).toBeVisible()
  } else {
    await expect(empty).toBeVisible()
  }
  await expect(page.getByTestId('factory-create')).toBeVisible()
  await noHorizontalOverflow(page)

  const stamp = Date.now().toString().slice(-6)
  const floorName = `Audit Floor ${stamp}`
  const capName = `Cap Display ${stamp}`
  await page.getByTestId('factory-create').click()
  const devcon = page.getByRole('checkbox', { name: /DevCon1 Floor/ })
  await expect(devcon).toBeChecked()
  await page.getByLabel('Name', { exact: true }).fill(floorName)
  await page.getByLabel('Idea', { exact: true }).fill('Headless acceptance for the Factory scene')
  await page.getByTestId('factory-create-submit').click()
  await expect(page.getByTestId('floor-header')).toBeVisible()
  await expect(page.getByTestId('floor-team-bot').filter({ hasText: 'Floor Manager' })).toBeVisible()
  await expect(page.getByTestId('floor-percent')).toContainText('0')
  await expect(page.getByTestId('floor-eta')).toContainText(/unknown/i)
  await expect(page.getByText('Not started').first()).toBeVisible()
  await noHorizontalOverflow(page)

  await page.getByTestId('floor-settings-open').click()
  await expect(page.getByRole('dialog', { name: 'Floor settings' })).toBeVisible()
  await page.keyboard.press('Escape')

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByTestId('floor-settings-open').click()
  await expect(page.locator('.hb-factory-settings-pop')).toBeVisible()
  await noHorizontalOverflow(page)
  await page.getByTestId('floor-settings-open').click()

  const floorId = new URL(page.url()).pathname.split('/').filter(Boolean)[1]
  expect(floorId).toBeTruthy()
  // Floor created, Floor Manager created, and Auditor created.
  await expect(page.getByTestId('floor-ledger-row')).toHaveCount(3, { timeout: 15_000 })
  await expect(page.getByText('Auditor created')).toBeVisible()
  const noteCount = 20
  for (let i = 0; i < noteCount; i++) {
    await postJson(page, `/api/factory/floors/${floorId}/ledger/notes`, {
      text: `Scroll fixture row ${i} — long enough to wrap inside the ledger`,
    })
  }
  await page.reload()
  await expect(page.getByTestId('floor-ledger-row')).toHaveCount(3 + noteCount, { timeout: 15_000 })
  expect(page.viewportSize()).toEqual({ width: 1280, height: 800 })
  const ledger = page.getByTestId('floor-ledger')
  const metrics = await ledger.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    overflowY: getComputedStyle(el).overflowY,
  }))
  expect(metrics.overflowY).toBe('auto')
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)
  expect(metrics.clientHeight).toBeLessThanOrEqual(Math.min(24 * 16, Math.round(800 * 0.45)) + 2)
  await noHorizontalOverflow(page)

  await page.getByTestId('floor-signoff-open').click()
  const signoff = page.getByRole('dialog', { name: 'QA / Ops sign-off' })
  await expect(signoff.getByText('A bot cannot sign.')).toBeVisible()
  await signoff.getByRole('button', { name: 'Record sign-off' }).click()
  await expect(signoff).toBeVisible()
  await signoff.getByLabel('QA or Ops report').fill('reports/qa-audit.txt')
  await signoff.getByRole('button', { name: 'Record sign-off' }).click()
  await expect(page.getByTestId('floor-stage-feasibility')).toContainText('Done')
  await expect(page.getByTestId('floor-percent')).toHaveText('5% verified')

  const registered = (await postJson(page, `/api/factory/floors/${floorId}/items`, {
    stage: 'build',
    items: [{ label: 'handler', weight: 1 }],
  })) as { items: Array<{ id: string }> }
  const itemId = registered.items[0]?.id
  expect(itemId).toBeTruthy()
  await postJson(page, `/api/factory/floors/${floorId}/signoffs`, {
    stage: 'build',
    itemId,
    role: 'qa',
    verdict: 'pass',
    evidence: [{ type: 'report', kind: 'qa_report', ref: 'reports/qa-audit.txt' }],
  })
  await page.reload()
  await expect(page.getByTestId('floor-percent')).toHaveText('40% verified')

  await postJson(page, '/api/factory/floors', {
    name: capName,
    idea: 'spend cap is a label only',
    isDevcon1: false,
    spendCap: { value: 1 },
  })
  await page.goto('/factory')
  const capRow = page.getByTestId('factory-floor-row').filter({ hasText: capName })
  await expect(capRow).toContainText('Spend cap 1')
  await expect(capRow.locator('[aria-label="Blocked"]')).toHaveCount(0)

  await page.getByRole('button', { name: 'Home' }).click()
  await expect(page.getByTestId('factory-nav')).toBeVisible()
  await page.locator('.hb-home-card--bots').click()
  await expect(page.getByText(floorName)).toHaveCount(0)
  await expect(page.getByText('Floor Manager')).toHaveCount(0)
  await expect(page.getByText(capName)).toHaveCount(0)

  await page.getByRole('button', { name: 'Home dashboard' }).click()
  await expect(page.getByTestId('factory-nav')).toBeVisible()
  await page.locator('.hb-home-card--work').click()
  await expect(page.getByRole('button', { name: 'Apps' })).toBeVisible()
  await expect(page.getByText('No webhook jobs yet.')).toBeVisible()
  await expect(page.getByText(floorName)).toHaveCount(0)
  await expect(page.getByText('Floor Manager')).toHaveCount(0)
})
