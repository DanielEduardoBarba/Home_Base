import { afterEach, describe, expect, test } from 'bun:test'
import { readSettingsScene, writeSettingsScene } from './settingsScene'

function useMemoryStorage(): Map<string, string> {
  const map = new Map<string, string>()
  // @ts-expect-error test shim
  globalThis.localStorage = {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
  }
  return map
}

describe('settingsScene', () => {
  afterEach(() => {
    // @ts-expect-error test shim
    delete globalThis.localStorage
  })

  test('defaults to hub when nothing is stored', () => {
    useMemoryStorage()
    expect(readSettingsScene()).toBe('hub')
  })

  test('round-trips the VPN sub-scene', () => {
    useMemoryStorage()
    writeSettingsScene('wireguard')
    expect(readSettingsScene()).toBe('wireguard')
  })

  test('unknown stored value falls back to hub', () => {
    const map = useMemoryStorage()
    map.set('hb-settings-scene', 'not-a-scene')
    expect(readSettingsScene()).toBe('hub')
  })

  test('going back to the hub is remembered too', () => {
    useMemoryStorage()
    writeSettingsScene('wireguard')
    writeSettingsScene('hub')
    expect(readSettingsScene()).toBe('hub')
  })

  test('self-deploy settings scene round-trips', () => {
    useMemoryStorage()
    writeSettingsScene('selfDeploy')
    expect(readSettingsScene()).toBe('selfDeploy')
  })
})
