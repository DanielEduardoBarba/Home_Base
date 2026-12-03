import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hubRowCopy, modelPathFromText, panelMode, shortSha, type FormaStatus } from './formaApi'

const st = (enabled: boolean, status: 'none' | 'installing' | 'ready' | 'failed', installing = false) => ({
  enabled,
  install: { status },
  installing,
})

describe('forma panel mode', () => {
  test('disabled (default) always shows off, whatever the install state', () => {
    expect(panelMode(null)).toBe('off')
    expect(panelMode(st(false, 'none'))).toBe('off')
    expect(panelMode(st(false, 'ready'))).toBe('off')
  })
  test('enabled states', () => {
    expect(panelMode(st(true, 'none'))).toBe('needs-install')
    expect(panelMode(st(true, 'installing'))).toBe('installing')
    expect(panelMode(st(true, 'none', true))).toBe('installing')
    expect(panelMode(st(true, 'ready'))).toBe('ready')
    expect(panelMode(st(true, 'failed'))).toBe('failed')
  })
  test('shortSha', () => expect(shortSha('f5cb42d815fbd62818d0bb5935a55d00fd4b772e')).toBe('f5cb42d815fb'))
  test('hub row copy updates after install', () => {
    expect(hubRowCopy(null).title).toBe('Install Forma 3D viewer')
    expect(hubRowCopy(null).hint).toContain('off until you press Install')
    const ready = {
      ok: true,
      enabled: true,
      pinned: { repo: 'r', commit: 'c', npmVersion: '0' },
      install: { status: 'ready' as const, version: 'forma 0.4.4' },
      installing: false,
      log: '',
      tools: { git: true, cargo: true, npm: true },
      note: '',
    } satisfies FormaStatus
    expect(hubRowCopy(ready)).toEqual({ title: 'Forma 3D viewer', hint: 'Installed · forma 0.4.4' })
    expect(hubRowCopy({ ...ready, enabled: false }).title).toBe('Install Forma 3D viewer')
  })
})

describe('chat hand-off path detection', () => {
  test('accepts model file paths only', () => {
    expect(modelPathFromText('models/bracket.glb')).toBe('models/bracket.glb')
    expect(modelPathFromText(' /home/me/app/part.STL ')).toBe('/home/me/app/part.STL')
    expect(modelPathFromText('a.obj')).toBe('a.obj')
  })
  test('rejects other text, spaces, quotes and shell-ish characters', () => {
    for (const t of ['', 'notes.txt', 'run part.glb', 'a.glb; rm -rf /', '"a.glb"', 'a.glb\nb', '$(x).glb', 'file.glbx', 'x'.repeat(600) + '.glb'])
      expect(modelPathFromText(t)).toBeNull()
  })
})

describe('install is click-only (source guard)', () => {
  const src = readFileSync(join(import.meta.dir, '../components/FormaPanel.tsx'), 'utf8')
  test('installForma is called only inside the install() handler, which only a button onClick triggers', () => {
    const calls = src.split('installForma(').length - 1
    expect(calls).toBe(1)
    const body = src.slice(src.indexOf('async function install()'))
    expect(body.indexOf('installForma(')).toBeGreaterThan(-1)
    expect(src).toContain('onClick={() => void install()}')
    // every call site is a button onClick (the disabled and enabled panels each have a confirm button), never an effect
    expect(src.split('void install()').length - 1).toBe(src.split('onClick={() => void install()}').length - 1)
    const effects = src.match(/useEffect\([\s\S]*?\n {2}\}, \[[^\]]*\]\)/g) || []
    for (const e of effects) expect(e).not.toMatch(/install(Forma)?\(/)
  })
  test('no other module calls installForma', () => {
    for (const f of ['SettingsTab.tsx', 'ChatMarkdown.tsx', 'FormaChatButton.tsx', 'ChatPanel.tsx']) {
      expect(readFileSync(join(import.meta.dir, '../components', f), 'utf8')).not.toContain('installForma(')
    }
  })
})
