import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api } from '../lib/api'
import { clearSession, getExpiresAt } from '../lib/auth'
import { useNotify } from '../lib/NotifyContext'
import { useSceneRefresh } from '../lib/sceneRefresh'
import {
  readSettingsScene,
  writeSettingsScene,
  type SettingsScene,
} from '../lib/settingsScene'
import {
  clearAppCache,
  getMobileSafeTop,
  getStoredTheme,
  listCacheKeys,
  setMobileSafeTop,
  setTheme,
  type ThemeMode,
} from '../lib/theme'
import { isLocalHostPage } from '../lib/types'
import {
  DEFAULT_PIN_AWAY_GRACE_MS,
  PIN_AWAY_GRACE_OPTIONS,
  formatAwayGrace,
  normalizeAwayGraceMs,
} from '../lib/pinAwayGrace'
import {
  readPinIdleMs,
  readShowAccess,
  writePinIdleMs,
  writeShowAccess,
} from '../lib/uiPrefs'
import { AccessibleDialog } from './AccessibleDialog'
import { ConsoleIcon, type ConsoleIconName } from './ConsoleIcon'
import { HomeIconButton } from './HomeGlyph'
import { HoldButton } from './HoldButton'
import { SharingTab } from './SharingTab'
import { refreshServerIdentity, useServerIdentity } from '../lib/serverIdentity'
import { BrandTitle } from './BrandTitle'
import { CloudflarePanel } from './CloudflarePanel'
import { LegalAbout } from './LegalAbout'
import { UsageBillingPanel } from './UsageBillingPanel'
import { RemoteAccessPanel } from './RemoteAccessPanel'
import { WireGuardPanel } from './WireGuardPanel'
import { McpServerPanel } from './McpServerPanel'
import { DesktopNotificationsSettings } from './DesktopNotifications'
import { McpDebugAccessSettings } from './McpDebugAccess'
import { ActivityHistoryPanel } from './ActivityHistoryPanel'
import { SecurityPanel } from './SecurityPanel'
import { EmailAlertsPanel } from './EmailAlertsPanel'
import { GitGithubPanel } from './GitGithubPanel'
import { UnityPanel } from './UnityPanel'
import { VoiceCheck } from './VoiceCheck'
import { BotsSettings } from './BotsSettings'
import { RecursiveSettings } from './RecursiveSettings'
import { ClearBotChatsPanel } from './ClearBotChatsPanel'
import { ClearChatsPanel } from './ClearChatsPanel'
import { FormaPanel } from './FormaPanel'
import { CloudAgentsSettings } from './CloudAgentsTab'
import { SelfDeploySettings } from './SelfDeploySettings'
import { ExpoCredentialsSettings } from './ExpoCredentialsSettings'
import { fetchFormaStatus, hubRowCopy, type FormaStatus } from '../lib/formaApi'
import { WebhookHealthPanel } from './WebhookHealthPanel'
import type { PresentRequest } from '../lib/chatTypes'
import { fetchWebhookHealth } from '../lib/webhookHealthApi'

type HubRow = {
  id: SettingsScene
  title: string
  hint: string
  keywords?: string
  localOnly?: boolean
  /** Distinct rose "danger zone" styling (destructive section). */
  clear?: boolean
}

type HubGroup = { label: string; icon: ConsoleIconName; rows: HubRow[] }

function SettingsRow({
  id,
  title,
  hint,
  onClick,
  clear,
}: {
  id: SettingsScene
  title: string
  hint: string
  onClick: () => void
  clear?: boolean
}) {
  return (
    <button
      type="button"
      id={`settings-row-${id}`}
      className={`hb-settings-row${clear ? ' hb-settings-row--clear' : ''}`}
      onClick={onClick}
    >
      <span className="min-w-0 flex-1 text-left">
        <span className="block text-sm font-semibold text-text">{title}</span>
        {hint ? (
          <span className="block text-xs text-mute mt-0.5 leading-snug">{hint}</span>
        ) : null}
      </span>
      <span className="hb-settings-chevron" aria-hidden><ConsoleIcon name="next" /></span>
    </button>
  )
}

function ResourceCapPanel() {
  const [enabled, setEnabled] = useState(true)
  const [ramMb, setRamMb] = useState(2048)
  const [toolsRamMb, setToolsRamMb] = useState(2048)
  const [chromeRamMb, setChromeRamMb] = useState(2048)
  const [hostReserveMb, setHostReserveMb] = useState(512)
  const [cpuPercent, setCpuPercent] = useState(90)
  const [cpuHoldMin, setCpuHoldMin] = useState(60)
  const [leftoverHoldMin, setLeftoverHoldMin] = useState(5)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void api
      .sdkWorkerCap()
      .then((s) => {
        setEnabled(s.enabled)
        setRamMb(s.ramMb)
        setToolsRamMb(s.toolsRamMb)
        setChromeRamMb(s.chromeRamMb)
        setHostReserveMb(s.hostReserveMb)
        setCpuPercent(s.cpuPercent)
        setCpuHoldMin(Math.max(1, Math.round(s.cpuHoldMs / 60_000)))
        setLeftoverHoldMin(Math.max(1, Math.round(s.leftoverHoldMs / 60_000)))
      })
      .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
  }, [])

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>Stop runaway workers</span>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">RAM cap per Cursor worker (MB, proportional)</span>
        <input
          className="hb-input w-full"
          type="number"
          min={256}
          max={16384}
          value={ramMb}
          onChange={(e) => setRamMb(Number(e.target.value) || 0)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">RAM cap for tools a worker starts (MB)</span>
        <input
          className="hb-input w-full"
          type="number"
          min={256}
          max={16384}
          value={toolsRamMb}
          onChange={(e) => setToolsRamMb(Number(e.target.value) || 0)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">RAM cap for shared Live Chrome (MB)</span>
        <input
          className="hb-input w-full"
          type="number"
          min={256}
          max={16384}
          value={chromeRamMb}
          onChange={(e) => setChromeRamMb(Number(e.target.value) || 0)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">Host memory to keep free for Home Base (MB)</span>
        <input
          className="hb-input w-full"
          type="number"
          min={128}
          max={16384}
          value={hostReserveMb}
          onChange={(e) => setHostReserveMb(Number(e.target.value) || 0)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">CPU cap (% of one core)</span>
        <input
          className="hb-input w-full"
          type="number"
          min={50}
          max={1600}
          value={cpuPercent}
          onChange={(e) => setCpuPercent(Number(e.target.value) || 0)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">Minutes over the CPU cap before a live job is stopped</span>
        <input
          className="hb-input w-full"
          type="number"
          min={1}
          max={1440}
          value={cpuHoldMin}
          onChange={(e) => setCpuHoldMin(Number(e.target.value) || 0)}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-mute text-xs">Minutes before a leftover worker over the CPU cap is stopped</span>
        <input
          className="hb-input w-full"
          type="number"
          min={1}
          max={1440}
          value={leftoverHoldMin}
          onChange={(e) => setLeftoverHoldMin(Number(e.target.value) || 0)}
        />
      </label>
      <p className="text-xs text-mute">
        Memory is counted as proportional share, so shared pages are not added twice. Crossing a RAM budget drops older screenshots and stops extra child processes. A worker is stopped for RAM only when this laptop is short on memory. Defaults: 2048 MB worker, 2048 MB tools, 2048 MB Live Chrome, 512 MB host reserve, 90% CPU, 60 min for a live job, 5 min for a leftover worker. This does not cap Home Base itself.
      </p>
      <button
        type="button"
        className="hb-btn hb-btn-primary text-sm !min-h-10"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          setMsg('')
          void api
            .setSdkWorkerCap({
              enabled,
              ramMb,
              toolsRamMb,
              chromeRamMb,
              hostReserveMb,
              cpuPercent,
              cpuHoldMs: Math.max(1, cpuHoldMin) * 60_000,
              leftoverHoldMs: Math.max(1, leftoverHoldMin) * 60_000,
            })
            .then((s) => {
              setEnabled(s.enabled)
              setRamMb(s.ramMb)
              setToolsRamMb(s.toolsRamMb)
              setChromeRamMb(s.chromeRamMb)
              setHostReserveMb(s.hostReserveMb)
              setCpuPercent(s.cpuPercent)
              setCpuHoldMin(Math.max(1, Math.round(s.cpuHoldMs / 60_000)))
              setLeftoverHoldMin(Math.max(1, Math.round(s.leftoverHoldMs / 60_000)))
              setMsg('Saved')
            })
            .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
        }}
      >
        Save
      </button>
      {msg ? <p className="text-xs text-sky">{msg}</p> : null}
    </section>
  )
}

function SceneShell({
  title,
  hint,
  onBack,
  children,
}: {
  title: string
  hint?: string
  onBack: () => void
  children: ReactNode
}) {
  return (
    <div className="h-full overflow-y-auto">
      <div className="hb-console-page hb-settings-scene hb-enter">
        <header className="hb-area-head">
          <button type="button" className="hb-back-link" onClick={onBack}>
            <ConsoleIcon name="back" /> Settings
          </button>
          <div>
            <h1>{title}</h1>
            {hint ? <p className="text-mute text-sm mt-1.5 leading-relaxed">{hint}</p> : null}
          </div>
        </header>
        {children}
      </div>
    </div>
  )
}

export function SettingsTab({
  onSignedOut,
  onHome,
  onOpenUsage,
  onPresent,
}: {
  onSignedOut: () => void
  onHome?: () => void
  /** Prefer the Home → Usage area when set. */
  onOpenUsage?: () => void
  onPresent?: (req: PresentRequest) => void
}) {
  const [scene, setScene] = useState<SettingsScene>(() => readSettingsScene())
  const [query, setQuery] = useState('')
  const lastScene = useRef(scene)
  useEffect(() => {
    writeSettingsScene(scene)
    if (scene === 'hub' && lastScene.current !== 'hub') {
      document.getElementById(`settings-row-${lastScene.current}`)?.focus()
    }
    lastScene.current = scene
  }, [scene])
  const [theme, setThemeState] = useState<ThemeMode>(() => getStoredTheme())
  const [safeTop, setSafeTopState] = useState(() => getMobileSafeTop())
  const [showAccess, setShowAccessState] = useState(() => readShowAccess())
  const [cacheMsg, setCacheMsg] = useState('')
  const [sysMsg, setSysMsg] = useState('')
  const [notifyMsg, setNotifyMsg] = useState('')
  const [confirmCache, setConfirmCache] = useState(false)
  const [confirmSignOut, setConfirmSignOut] = useState(false)
  const [softStep, setSoftStep] = useState(0)
  const [hardStep, setHardStep] = useState(0)
  const [hardTyped, setHardTyped] = useState('')
  const [resetMsg, setResetMsg] = useState('')
  const [version, setVersion] = useState('')
  const [backup, setBackup] = useState(false)
  const [busy, setBusy] = useState('')
  const [vpnUrl, setVpnUrl] = useState<string | null>(null)
  const [lanUrl, setLanUrl] = useState<string | null>(null)
  const [pinEnabled, setPinEnabled] = useState(false)
  const [pinIdleMin, setPinIdleMin] = useState(() => Math.round(readPinIdleMs() / 60_000))
  const [pinAwayGraceMs, setPinAwayGraceMs] = useState(DEFAULT_PIN_AWAY_GRACE_MS)
  const [pinCurrent, setPinCurrent] = useState('')
  const [pinDraft, setPinDraft] = useState('')
  const [pinConfirm, setPinConfirm] = useState('')
  const [pinMsg, setPinMsg] = useState('')
  const [pinBusy, setPinBusy] = useState(false)
  const [cursorConfigured, setCursorConfigured] = useState(false)
  const [cursorHint, setCursorHint] = useState<string | null>(null)
  const [cursorKey, setCursorKey] = useState('')
  const [cursorMsg, setCursorMsg] = useState('')
  const [cursorBusy, setCursorBusy] = useState(false)
  const [callbackAuthConfigured, setCallbackAuthConfigured] = useState(false)
  const [callbackAuthHint, setCallbackAuthHint] = useState<string | null>(null)
  const [callbackAuthEnvSet, setCallbackAuthEnvSet] = useState(false)
  const [callbackAuthValue, setCallbackAuthValue] = useState('')
  const [callbackAuthMsg, setCallbackAuthMsg] = useState('')
  const [callbackAuthBusy, setCallbackAuthBusy] = useState(false)
  const [webhookHasFailures, setWebhookHasFailures] = useState(false)
  const [sudoPersistent, setSudoPersistent] = useState(false)
  const [sudoSession, setSudoSession] = useState(false)
  const [sudoTtlSec, setSudoTtlSec] = useState(0)
  const [sudoWaiting, setSudoWaiting] = useState(false)
  const [sudoPassword, setSudoPassword] = useState('')
  const [sudoConfirm, setSudoConfirm] = useState('')
  const [sudoShow, setSudoShow] = useState(false)
  const [sudoMsg, setSudoMsg] = useState('')
  const [sudoBusy, setSudoBusy] = useState(false)
  const identity = useServerIdentity()
  const [forma, setForma] = useState<FormaStatus | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [nameMsg, setNameMsg] = useState('')
  const [nameBusy, setNameBusy] = useState(false)
  const [mcpEnabled, setMcpEnabled] = useState(true)
  const [mcpTokenCount, setMcpTokenCount] = useState(0)
  const [emailReady, setEmailReady] = useState(false)
  const [emailOn, setEmailOn] = useState(false)

  const refreshSudo = useCallback(() => {
    void api
      .sudoStatus()
      .then((s) => {
        setSudoPersistent(!!s.persistent)
        setSudoSession(!!s.sessionCached)
        setSudoTtlSec(Number(s.ttlSec) || 0)
        setSudoWaiting(!!s.askpassWaiting)
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    void api
      .appPinStatus()
      .then((s) => {
        setPinEnabled(s.enabled)
        setPinIdleMin(Math.round(s.idleMs / 60_000))
        setPinAwayGraceMs(normalizeAwayGraceMs(s.awayGraceMs))
        writePinIdleMs(s.idleMs)
      })
      .catch(() => undefined)
    void api
      .cursorCredentials()
      .then((s) => {
        setCursorConfigured(s.configured)
        setCursorHint(s.hint)
      })
      .catch(() => undefined)
    void api
      .callbackAuth()
      .then((s) => {
        setCallbackAuthConfigured(s.configured)
        setCallbackAuthHint(s.hint)
        setCallbackAuthEnvSet(!!s.envSet)
      })
      .catch(() => undefined)
    void fetchWebhookHealth(5)
      .then((h) => setWebhookHasFailures(!!h.hasFailures))
      .catch(() => undefined)
    refreshSudo()
    void api
      .mcpServerStatus()
      .then((s) => {
        setMcpEnabled(s.enabled !== false)
        setMcpTokenCount(s.tokenCount || s.tokens?.length || 0)
      })
      .catch(() => undefined)
    void api
      .emailAlerts()
      .then((s) => {
        setEmailReady(!!s.ready)
        setEmailOn(!!s.enabled)
      })
      .catch(() => undefined)
    void fetchFormaStatus()
      .then(setForma)
      .catch(() => undefined)
  }, [refreshSudo])

  useEffect(() => {
    if (scene !== 'hub' && scene !== 'forma') return
    void fetchFormaStatus()
      .then(setForma)
      .catch(() => undefined)
  }, [scene])

  useEffect(() => {
    if (!sudoSession) return
    const t = setInterval(() => {
      setSudoTtlSec((v) => {
        const next = Math.max(0, v - 1)
        if (next === 0) setSudoSession(false)
        return next
      })
    }, 1000)
    return () => clearInterval(t)
  }, [sudoSession])

  useEffect(() => {
    setNameDraft(identity.displayName)
  }, [identity.displayName])

  const pinDigits = (v: string) => v.replace(/\D/g, '').slice(0, 4)
  const pinInputClass =
    'w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 font-mono tracking-[0.35em] outline-none focus:border-accent'

  function clearPinFields() {
    setPinCurrent('')
    setPinDraft('')
    setPinConfirm('')
  }

  function pinErrMessage(e: unknown): string {
    if (!(e instanceof Error)) return String(e)
    try {
      const d = JSON.parse(e.message) as { message?: string }
      if (d?.message) return d.message
    } catch {
      /* plain */
    }
    return e.message
  }

  async function submitPin() {
    setPinMsg('')
    if (pinDraft.length !== 4 || pinConfirm.length !== 4) {
      setPinMsg('Enter the new PIN twice')
      return
    }
    if (pinDraft !== pinConfirm) {
      setPinMsg('New PINs do not match')
      return
    }
    if (pinEnabled && pinCurrent.length !== 4) {
      setPinMsg('Enter your current PIN')
      return
    }
    setPinBusy(true)
    try {
      await api.appPinSet(pinDraft, pinEnabled ? pinCurrent : undefined)
      clearPinFields()
      setPinEnabled(true)
      setPinMsg(pinEnabled ? 'PIN updated' : 'PIN enabled')
      window.dispatchEvent(new Event('hb-pin-changed'))
    } catch (e) {
      setPinMsg(pinErrMessage(e))
      if (/incorrect|bad_pin/i.test(pinErrMessage(e))) setPinCurrent('')
    } finally {
      setPinBusy(false)
    }
  }

  async function turnOffPin() {
    setPinMsg('')
    if (pinCurrent.length !== 4) {
      setPinMsg('Enter your current PIN to turn it off')
      return
    }
    setPinBusy(true)
    try {
      await api.appPinClear(pinCurrent)
      clearPinFields()
      setPinEnabled(false)
      setPinMsg('PIN turned off')
      window.dispatchEvent(new Event('hb-pin-changed'))
    } catch (e) {
      setPinMsg(pinErrMessage(e))
      setPinCurrent('')
    } finally {
      setPinBusy(false)
    }
  }

  const local = isLocalHostPage()
  const cacheCount = useMemo(() => listCacheKeys().length, [cacheMsg])
  const {
    prefs,
    permission,
    setSound,
    setOs,
    enableOsNotifications,
    ping,
    unlockAudio,
  } = useNotify()

  const loadSystem = useCallback(async () => {
    try {
      const s = await api.systemStatus()
      setVersion(s.version || '')
      setBackup(!!s.backup)
      setVpnUrl(s.urls?.vpn || null)
      setLanUrl(s.urls?.lan || null)
    } catch {
      /* ignore */
    }
  }, [])

  useSceneRefresh(loadSystem)

  useEffect(() => {
    void loadSystem()
  }, [loadSystem])

  const [sessionHint, setSessionHint] = useState('')
  useEffect(() => {
    const tick = () => {
      const exp = getExpiresAt()
      if (exp == null) {
        setSessionHint('')
        return
      }
      const ms = exp * 1000 - Date.now()
      if (ms <= 0) {
        setSessionHint('Session expired')
        return
      }
      const h = Math.floor(ms / 3_600_000)
      if (h >= 24) setSessionHint(`~${Math.ceil(h / 24)}d left`)
      else if (h > 0) setSessionHint(`~${h}h left`)
      else setSessionHint(`~${Math.max(1, Math.floor(ms / 60_000))}m left`)
    }
    tick()
    const t = setInterval(tick, 30_000)
    return () => clearInterval(t)
  }, [])

  function chooseTheme(mode: ThemeMode) {
    setTheme(mode)
    setThemeState(mode)
  }

  function toggleSafeTop() {
    const next = !safeTop
    setMobileSafeTop(next)
    setSafeTopState(next)
  }

  function toggleShowAccess() {
    const next = !showAccess
    writeShowAccess(next)
    setShowAccessState(next)
  }

  function doClearCache() {
    const { removed } = clearAppCache()
    setConfirmCache(false)
    setCacheMsg(removed ? `Cleared ${removed} item${removed === 1 ? '' : 's'}` : 'Nothing to clear')
  }

  function doSignOut() {
    void api
      .logout()
      .catch(() => {
        /* still drop the local session */
      })
      .finally(() => {
        clearSession('signed_out')
        setConfirmSignOut(false)
        onSignedOut()
      })
  }

  async function restartHb() {
    setBusy('homebased')
    setSysMsg('')
    try {
      const r = await api.restartHomebased()
      setSysMsg(r.ok ? 'Home Base restarting…' : 'Restart may have failed — check host')
    } catch (e) {
      setSysMsg(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  const goHub = () => setScene('hub')

  const hubGroups: HubGroup[] = useMemo(() => {
    const appearanceHint = [
      theme === 'night' ? 'Night' : 'Day',
      safeTop ? 'safe top' : null,
      showAccess ? 'Access on' : null,
    ]
      .filter(Boolean)
      .join(' · ')

    const groups: HubGroup[] = [
      {
        label: 'This server',
        icon: 'settings',
        rows: [
          {
            id: 'appearance',
            title: 'Appearance',
            hint: appearanceHint,
            keywords: 'theme night day display safe top show home access',
          },
          { id: 'server', title: 'Server name', hint: identity.displayName },
          {
            id: 'resourceCap',
            title: 'Job resource cap',
            hint: 'Stop a runaway Cursor worker before it pins this laptop',
            keywords: 'ram cpu memory cap worker runaway',
          },
          { id: 'setup', title: 'Setup', hint: 'Replay first-run wizard' },
          { id: 'session', title: 'Session', hint: sessionHint || 'Sign out', keywords: 'sign out' },
          { id: 'about', title: 'About & legal', hint: 'MIT · Terms · Privacy' },
        ],
      },
      {
        label: 'Agents',
        icon: 'bots',
        rows: [
          {
            id: 'cloudAgents',
            title: 'Cloud Agents',
            hint: 'Caps, allowlist, protected branches, provider',
          },
          {
            id: 'cursor',
            title: 'Cursor API key',
            hint: cursorConfigured
              ? cursorHint
                ? `Set · ${cursorHint}`
                : 'Set · encrypted'
              : 'Required for Chat',
          },
          {
            id: 'recursive',
            title: 'Recursive',
            hint: 'Checklist · reviewer · rounds · what Dan checks',
          },
          {
            id: 'bots',
            title: 'Bots',
            hint: 'Collaboration · reasoning depth · default model',
          },
          { id: 'usage', title: 'AI usage', hint: 'Cursor Spending · plan and limits' },
        ],
      },
      {
        label: 'Integrations',
        icon: 'work',
        rows: [
          { id: 'git', title: 'Git & GitHub', hint: 'Login env · gh sign-in · test push' },
          { id: 'unity', title: 'Unity', hint: 'Hub · Editor · WebGL · license · MCP bridge' },
          { id: 'forma', ...hubRowCopy(forma) },
          {
            id: 'callbackAuth',
            title: 'Job webhook auth',
            hint: callbackAuthEnvSet
              ? 'Env var still set — move to Settings and remove from .env'
              : callbackAuthConfigured
                ? callbackAuthHint
                  ? `Set · ${callbackAuthHint}`
                  : 'Set · encrypted'
                : 'Optional default for job webhooks',
          },
          {
            id: 'webhooks',
            title: 'Job webhooks',
            hint: webhookHasFailures
              ? 'Delivery failures — open health'
              : 'Health · default URL · test ping',
          },
        ],
      },
      {
        label: 'Security',
        icon: 'shield',
        rows: [
          {
            id: 'pin',
            title: 'App PIN',
            hint: pinEnabled
              ? `On · idle ${pinIdleMin}m · away ${formatAwayGrace(pinAwayGraceMs)}`
              : 'Off',
          },
          {
            id: 'sudo',
            title: 'Sudo vault',
            hint: sudoPersistent
              ? sudoSession && sudoTtlSec > 0
                ? 'Global set · session active'
                : 'Global set'
              : 'Empty',
          },
          {
            id: 'selfDeploy',
            title: 'Self-deploy',
            hint: 'MCP / bot deploy switch · helper installed or not',
            keywords: 'mcp deploy helper factory',
          },
          {
            id: 'expoCredentials',
            title: 'Expo & Apple credentials',
            hint: 'EAS token default · password mode off until you switch it',
            keywords: 'expo eas apple testflight token',
          },
          {
            id: 'security',
            title: 'Security',
            hint: 'Lockouts · devices · event log',
          },
          {
            id: 'activity',
            title: 'Activity history',
            hint: 'Web + MCP audit · humans only',
          },
          {
            id: 'share',
            title: 'Share & password',
            hint: 'QR login · change password',
            localOnly: true,
          },
        ],
      },
      {
        label: 'Remote access',
        icon: 'cloud',
        rows: [
          { id: 'remote', title: 'Remote Access', hint: 'Tailscale · stable address' },
          { id: 'wireguard', title: 'WireGuard VPN', hint: 'Phone tunnel · peers · QR' },
          { id: 'cloudflare', title: 'Cloudflare Tunnel', hint: 'HTTPS name. Tailscale is the VPN.' },
          {
            id: 'mcp',
            title: 'MCP Server',
            keywords: 'features tokens browser vision tools',
            hint: mcpEnabled
              ? `On · ${mcpTokenCount} token${mcpTokenCount === 1 ? '' : 's'}`
              : 'Off',
          },
          {
            id: 'services',
            title: 'Services',
            hint: vpnUrl || lanUrl ? 'Restart · access URLs' : 'Restart Home Base',
          },
        ],
      },
      {
        label: 'Alerts',
        icon: 'bell',
        rows: [
          {
            id: 'notifications',
            title: 'Notifications',
            hint: [
              prefs.sound ? 'Sound on' : 'Sound off',
              prefs.os && permission === 'granted' ? 'banners on' : null,
            ]
              .filter(Boolean)
              .join(' · '),
          },
          {
            id: 'email',
            title: 'Email alerts',
            hint: emailOn
              ? emailReady
                ? 'On · auth + AI-away'
                : 'On · needs provider setup'
              : emailReady
                ? 'Configured · off'
                : 'Resend or SMTP · humans only',
          },
          {
            id: 'voice',
            title: 'Voice check',
            hint: 'Mic · speech · iPhone/iPad HTTPS',
          },
        ],
      },
      {
        label: 'Data',
        icon: 'archive',
        rows: [
          {
            id: 'storage',
            title: 'Storage',
            hint: `${cacheCount} cache item${cacheCount === 1 ? '' : 's'} · reset / erase`,
          },
        ],
      },
      {
        label: 'Danger zone',
        icon: 'contingency',
        rows: [
          {
            id: 'clearChats',
            title: 'Clear chats',
            hint: 'Bulk delete Home Agent chats · permanent · counted first',
            clear: true,
          },
          {
            id: 'clearBotChats',
            title: 'Clear Home Base bot messages',
            hint: 'Wipe bot/group history only · bots & groups stay',
            clear: true,
          },
        ],
      },
    ]
    return groups
  }, [
    theme,
    safeTop,
    showAccess,
    identity.displayName,
    cursorConfigured,
    cursorHint,
    callbackAuthConfigured,
    callbackAuthHint,
    callbackAuthEnvSet,
    webhookHasFailures,
    mcpEnabled,
    mcpTokenCount,
    emailReady,
    emailOn,
    pinEnabled,
    pinIdleMin,
    pinAwayGraceMs,
    sudoPersistent,
    sudoSession,
    sudoTtlSec,
    prefs.sound,
    prefs.os,
    permission,
    cacheCount,
    sessionHint,
    vpnUrl,
    lanUrl,
    forma,
  ])

  const modals = (
    <>
      {confirmCache && (
        <AccessibleDialog open onClose={() => setConfirmCache(false)} confirm title="Clear cache?">
            <p className="text-sm text-mute">
              Clears only this browser&apos;s cached copies and saved view settings. It does not delete
              any chats on the server — use Settings → Clear chats for that. Login stays.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost flex-1 !min-h-10"
                data-dialog-cancel
                onClick={() => setConfirmCache(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-danger flex-1 !min-h-10"
                onClick={doClearCache}
              >
                Clear
              </button>
            </div>
        </AccessibleDialog>
      )}

      {softStep > 0 && (
        <AccessibleDialog
          open
          onClose={() => setSoftStep(0)}
          confirm
          focusKey={softStep}
          title={softStep === 1 ? 'Reset data?' : 'Are you sure?'}
        >
            <p className="text-sm text-mute">
              This permanently deletes all chats in every workspace and stops any in-progress chat
              runs. It does not stop Recursive jobs or other queued jobs. Unlike Clear chats, this
              does not spare the chat that is open or one that was active in the last 15 minutes —
              every chat is deleted. It also clears Home Access widgets and notifications. Bots
              (roster, memory and their workspace) are kept. Keeps password, PIN, Cursor key, and
              remote access.
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost flex-1 !min-h-10"
                data-dialog-cancel
                onClick={() => setSoftStep(0)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-danger flex-1 !min-h-10"
                onClick={() => {
                  if (softStep === 1) {
                    setSoftStep(2)
                    return
                  }
                  void api
                    .systemReset('soft')
                    .then((r) => {
                      setResetMsg(`Reset ${r.removed} items`)
                      doClearCache()
                      setSoftStep(0)
                    })
                    .catch((e) => {
                      setResetMsg(e instanceof Error ? e.message : String(e))
                      setSoftStep(0)
                    })
                }}
              >
                {softStep === 1 ? 'Continue' : 'Reset'}
              </button>
            </div>
        </AccessibleDialog>
      )}

      {hardStep > 0 && (
        <AccessibleDialog
          open
          onClose={() => {
            setHardStep(0)
            setHardTyped('')
          }}
          confirm={hardStep !== 1}
          initialFocus={hardStep === 1 ? 'first' : 'cancel'}
          focusKey={hardStep}
          title={hardStep === 1 ? 'Erase everything?' : 'Are you sure?'}
        >
            <p className="text-sm text-mute">
              Removes password, PIN, keys, projects, chats, remote access, and all Bots (roster, memory, routines, and their ~/BOT_WORKSPACES files). Localhost only.
            </p>
            {hardStep === 1 && (
              <label className="block space-y-1">
                <span className="text-xs text-mute">Type ERASE</span>
                <input
                  className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono uppercase"
                  value={hardTyped}
                  onChange={(e) => setHardTyped(e.target.value)}
                  data-dialog-initial
                />
              </label>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost flex-1 !min-h-10"
                data-dialog-cancel
                onClick={() => {
                  setHardStep(0)
                  setHardTyped('')
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-danger flex-1 !min-h-10"
                disabled={hardStep === 1 && hardTyped.trim().toUpperCase() !== 'ERASE'}
                onClick={() => {
                  if (hardStep === 1) {
                    setHardStep(2)
                    return
                  }
                  void api
                    .systemReset('hard', 'ERASE')
                    .then(() => {
                      setHardStep(0)
                      clearSession('signed_out')
                      onSignedOut()
                    })
                    .catch((e) => {
                      setResetMsg(e instanceof Error ? e.message : String(e))
                      setHardStep(0)
                    })
                }}
              >
                {hardStep === 1 ? 'Continue' : 'Erase'}
              </button>
            </div>
        </AccessibleDialog>
      )}

      {confirmSignOut && (
        <AccessibleDialog open onClose={() => setConfirmSignOut(false)} confirm title="Sign out?">
            <div className="flex gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost flex-1 !min-h-10"
                data-dialog-cancel
                onClick={() => setConfirmSignOut(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-danger flex-1 !min-h-10"
                onClick={doSignOut}
              >
                Sign out
              </button>
            </div>
        </AccessibleDialog>
      )}
    </>
  )

  if (scene === 'appearance') {
    return (
      <>
        <SceneShell title="Appearance" hint="Theme and phone display." onBack={goHub}>
          <section className="hb-surface p-3.5 space-y-3">
            <h2 className="hb-label">Theme</h2>
            <div className="hb-theme-picker" role="group" aria-label="Theme">
              {(['night', 'day'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={theme === value}
                  onClick={() => chooseTheme(value)}
                >
                  <span data-theme={value} className="hb-theme-sample" aria-hidden>
                    <span /><span /><span />
                  </span>
                  {value === 'night' ? 'Night' : 'Day'}
                </button>
              ))}
            </div>
          </section>
          <section className="hb-surface p-3.5 space-y-2.5 md:hidden">
            <h2 className="hb-label">Display</h2>
            <button
              type="button"
              role="switch"
              aria-checked={safeTop}
              onClick={toggleSafeTop}
              className="w-full flex items-center justify-between gap-3 text-left rounded-xl border border-line bg-panel-2/60 px-3 py-3"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold">Top safe area</span>
                <span className="block text-xs text-mute mt-0.5 leading-snug">
                  Extra top padding for iPhone island / notch. Turn off if you don’t need it.
                </span>
              </span>
              <span className={`hb-switch shrink-0 ${safeTop ? 'hb-switch--on' : ''}`} aria-hidden>
                <span className="hb-switch-knob" />
              </span>
            </button>
          </section>
          <section className="hb-surface p-3.5 space-y-2.5">
            <h2 className="hb-label">Advanced</h2>
            <button
              type="button"
              role="switch"
              aria-checked={showAccess}
              onClick={toggleShowAccess}
              className="w-full flex items-center justify-between gap-3 text-left rounded-xl border border-line bg-panel-2/60 px-3 py-3"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold">Show Home Access</span>
                <span className="block text-xs text-mute mt-0.5 leading-snug">
                  Off by default. Enables the Access area on Home for buttons, toggles, and gauges.
                  APIs and MCP tools stay available either way.
                </span>
              </span>
              <span
                className={`hb-switch shrink-0 ${showAccess ? 'hb-switch--on' : ''}`}
                aria-hidden
              >
                <span className="hb-switch-knob" />
              </span>
            </button>
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'server') {
    return (
      <>
        <SceneShell title="Server name" hint="Shown on login and Home." onBack={goHub}>
          <section className="hb-surface p-3.5 space-y-2.5">
            <p className="font-display text-xl font-extrabold tracking-tight">
              <BrandTitle name={nameDraft.trim() || identity.suggestedName} />
            </p>
            <input
              className="hb-input w-full"
              aria-label="Server name"
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value.slice(0, 64))}
              placeholder={identity.suggestedName}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-primary text-sm !min-h-10"
                disabled={nameBusy || !nameDraft.trim() || nameDraft.trim() === identity.displayName}
                onClick={() => {
                  setNameBusy(true)
                  setNameMsg('')
                  void api
                    .setServerIdentity(nameDraft.trim())
                    .then(async () => {
                      await refreshServerIdentity()
                      setNameMsg('Saved')
                    })
                    .catch((e) => setNameMsg(e instanceof Error ? e.message : String(e)))
                    .finally(() => setNameBusy(false))
                }}
              >
                Save
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-10"
                disabled={nameBusy}
                onClick={() => setNameDraft(identity.suggestedName)}
              >
                Suggest
              </button>
            </div>
            {nameMsg && <p className="text-xs text-sky">{nameMsg}</p>}
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'resourceCap') {
    return (
      <>
        <SceneShell
          title="Job resource cap"
          hint="A Cursor worker that stays over CPU is stopped. RAM is measured without double-counting shared pages. Home Base and other apps keep running."
          onBack={goHub}
        >
          <ResourceCapPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'pin') {
    return (
      <>
        <SceneShell
          title="App PIN"
          hint="4-digit lock after idle, or when you leave this tab for longer than the away grace. Closing the tab locks right away. Hash and lock state live on the server."
          onBack={goHub}
        >
          <section className="hb-surface p-3.5 space-y-3">
            <label className="flex items-center gap-2 text-sm">
              <span className="text-mute text-xs w-24 shrink-0">Idle</span>
              <select
                className="flex-1 rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
                value={pinIdleMin}
                onChange={(e) => {
                  const mins = Math.max(1, Number(e.target.value) || 5)
                  setPinIdleMin(mins)
                  const ms = mins * 60_000
                  writePinIdleMs(ms)
                  void api
                    .appPinIdle(ms)
                    .then(() => window.dispatchEvent(new Event('hb-pin-changed')))
                    .catch(() => undefined)
                }}
              >
                {[1, 2, 5, 10, 15, 30].map((m) => (
                  <option key={m} value={m}>
                    {m} min
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <span className="text-mute text-xs w-24 shrink-0">Away grace</span>
              <select
                className="flex-1 rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
                value={pinAwayGraceMs}
                onChange={(e) => {
                  const prev = pinAwayGraceMs
                  const ms = normalizeAwayGraceMs(Number(e.target.value))
                  setPinAwayGraceMs(ms)
                  void api
                    .appPinAwayGrace(ms)
                    .then((r) => {
                      setPinAwayGraceMs(r.awayGraceMs)
                      window.dispatchEvent(new Event('hb-pin-changed'))
                    })
                    .catch(() => setPinAwayGraceMs(prev))
                }}
              >
                {PIN_AWAY_GRACE_OPTIONS.map((o) => (
                  <option key={o.ms} value={o.ms}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <p className="text-xs text-mute">
              Switch tabs or apps and come back within the away grace without the PIN. Longer than that, the server locks.
            </p>
            {pinEnabled && (
              <label className="block space-y-1.5">
                <span className="text-xs text-mute">Current PIN</span>
                <input
                  type="password"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={4}
                  autoComplete="current-password"
                  placeholder="••••"
                  value={pinCurrent}
                  onChange={(e) => setPinCurrent(pinDigits(e.target.value))}
                  className={pinInputClass}
                />
              </label>
            )}
            <label className="block space-y-1.5">
              <span className="text-xs text-mute">{pinEnabled ? 'New PIN' : 'PIN'}</span>
              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={4}
                autoComplete="new-password"
                placeholder="••••"
                value={pinDraft}
                onChange={(e) => setPinDraft(pinDigits(e.target.value))}
                className={pinInputClass}
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs text-mute">Confirm PIN</span>
              <input
                type="password"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={4}
                autoComplete="new-password"
                placeholder="••••"
                value={pinConfirm}
                onChange={(e) => setPinConfirm(pinDigits(e.target.value))}
                className={pinInputClass}
              />
            </label>
            <button
              type="button"
              className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
              disabled={
                pinBusy ||
                pinDraft.length !== 4 ||
                pinConfirm.length !== 4 ||
                (pinEnabled && pinCurrent.length !== 4)
              }
              onClick={() => void submitPin()}
            >
              {pinEnabled ? 'Update PIN' : 'Enable PIN'}
            </button>
            {pinEnabled && (
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-11 w-full"
                disabled={pinBusy || pinCurrent.length !== 4}
                onClick={() => void turnOffPin()}
              >
                Turn off PIN
              </button>
            )}
            {pinMsg && (
              <p
                className={`text-xs ${
                  /incorrect|match|Enter|must/i.test(pinMsg) ? 'text-danger' : 'text-sky'
                }`}
              >
                {pinMsg}
              </p>
            )}
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'expoCredentials') {
    return (
      <>
        <SceneShell
          title="Expo & Apple credentials"
          hint="Owner-only. Token mode is the default. Password mode stays off until you switch it. MCP can only see whether credentials are saved."
          onBack={goHub}
        >
          <ExpoCredentialsSettings />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'selfDeploy') {
    return (
      <>
        <SceneShell
          title="Self-deploy"
          hint="Owner-only. Lets MCP and bots deploy Home Base when you turn this on. No sudo password is stored. MCP cannot turn this on."
          onBack={goHub}
        >
          <SelfDeploySettings />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'sudo') {
    return (
      <>
        <SceneShell
          title="Sudo vault"
          hint="Host password for elevated agent / shell commands. AES-256-GCM on this machine. Chat still asks Allow each use."
          onBack={goHub}
        >
          <section className="hb-surface p-3.5 space-y-3">
            <ul className="text-xs font-mono space-y-1 text-mute">
              <li className={sudoPersistent ? 'text-ok' : undefined}>
                {sudoPersistent ? '✓' : '·'} Global vault {sudoPersistent ? 'set' : 'empty'}
              </li>
              <li className={sudoSession && sudoTtlSec > 0 ? 'text-ok' : undefined}>
                {sudoSession && sudoTtlSec > 0 ? '✓' : '·'} Session cache{' '}
                {sudoSession && sudoTtlSec > 0
                  ? `active · ${Math.floor(sudoTtlSec / 60)}m ${sudoTtlSec % 60}s`
                  : 'none'}
              </li>
              {sudoWaiting && (
                <li className="text-warn">· Chat is waiting for Allow / password</li>
              )}
            </ul>
            <label className="block space-y-1.5">
              <span className="text-xs text-mute">
                {sudoPersistent ? 'New host sudo password' : 'Host sudo password'}
              </span>
              <div className="relative">
                <input
                  type={sudoShow ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="Linux user password for sudo"
                  value={sudoPassword}
                  onChange={(e) => setSudoPassword(e.target.value)}
                  className="w-full rounded-lg bg-panel-2 border border-line pl-3 pr-16 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
                />
                <button
                  type="button"
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-mute hover:text-text"
                  onClick={() => setSudoShow((v) => !v)}
                >
                  {sudoShow ? 'Hide' : 'Show'}
                </button>
              </div>
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs text-mute">Confirm</span>
              <input
                type={sudoShow ? 'text' : 'password'}
                autoComplete="new-password"
                placeholder="Repeat password"
                value={sudoConfirm}
                onChange={(e) => setSudoConfirm(e.target.value)}
                className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
              />
            </label>
            <button
              type="button"
              className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
              disabled={sudoBusy || !sudoPassword || sudoPassword !== sudoConfirm}
              onClick={() => {
                if (sudoPassword !== sudoConfirm) {
                  setSudoMsg('Passwords do not match')
                  return
                }
                setSudoBusy(true)
                setSudoMsg('')
                void api
                  .setSudo(sudoPassword, { persistent: true })
                  .then((s) => {
                    setSudoPersistent(!!s.persistent)
                    setSudoSession(!!s.sessionCached)
                    setSudoTtlSec(Number(s.ttlSec) || 0)
                    setSudoPassword('')
                    setSudoConfirm('')
                    setSudoMsg(sudoPersistent ? 'Global vault updated' : 'Global vault saved')
                  })
                  .catch((e) => setSudoMsg(e instanceof Error ? e.message : String(e)))
                  .finally(() => setSudoBusy(false))
              }}
            >
              {sudoPersistent ? 'Update global vault' : 'Save global vault'}
            </button>
            <div className="flex flex-col sm:flex-row gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-11 flex-1"
                disabled={sudoBusy || !sudoSession}
                onClick={() => {
                  setSudoBusy(true)
                  setSudoMsg('')
                  void api
                    .clearSudo()
                    .then(() => {
                      setSudoSession(false)
                      setSudoTtlSec(0)
                      setSudoWaiting(false)
                      setSudoMsg('Session cache cleared')
                      refreshSudo()
                    })
                    .catch((e) => setSudoMsg(e instanceof Error ? e.message : String(e)))
                    .finally(() => setSudoBusy(false))
                }}
              >
                Clear session cache
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-11 flex-1"
                disabled={sudoBusy || !sudoPersistent}
                onClick={() => {
                  setSudoBusy(true)
                  setSudoMsg('')
                  void api
                    .clearPersistentSudo()
                    .then(() => {
                      setSudoPersistent(false)
                      setSudoMsg('Global vault removed')
                      refreshSudo()
                    })
                    .catch((e) => setSudoMsg(e instanceof Error ? e.message : String(e)))
                    .finally(() => setSudoBusy(false))
                }}
              >
                Remove global vault
              </button>
            </div>
            {sudoMsg && (
              <p
                className={`text-xs ${
                  /match|fail|error|denied|invalid/i.test(sudoMsg) ? 'text-danger' : 'text-sky'
                }`}
              >
                {sudoMsg}
              </p>
            )}
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'cursor') {
    return (
      <>
        <SceneShell title="Cursor API key" hint="Encrypted on this laptop. Required for Chat." onBack={goHub}>
          <section className="hb-surface p-3.5 space-y-3">
            <p className="text-xs text-mute">
              {cursorConfigured
                ? cursorHint
                  ? `Stored key ${cursorHint}`
                  : 'Key is set.'
                : 'Paste a key from Cursor dashboard.'}
            </p>
            <input
              type="password"
              autoComplete="off"
              className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono"
              placeholder={cursorConfigured ? cursorHint || 'Replace key…' : 'Paste key'}
              value={cursorKey}
              onChange={(e) => setCursorKey(e.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-primary text-sm !min-h-10"
                disabled={cursorBusy || !cursorKey.trim()}
                onClick={() => {
                  setCursorBusy(true)
                  setCursorMsg('')
                  const raw = cursorKey
                  void api
                    .setCursorCredentials(raw)
                    .then(async (s) => {
                      setCursorConfigured(true)
                      setCursorHint(s.hint)
                      setCursorKey('')
                      try {
                        const probe = await api.probeCursorCredentials()
                        if (probe.ok) {
                          setCursorMsg(
                            `Saved · exchange ok (${probe.diagnostics.len} chars · ${probe.diagnostics.prefix}…${probe.diagnostics.suffix})`,
                          )
                        } else {
                          const ws =
                            probe.diagnostics.hadInvisible
                              ? ' · paste had whitespace/invisible chars (stripped on save)'
                              : ''
                          setCursorMsg(
                            `Saved · exchange failed: ${probe.message}${ws}`,
                          )
                        }
                      } catch {
                        setCursorMsg('Saved')
                      }
                    })
                    .catch((e) => setCursorMsg(e instanceof Error ? e.message : String(e)))
                    .finally(() => setCursorBusy(false))
                }}
              >
                Save
              </button>
              {cursorConfigured && (
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost text-sm !min-h-10"
                  disabled={cursorBusy}
                  onClick={() => {
                    setCursorBusy(true)
                    void api
                      .clearCursorCredentials()
                      .then(() => {
                        setCursorConfigured(false)
                        setCursorHint(null)
                        setCursorMsg('Cleared')
                      })
                      .catch((e) => setCursorMsg(e instanceof Error ? e.message : String(e)))
                      .finally(() => setCursorBusy(false))
                  }}
                >
                  Remove
                </button>
              )}
            </div>
            {cursorMsg && <p className="text-xs text-sky">{cursorMsg}</p>}
            <button
              type="button"
              className="hb-btn hb-btn-ghost w-full !min-h-10 text-sm"
              onClick={() => {
                if (onOpenUsage) onOpenUsage()
                else setScene('usage')
              }}
            >
              Usage →
            </button>
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }


  if (scene === 'webhooks') {
    return (
      <>
        <SceneShell
          title="Job webhooks"
          hint="Delivery health, default wake URL, and a test ping. Auth is never shown here."
          onBack={goHub}
        >
          <WebhookHealthPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'callbackAuth') {
    return (
      <>
        <SceneShell
          title="Job webhook auth"
          hint="Encrypted default Authorization header for cursor-job webhooks. Per-job callbackAuth still wins."
          onBack={goHub}
        >
          <section className="hb-surface p-3.5 space-y-3">
            {callbackAuthEnvSet && (
              <p className="text-xs text-amber" role="status">
                HOMEBASE_CALLBACK_AUTH is still set in the environment (for example
                /var/lib/homebased/.env). It is no longer used for webhook delivery.
                If the vault was empty it was copied here once — remove the env var
                so this warning goes away. The value itself is never shown.
              </p>
            )}
            <p className="text-xs text-mute">
              {callbackAuthConfigured
                ? callbackAuthHint
                  ? `Stored token ${callbackAuthHint}`
                  : 'A default token is set.'
                : 'Optional. Bots can still pass callbackAuth on each job.'}
            </p>
            <input
              type="password"
              autoComplete="off"
              className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono"
              placeholder={
                callbackAuthConfigured
                  ? callbackAuthHint || 'Replace token…'
                  : 'e.g. Bearer …'
              }
              value={callbackAuthValue}
              onChange={(e) => setCallbackAuthValue(e.target.value)}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-primary text-sm !min-h-10"
                disabled={callbackAuthBusy || !callbackAuthValue.trim()}
                onClick={() => {
                  setCallbackAuthBusy(true)
                  setCallbackAuthMsg('')
                  void api
                    .setCallbackAuth(callbackAuthValue.trim())
                    .then((s) => {
                      setCallbackAuthConfigured(true)
                      setCallbackAuthHint(s.hint)
                      setCallbackAuthEnvSet(!!s.envSet)
                      setCallbackAuthValue('')
                      setCallbackAuthMsg('Saved')
                    })
                    .catch((e) =>
                      setCallbackAuthMsg(e instanceof Error ? e.message : String(e)),
                    )
                    .finally(() => setCallbackAuthBusy(false))
                }}
              >
                Save
              </button>
              {callbackAuthConfigured && (
                <button
                  type="button"
                  className="hb-btn hb-btn-ghost text-sm !min-h-10"
                  disabled={callbackAuthBusy}
                  onClick={() => {
                    setCallbackAuthBusy(true)
                    void api
                      .clearCallbackAuth()
                      .then((s) => {
                        setCallbackAuthConfigured(false)
                        setCallbackAuthHint(null)
                        setCallbackAuthEnvSet(!!s.envSet)
                        setCallbackAuthMsg('Cleared')
                      })
                      .catch((e) =>
                        setCallbackAuthMsg(e instanceof Error ? e.message : String(e)),
                      )
                      .finally(() => setCallbackAuthBusy(false))
                  }}
                >
                  Remove
                </button>
              )}
            </div>
            {callbackAuthMsg && <p className="text-xs text-sky">{callbackAuthMsg}</p>}
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'usage') {
    return (
      <>
        <SceneShell
          title="AI usage"
          hint="Same numbers as Cursor Spending."
          onBack={goHub}
        >
          <UsageBillingPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'email') {
    return (
      <>
        <SceneShell
          title="Email alerts"
          hint="Suspicious auth + AI while you are away. Not for every ping."
          onBack={() => {
            void api
              .emailAlerts()
              .then((s) => {
                setEmailReady(!!s.ready)
                setEmailOn(!!s.enabled)
              })
              .catch(() => undefined)
            goHub()
          }}
        >
          <EmailAlertsPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'notifications') {
    return (
      <>
        <SceneShell
          title="Notifications"
          hint="Toasts + ping in-app. Browser banners optional."
          onBack={goHub}
        >
          <section className="hb-surface p-3.5 space-y-2.5">
            <DesktopNotificationsSettings />
            <button
              type="button"
              role="switch"
              aria-checked={prefs.sound}
              onClick={() => {
                unlockAudio()
                setSound(!prefs.sound)
                if (!prefs.sound) {
                  ping({
                    title: 'Sound on',
                    body: 'You will hear a ping for new alerts',
                    level: 'success',
                  })
                }
              }}
              className="w-full flex items-center justify-between gap-3 text-left rounded-xl border border-line bg-panel-2/60 px-3 py-3"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold">Ping sound</span>
                <span className="block text-xs text-mute mt-0.5 leading-snug">
                  Short beep when Cursor finishes or an alert arrives
                </span>
              </span>
              <span
                className={`hb-switch shrink-0 ${prefs.sound ? 'hb-switch--on' : ''}`}
                aria-hidden
              >
                <span className="hb-switch-knob" />
              </span>
            </button>

            <button
              type="button"
              role="switch"
              aria-checked={prefs.os && permission === 'granted'}
              onClick={() => {
                void (async () => {
                  unlockAudio()
                  if (permission !== 'granted') {
                    const perm = await enableOsNotifications()
                    if (perm === 'granted') {
                      setNotifyMsg('Browser notifications enabled')
                      ping({
                        title: 'Alerts ready',
                        body: 'You will get a system notification when Cursor finishes',
                        level: 'success',
                      })
                    } else if (perm === 'denied') {
                      setNotifyMsg('Permission blocked — check site settings in Chrome')
                    } else if (perm === 'unsupported') {
                      setNotifyMsg(
                        'This browser has no Notification API. Toasts + sound still work; try Add to Home Screen on iPhone.',
                      )
                    } else {
                      setNotifyMsg('Permission not granted yet')
                    }
                    return
                  }
                  setOs(!prefs.os)
                  setNotifyMsg(prefs.os ? 'System banners off' : 'System banners on')
                })()
              }}
              className="w-full flex items-center justify-between gap-3 text-left rounded-xl border border-line bg-panel-2/60 px-3 py-3"
            >
              <span className="min-w-0">
                <span className="block text-sm font-semibold">Browser / lock screen</span>
                <span className="block text-xs text-mute mt-0.5 leading-snug">
                  Status:{' '}
                  {permission === 'granted'
                    ? prefs.os
                      ? 'allowed'
                      : 'allowed (off)'
                    : permission === 'denied'
                      ? 'blocked'
                      : permission === 'unsupported'
                        ? 'unsupported'
                        : 'not asked'}
                </span>
              </span>
              <span
                className={`hb-switch shrink-0 ${
                  prefs.os && permission === 'granted' ? 'hb-switch--on' : ''
                }`}
                aria-hidden
              >
                <span className="hb-switch-knob" />
              </span>
            </button>
            {notifyMsg && <p className="text-xs text-sky">{notifyMsg}</p>}
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'setup') {
    return (
      <>
        <SceneShell title="Setup" hint="Run the first-run wizard again." onBack={goHub}>
          <section className="hb-surface p-3.5 space-y-2.5">
            <button
              type="button"
              className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
              onClick={() => {
                void api.saveOnboarding({ replay: true }).then(() => {
                  window.dispatchEvent(new Event('hb-onboarding-replay'))
                })
              }}
            >
              Replay setup
            </button>
          </section>
          <section className="hb-surface p-3.5 space-y-2 mt-3">
            <h3 className="text-sm font-semibold text-text">Unity doctor</h3>
            <p className="text-xs text-mute">
              Hub, Editor, WebGL module, license tier, and MCP bridge checks live
              under Settings → Unity (read-only).
            </p>
            <button
              type="button"
              className="hb-btn text-sm !min-h-11 w-full"
              onClick={() => setScene('unity')}
            >
              Open Unity checks
            </button>
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'unity') {
    return (
      <>
        <SceneShell
          title="Unity"
          hint="Read-only Hub / Editor / license / MCP bridge status."
          onBack={goHub}
        >
          <UnityPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'remote') {
    return (
      <>
        <SceneShell
          title="Remote Access"
          hint="Tailscale is the address that works from anywhere."
          onBack={goHub}
        >
          <RemoteAccessPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'wireguard') {
    return (
      <>
        <SceneShell title="WireGuard VPN" hint="Phone tunnel to this laptop." onBack={goHub}>
          <WireGuardPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'cloudflare') {
    return (
      <>
        <SceneShell
          title="Cloudflare Tunnel"
          hint="HTTPS remote access without opening a home port."
          onBack={goHub}
        >
          <section className="hb-surface">
            <CloudflarePanel embedded />
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'mcp') {
    return (
      <>
        <SceneShell
          title="MCP Server"
          hint="Network tools for AI clients — ops only; security stays in Settings."
          onBack={() => {
            void api
              .mcpServerStatus()
              .then((s) => {
                setMcpEnabled(s.enabled !== false)
                setMcpTokenCount(s.tokenCount || s.tokens?.length || 0)
              })
              .catch(() => undefined)
            goHub()
          }}
        >
          <McpDebugAccessSettings />
          <McpServerPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'git') {
    return (
      <>
        <SceneShell
          title="Git & GitHub"
          hint="Use your login-shell git/gh so pushes match your own terminal."
          onBack={goHub}
        >
          <GitGithubPanel onPresent={onPresent} />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'security') {
    return (
      <>
        <SceneShell
          title="Security"
          hint="Lockouts, trusted devices, and a human-only event log. Secrets are never stored here."
          onBack={goHub}
        >
          <SecurityPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'activity') {
    return (
      <>
        <SceneShell
          title="Activity history"
          hint="Secure audit of remotes — Web GUI and MCP. Not visible to AI."
          onBack={goHub}
        >
          <ActivityHistoryPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'services') {
    return (
      <>
        <SceneShell
          title="Services"
          hint="Restart Home Base from your phone (needs root install)."
          onBack={goHub}
        >
          <section className="hb-surface p-3.5 space-y-2.5">
            {(vpnUrl || lanUrl) && (
              <div className="rounded-xl border border-line bg-panel-2/50 px-3 py-2.5 text-xs space-y-1.5">
                <p className="text-mute leading-relaxed">
                  On phone VPN open the WireGuard URL — the Wi‑Fi address is only for the same LAN.
                </p>
                {vpnUrl && (
                  <p className="font-mono text-[12px] break-all">
                    <span className="text-mute">VPN · </span>
                    <a href={vpnUrl} className="text-sky underline-offset-2 hover:underline">
                      {vpnUrl}
                    </a>
                  </p>
                )}
                {lanUrl && (
                  <p className="font-mono text-[12px] break-all text-mute">LAN · {lanUrl}</p>
                )}
              </div>
            )}
            <HoldButton
              label={busy === 'homebased' ? '…' : 'Restart Home Base'}
              holdLabel="Hold…"
              holdMs={1600}
              tone="warn"
              disabled={!!busy}
              className="!min-h-10 text-sm w-full"
              title="Hold to restart Home Base — brief disconnect"
              onConfirm={() => void restartHb()}
            />
            <p className="text-xs text-mute">Hold to confirm — won’t fire on a tap.</p>
            {sysMsg && <p className="text-xs text-sky">{sysMsg}</p>}
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'storage') {
    return (
      <>
        <SceneShell title="Storage" hint="Cache, soft reset, and full erase." onBack={goHub}>
          <section className="hb-surface p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-10"
                onClick={() => setConfirmCache(true)}
              >
                Clear cache
              </button>
              <span className="text-xs text-mute">{cacheCount} items</span>
            </div>
            <p className="text-xs text-mute leading-snug">
              Browser cache only — chats on the server stay. To delete chats, use{' '}
              <button
                type="button"
                className="underline text-sky"
                onClick={() => setScene('clearChats')}
              >
                Clear chats
              </button>
              .
            </p>
            {cacheMsg && <p className="text-xs text-sky">{cacheMsg}</p>}
            <div className="border-t border-line pt-2.5 space-y-2">
              <p className="text-xs text-mute">
                Reset data keeps Bots (roster, memory and their workspace), password, PIN, Cursor key, and VPN / tunnel settings.
              </p>
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-10 w-full"
                onClick={() => setSoftStep(1)}
              >
                Reset data
              </button>
              {local && (
                <button
                  type="button"
                  className="hb-btn hb-btn-danger text-sm !min-h-10 w-full"
                  onClick={() => {
                    setHardStep(1)
                    setHardTyped('')
                  }}
                >
                  Erase everything
                </button>
              )}
              {resetMsg && <p className="text-xs text-sky">{resetMsg}</p>}
            </div>
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'session') {
    return (
      <>
        <SceneShell
          title="Session"
          hint={sessionHint ? `Signed in · ${sessionHint}` : 'End this browser session.'}
          onBack={goHub}
        >
          <section className="hb-surface p-3.5 space-y-2.5">
            <button
              type="button"
              className="hb-btn hb-btn-danger text-sm !min-h-11 w-full"
              onClick={() => setConfirmSignOut(true)}
            >
              Sign out
            </button>
          </section>
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'share') {
    return (
      <>
        <SceneShell
          title="Share & password"
          hint="Localhost only — QR login and password change."
          onBack={goHub}
        >
          <SharingTab embedded />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'about') {
    return (
      <>
        <SceneShell title="About & legal" onBack={goHub}>
          <LegalAbout />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'recursive') {
    return (
      <>
        <SceneShell
          title="Recursive"
          hint="Agent + verify-and-fix loop. Applies to the next job."
          onBack={goHub}
        >
          <RecursiveSettings />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'cloudAgents') {
    return (
      <>
        <SceneShell
          title="Cloud Agents"
          hint="Bot and MCP launches use the caps and an approval card. Launches from this browser do not."
          onBack={goHub}
        >
          <CloudAgentsSettings />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'bots') {
    return (
      <>
        <SceneShell
          title="Bots"
          hint="How much your bots work together, how hard each one thinks, and the default model."
          onBack={goHub}
        >
          <BotsSettings />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'forma') {
    return (
      <>
        <SceneShell
          title="Forma 3D viewer"
          hint="Render .glb / .obj / .stl models. Third-party code, off until you turn it on."
          onBack={goHub}
        >
          <FormaPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'clearChats') {
    return (
      <>
        <SceneShell
          title="Clear chats"
          hint="Bulk delete chats by workspace. Permanent — see the count before you confirm."
          onBack={goHub}
        >
          <ClearChatsPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'clearBotChats') {
    return (
      <>
        <SceneShell
          title="Clear Home Base bot messages"
          hint="Wipe bot and group message history only. Bots, groups, and memory stay."
          onBack={goHub}
        >
          <ClearBotChatsPanel />
        </SceneShell>
        {modals}
      </>
    )
  }

  if (scene === 'voice') {
    return (
      <>
        <SceneShell
          title="Voice check"
          hint="Diagnose Talk / mic blockers — especially on iPhone & iPad. See docs/VOICE-IOS.md."
          onBack={goHub}
        >
          <VoiceCheck />
        </SceneShell>
        {modals}
      </>
    )
  }

  const terms = query.toLowerCase().trim().split(/\s+/)
  const visibleGroups = hubGroups.map((group) => ({
    ...group,
    rows: group.rows.filter((row) => {
      if (row.localOnly && !local) return false
      const text = [group.label, row.title, row.hint, row.keywords].join(' ').toLowerCase()
      return terms.every((term) => text.includes(term))
    }),
  })).filter((group) => group.rows.length)

  return (
    <>
      <div className="h-full overflow-y-auto">
        <div className="hb-console-page hb-settings-hub hb-enter">
          <header className="hb-area-head">
            {onHome && <HomeIconButton onClick={onHome} />}
            <div>
              <h1>Settings</h1>
              <p className="text-mute text-xs mt-1">
                <BrandTitle name={identity.displayName} />
                {version ? ` · v${version}` : ''}
                {backup ? ' · backup build' : ''}
                {sessionHint ? ` · ${sessionHint}` : ''}
              </p>
            </div>
            <label className="hb-settings-search">
              <ConsoleIcon name="search" />
              <input
                className="hb-input"
                type="search"
                placeholder="Search settings"
                aria-label="Search settings"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          </header>

          {backup && (
            <div className="rounded-xl border border-warn/40 bg-warn/10 px-3 py-2.5 text-sm text-warn">
              Running last known-good build after a failed deploy. Redeploy when ready.
            </div>
          )}

          <p role="status" className={visibleGroups.length ? 'sr-only' : 'hb-surface hb-empty'}>
            {visibleGroups.length
              ? `${visibleGroups.reduce((count, group) => count + group.rows.length, 0)} settings`
              : 'No matching settings. Try another name or clear the search.'}
          </p>
          <div className="hb-settings-grid">
            {visibleGroups.map((group) => (
              <section key={group.label} className="hb-surface hb-settings-group" data-caution={group.icon === 'contingency'}>
                <h2 className="hb-label"><ConsoleIcon name={group.icon} />{group.label}</h2>
                <div className="hb-settings-rows">
                  {group.rows.map((row) => (
                    <SettingsRow
                      key={row.id}
                      id={row.id}
                      title={row.title}
                      hint={row.hint}
                      clear={row.clear}
                      onClick={() => {
                        if (row.id === 'usage' && onOpenUsage) {
                          onOpenUsage()
                          return
                        }
                        setScene(row.id)
                      }}
                    />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </div>
      {modals}
    </>
  )
}
