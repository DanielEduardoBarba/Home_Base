import { chromium } from 'playwright'
import { cloudAgentsFixtureHtml } from '../src/components/cloudAgentsLayout.ts'

const html = cloudAgentsFixtureHtml()
const browser = await chromium.launch({ headless: true })
const page = await browser.newPage()

function visible(box) {
  return Boolean(box && box.width > 0 && box.height > 0)
}

async function box(testId) {
  return page.locator(`[data-testid="${testId}"]`).boundingBox()
}

await page.setViewportSize({ width: 390, height: 844 })
await page.setContent(html, { waitUntil: 'domcontentloaded' })
const list390 = await box('ca-list')
const detail390 = await box('ca-detail')
if (!visible(list390) || visible(detail390)) {
  throw new Error(`390 expected list then hidden detail, list=${JSON.stringify(list390)} detail=${JSON.stringify(detail390)}`)
}
await page.locator('[data-testid="ca-row-ag_local"]').click()
const listAfter = await box('ca-list')
const detailAfter = await box('ca-detail')
const log390 = await box('ca-log')
if (visible(listAfter) || !visible(detailAfter) || !visible(log390)) {
  throw new Error('390 tap should show detail and log and hide the list')
}
await page.locator('[data-testid="ca-back"]').click()
const listBack = await box('ca-list')
const detailBack = await box('ca-detail')
if (!visible(listBack) || visible(detailBack)) {
  throw new Error('390 back should return to the list')
}
const archived = await page.locator('[data-testid="ca-archived"]').textContent()
if (archived?.trim() !== 'Archived') throw new Error(`expected Archived label, got ${archived}`)

await page.setViewportSize({ width: 1280, height: 800 })
const list1280 = await box('ca-list')
const detail1280 = await box('ca-detail')
const log1280 = await box('ca-log')
if (!visible(list1280) || !visible(detail1280) || !visible(log1280)) {
  throw new Error('1280 should show list, detail, and log together')
}
if (Math.abs((list1280?.width || 0) - 380) > 2) {
  throw new Error(`1280 list width should be 380, got ${list1280?.width}`)
}
if ((detail1280?.x || 0) < (list1280?.x || 0) + 370) {
  throw new Error('1280 detail should sit beside the list')
}

await browser.close()
console.log('cloud agents layout ok at 390 and 1280')
