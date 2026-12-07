import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.FACTORY_UI_BASE || 'http://127.0.0.1:18781'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'factory-phase1.spec.ts',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'line',
  use: {
    baseURL,
    headless: true,
    channel: 'chrome',
    trace: 'off',
    screenshot: 'only-on-failure',
    launchOptions: { args: ['--no-sandbox', '--disable-dev-shm-usage'] },
  },
  projects: [
    { name: 'chrome', use: { ...devices['Desktop Chrome'], channel: 'chrome' } },
  ],
})
