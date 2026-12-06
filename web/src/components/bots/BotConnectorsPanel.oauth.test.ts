import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OAUTH_WRITE_BLOCK_NOTE } from '../../lib/oauthWriteBlockNote'

describe('OAuth write-block note in the connectors panel', () => {
  test('the panel shows the shared note and an allow toggle for OAuth connectors; CSS wraps at 390px', () => {
    const src = readFileSync(join(import.meta.dir, 'BotConnectorsPanel.tsx'), 'utf8')
    expect(src).toContain('hb-bots-oauth-write-note')
    expect(src).toContain('{OAUTH_WRITE_BLOCK_NOTE}')
    expect(src).toContain('Allow send, write and post tools on this OAuth connector')
    expect(src).toContain('allowOauthWrites')
    expect(OAUTH_WRITE_BLOCK_NOTE).toContain('read-only')
    const css = readFileSync(join(import.meta.dir, '../../app/globals.css'), 'utf8')
    expect(css).toMatch(/\.hb-bots-oauth-write-note[^}]*overflow-wrap: anywhere/)
  })
})
