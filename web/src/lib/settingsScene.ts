const SETTINGS_SCENES = [
  'hub',
  'appearance',
  'server',
  'resourceCap',
  'pin',
  'sudo',
  'selfDeploy',
  'expoCredentials',
  'cursor',
  'callbackAuth',
  'webhooks',
  'usage',
  'notifications',
  'email',
  'setup',
  'unity',
  'remote',
  'wireguard',
  'cloudflare',
  'mcp',
  'git',
  'activity',
  'security',
  'services',
  'storage',
  'session',
  'share',
  'voice',
  'recursive',
  'bots',
  'clearChats',
  'clearBotChats',
  'forma',
  'about',
  'cloudAgents',
] as const

export type SettingsScene = (typeof SETTINGS_SCENES)[number]

const SETTINGS_SCENE_KEY = 'hb-settings-scene'

/** Last Settings sub-scene, so a remount (PIN unlock, leaving the view) reopens it. */
export function readSettingsScene(): SettingsScene {
  try {
    const v = localStorage.getItem(SETTINGS_SCENE_KEY)
    if (v && (SETTINGS_SCENES as readonly string[]).includes(v)) return v as SettingsScene
  } catch {
    /* ignore */
  }
  return 'hub'
}

export function writeSettingsScene(scene: SettingsScene): void {
  try {
    localStorage.setItem(SETTINGS_SCENE_KEY, scene)
  } catch {
    /* ignore */
  }
}
