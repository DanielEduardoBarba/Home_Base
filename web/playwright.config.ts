import { defineConfig } from '@playwright/test'

const baseURL = process.env.HB_URL || 'http://127.0.0.1:13081'

export default defineConfig({
  testDir: './e2e',
  testMatch: ['factory-ux.spec.ts', 'console.spec.ts', 'folder-link.spec.ts', 'files-manage.spec.ts'],
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  outputDir: '/tmp/hb-playwright-results',
  use: {
    baseURL,
    channel: 'chrome',
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'phone', use: { viewport: { width: 390, height: 844 } } },
    { name: 'desktop', use: { viewport: { width: 1280, height: 800 } } },
  ],
})
