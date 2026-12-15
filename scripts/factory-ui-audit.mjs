#!/usr/bin/env node
/**
 * Boot Home Base on a throwaway runtime and run the UI checks against web/dist.
 * Uses the stub bot runtime. Does not read a Cursor key.
 *
 *   node scripts/factory-ui-audit.mjs
 *   node scripts/factory-ui-audit.mjs --ux   # phone + desktop interaction suite
 */
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const root = join(import.meta.dirname, '..')
const ux = process.argv.includes('--ux')
const home = join(tmpdir(), `hb-factory-ui-${process.pid}`)
const port = String(process.env.FACTORY_UI_PORT || '18781')
const base = `http://127.0.0.1:${port}`
const bun = process.env.BUN || join(process.env.HOME || '', '.bun/bin/bun')

rmSync(home, { recursive: true, force: true })
mkdirSync(join(home, '.runtime'), { recursive: true })
writeFileSync(
  join(home, '.runtime', 'legal.json'),
  JSON.stringify({ acceptedVersion: '1', acceptedAt: Date.now() }, null, 2) + '\n',
)

const server = spawn(bun, ['server/src/entry.ts'], {
  cwd: root,
  env: {
    ...process.env,
    HOMEBASE_HOME: home,
    HOMEBASE_RUNTIME: join(home, '.runtime'),
    HOMEBASE_PROJECTS: join(home, 'projects.json'),
    HOMEBASE_BOT_WORKSPACES_ROOT: join(home, 'bots'),
    HOMEBASE_PORT: port,
    HOMEBASE_HOST: '127.0.0.1',
    HB_BOT_RUNTIME: 'stub',
    HB_ALLOW_STUB_RUNTIME: '1',
    CURSOR_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

let log = ''
server.stdout.on('data', (d) => {
  log += d
})
server.stderr.on('data', (d) => {
  log += d
})

async function waitForServer() {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok || res.status === 401 || res.status === 200) return
    } catch {
      /* still booting */
    }
    if (server.exitCode != null) {
      throw new Error(`server exited ${server.exitCode}\n${log}`)
    }
    await delay(200)
  }
  throw new Error(`server did not listen on ${base}\n${log}`)
}

let code = 1
try {
  await waitForServer()
  const pw = spawn(
    'npx',
    ux
      ? ['playwright', 'test', 'factory-ux.spec.ts', 'console.spec.ts']
      : ['playwright', 'test', '--config', 'playwright.factory.config.ts'],
    {
      cwd: join(root, 'web'),
      env: { ...process.env, FACTORY_UI_BASE: base, HB_URL: base, HB_UX_WORKSPACES: home },
      stdio: 'inherit',
    },
  )
  code = await new Promise((resolve) => pw.on('exit', (c) => resolve(c ?? 1)))
} finally {
  server.kill('SIGTERM')
  await new Promise((resolve) => {
    if (server.exitCode != null) resolve(undefined)
    else server.once('exit', () => resolve(undefined))
  })
  await delay(300)
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch {
    /* the throwaway dir is outside the repo */
  }
}
process.exit(code)
