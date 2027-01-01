import { clearSession, getCsrfToken, type AuthLostReason } from './auth'
import type {
  AccessWidget,
  BotBrowserStatus,
  BotChatMode,
  BotGroup,
  BotMemoryItem,
  BotPresenceForm,
  BotProfile,
  BotRoutine,
  BotSection,
  BotSkills,
  BotsActivity,
  BotsSettings,
  CursorJobRow,
  FsEntry,
  NotificationItem,
  Project,
  RecursiveSettingsDto,
  Session,
  TraceLine,
} from './types'

/**
 * Same-origin paths only — identical in dev and prod:
 * - prod: Bun serves SPA + API on :8888
 * - dev: Next (:3081 via scripts/dev.mjs) proxies /api and /ws → API (:8081)
 * Never hardcode host/port here.
 */

function authHeaders(method?: string): HeadersInit {
  const headers: Record<string, string> = {}
  const csrf = getCsrfToken()
  const m = (method || 'GET').toUpperCase()
  if (csrf && m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS') {
    headers['X-CSRF-Token'] = csrf
  }
  return headers
}

export type McpDebugAccessAuditEntry = {
  at: number
  kind: 'toggle' | 'action'
  actorId: string
  actorLabel: string
  action: string
  target: string
  result: 'ok' | 'error'
  error?: string
  from?: boolean
  to?: boolean
}

export type McpDebugAccessStatus = {
  enabled: boolean
  changedAt: number | null
  changedBy: string | null
  pinRequired?: boolean
  audit?: McpDebugAccessAuditEntry[]
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders(init?.method),
      ...(init?.headers || {}),
    },
  })
  if (!res.ok) {
    let detail: unknown = res.statusText
    try {
      detail = await res.json()
    } catch {
      /* ignore */
    }
    const payload =
      typeof detail === 'object' && detail && 'detail' in detail
        ? (detail as { detail: unknown }).detail
        : detail
    const message =
      typeof payload === 'string'
        ? payload
        : payload && typeof payload === 'object' && 'message' in payload && typeof (payload as { message?: unknown }).message === 'string'
          ? String((payload as { message: string }).message)
          : payload != null
            ? JSON.stringify(payload)
            : String(detail)
    const err = new Error(message) as Error & { status?: number; detail?: unknown }
    err.status = res.status
    err.detail = typeof detail === 'object' && detail && 'detail' in detail
      ? (detail as { detail: unknown }).detail
      : detail
    // Session 401s drop the local JWT. Credential errors (bad PIN / password) must not.
    if (res.status === 401) {
      const code =
        typeof err.detail === 'object' && err.detail && 'code' in err.detail
          ? String((err.detail as { code?: string }).code || '')
          : ''
      const reasons: Record<string, AuthLostReason> = {
        expired: 'expired',
        invalid_token: 'unauthorized',
        missing_token: 'unauthorized',
        stale_session: 'stale_session',
        invalid_kind: 'unauthorized',
        share_token: 'unauthorized',
      }
      const credentialCodes = new Set(['bad_password', 'bad_pin', 'invalid_password'])
      if (code && reasons[code]) {
        clearSession(reasons[code])
      } else if (credentialCodes.has(code)) {
        // Wrong password or PIN on an already signed-in re-auth. Keep the session.
      } else if (!code) {
        const msg = String(
          typeof err.detail === 'object' && err.detail && 'message' in err.detail
            ? (err.detail as { message?: string }).message || ''
            : err.detail || '',
        )
        const credential = /invalid password|incorrect password|incorrect pin|bad_pin|bad_password/i.test(msg)
        if (!credential) clearSession('unauthorized')
      }
    }
    // Server-side App PIN gate — tell PinLock to cover the UI (no error chrome for 423).
    if (res.status === 423) {
      try {
        window.dispatchEvent(new CustomEvent('hb-pin-lock', { detail: err }))
      } catch {
        /* ignore */
      }
    }
    throw err
  }
  return res.json() as Promise<T>
}

export async function wsUrl(path: string): Promise<string> {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const minted = await request<{ ticket: string; expiresAt: number; expiresIn: number }>(
    '/api/ws-ticket',
    { method: 'POST' },
  )
  const sep = path.includes('?') ? '&' : '?'
  return `${proto}//${location.host}${path}${sep}ticket=${encodeURIComponent(minted.ticket)}`
}

export type CloudAgentRow = {
  id: string
  name: string
  status: string
  statusLabel: string
  archived: boolean
  repoUrl: string
  startingRef: string
  branch: string
  model: string
  prompt: string
  result: string
  runtime: string
  prUrl: string
  url: string
  createdAt: number
  homebase: boolean
}

export type CloudAgentSettings = {
  maxConcurrent: number
  maxPerDay: number
  repoAllowlist: string[]
  protectedBranches: string[]
  protectedExtras: string[]
  aiProvider: string
  keyCheck: 'unknown' | 'pass' | 'fail'
  keyKind: 'user' | 'service' | 'unauthorized' | null
  active: number
  spentToday: number
}

type SessionResponse = {
  ok: boolean
  token?: string
  csrfToken: string
  expiresAt: number
  expiresIn: number
  shareConsumed?: boolean
}

export const api = {
  health: () =>
    request<{
      ok: boolean
      cursorConfigured: boolean
      passwordSet: boolean
      model: string
      jwtTtlSec: number
      version?: string
      backup?: boolean
      displayName?: string
      lanHost?: string | null
      vpnHost?: string | null
      advertiseHost?: string | null
      port?: number
      httpsPort?: number | null
      urls?: {
        lan: string | null
        vpn: string | null
        lanHttps?: string | null
        vpnHttps?: string | null
      }
      wireguard?: {
        installed: boolean
        configured: boolean
        active: boolean
        iface: string | null
        host: string | null
      }
      cloudAgents?: {
        ok: boolean
        keyCheck: 'unknown' | 'pass' | 'fail'
        keyKind: 'user' | 'service' | 'unauthorized' | null
      }
    }>('/api/health'),
  cloudAgentSettings: () =>
    request<CloudAgentSettings>('/api/cloud-agents/settings'),
  cloudAgentSettingsPut: (body: Partial<CloudAgentSettings>) =>
    request<CloudAgentSettings>('/api/cloud-agents/settings', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  cloudAgents: () => request<{ agents: CloudAgentRow[]; live: boolean }>('/api/cloud-agents'),
  cloudAgent: (id: string) => request<CloudAgentRow>(`/api/cloud-agents/${encodeURIComponent(id)}`),
  cloudAgentLog: (id: string) =>
    request<{ ok: boolean; id: string; result: string; snapshot: string; homebase: boolean }>(
      `/api/cloud-agents/${encodeURIComponent(id)}/log`,
    ),
  cloudAgentLaunch: (body: {
    repoUrl: string
    startingRef: string
    prompt: string
    model?: string
    name?: string
    autoCreatePR?: boolean
  }) =>
    request<{ ok: boolean; id: string; runId: string; url: string; status: string }>('/api/cloud-agents', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  cloudAgentFollowup: (id: string, prompt: string) =>
    request<{ ok: boolean; runId: string; status: string }>(
      `/api/cloud-agents/${encodeURIComponent(id)}/followup`,
      { method: 'POST', body: JSON.stringify({ prompt: { text: prompt } }) },
    ),
  cloudAgentCancel: (id: string) =>
    request<{ ok: boolean; runId: string }>(`/api/cloud-agents/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  serverIdentity: () =>
    request<{
      displayName: string
      suggestedName: string
      ownerGuess: string
      customized: boolean
    }>('/api/server/identity'),
  sdkWorkerCap: () =>
    request<{
      ok: boolean
      enabled: boolean
      ramMb: number
      toolsRamMb: number
      chromeRamMb: number
      hostReserveMb: number
      cpuPercent: number
      cpuHoldMs: number
      leftoverHoldMs: number
    }>('/api/sdk-worker-cap'),
  setSdkWorkerCap: (body: {
    enabled?: boolean
    ramMb?: number
    toolsRamMb?: number
    chromeRamMb?: number
    hostReserveMb?: number
    cpuPercent?: number
    cpuHoldMs?: number
    leftoverHoldMs?: number
  }) =>
    request<{
      ok: boolean
      enabled: boolean
      ramMb: number
      toolsRamMb: number
      chromeRamMb: number
      hostReserveMb: number
      cpuPercent: number
      cpuHoldMs: number
      leftoverHoldMs: number
    }>('/api/sdk-worker-cap', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  setServerIdentity: (displayName: string) =>
    request<{
      ok: boolean
      displayName: string
      suggestedName: string
      ownerGuess: string
      customized: boolean
    }>('/api/server/identity', {
      method: 'POST',
      body: JSON.stringify({ displayName }),
    }),
  version: () => request<{ version: string; backup: boolean }>('/api/version'),
  viewStatus: () =>
    request<{
      ok: boolean
      display: string
      xauthority: boolean
      screenW: number
      screenH: number
      monitors?: {
        index: number
        label: string
        left: number
        top: number
        width: number
        height: number
      }[]
      clients: number
      error?: string
      fps?: number
      kbps?: number
    }>('/api/view/status'),
  systemStatus: () =>
    request<{
      wireguard: { id: string; unit: string; conf: string }[]
      homebasedUnit: string
      version: string
      backup: boolean
      lanHost?: string | null
      vpnHost?: string | null
      advertiseHost?: string | null
      port?: number
      httpsPort?: number | null
      urls?: {
        lan: string | null
        vpn: string | null
        lanHttps?: string | null
        vpnHttps?: string | null
      }
    }>('/api/system/status'),
  tlsStatus: () =>
    request<{
      enabled: boolean
      httpsPort: number | null
      httpPort: number
      materialPresent: boolean
      caDownloadPath: string
      trustHint: string
      urls: {
        vpnHttp: string | null
        vpnHttps: string | null
        lanHttp: string | null
        lanHttps: string | null
      }
    }>('/api/tls/status'),
  tlsEnsure: (force?: boolean) =>
    request<{
      ok: boolean
      created: boolean
      dir: string
      error?: string
      enabled: boolean
      httpsPort: number | null
      urls: {
        vpnHttp: string | null
        vpnHttps: string | null
        lanHttp: string | null
        lanHttps: string | null
      }
    }>('/api/tls/ensure', {
      method: 'POST',
      body: JSON.stringify({ force: !!force }),
    }),
  presenceHeartbeat: (body?: { area?: string; tab?: string; label?: string }) =>
    request<{ ok: boolean }>('/api/presence/heartbeat', {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),
  logActivity: (
    kind: string,
    summary: string,
    detail?: Record<string, unknown>,
  ) =>
    request<{ ok: boolean }>('/api/activity', {
      method: 'POST',
      body: JSON.stringify({ kind, summary, detail }),
    }),
  activityHistory: (opts?: {
    day?: string
    source?: string
    limit?: number
    offset?: number
  }) => {
    const q = new URLSearchParams()
    if (opts?.day) q.set('day', opts.day)
    if (opts?.source) q.set('source', opts.source)
    if (opts?.limit != null) q.set('limit', String(opts.limit))
    if (opts?.offset != null) q.set('offset', String(opts.offset))
    const qs = q.toString()
    return request<{
      day: string
      days: string[]
      total: number
      events: {
        at: number
        source: string
        kind: string
        summary: string
        actor?: string
        peerIp?: string
        detail?: Record<string, unknown>
      }[]
    }>(`/api/activity${qs ? `?${qs}` : ''}`)
  },
  clearActivityDay: (day: string) =>
    request<{ ok: boolean; removed: boolean }>('/api/activity', {
      method: 'DELETE',
      body: JSON.stringify({ day }),
    }),
  emailAlerts: () =>
    request<{
      enabled: boolean
      provider: 'resend' | 'smtp'
      to: string
      from: string
      smtpHost: string
      smtpPort: number
      smtpUser: string
      smtpSecure: boolean
      resendConfigured: boolean
      resendHint: string | null
      smtpPassConfigured: boolean
      ready: boolean
      updatedAt?: number
      scopes: { suspiciousAuth: true; aiAwayAccess: true }
      seat: {
        away: boolean
        reason: string
        idleMs: number | null
        locked: boolean
        detail?: string
      }
    }>('/api/email-alerts'),
  saveEmailAlerts: (body: {
    enabled?: boolean
    provider?: 'resend' | 'smtp'
    to?: string
    from?: string
    smtpHost?: string
    smtpPort?: number
    smtpUser?: string
    smtpSecure?: boolean
    resendApiKey?: string
    smtpPass?: string
  }) =>
    request<{ ok: boolean; ready: boolean; enabled: boolean }>('/api/email-alerts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  testEmailAlerts: () =>
    request<{ ok: boolean }>('/api/email-alerts/test', { method: 'POST', body: '{}' }),
  clearEmailAlertSecrets: () =>
    request<{ ok: boolean }>('/api/email-alerts/secrets', { method: 'DELETE' }),
  mcpServerStatus: () =>
    request<{
      enabled: boolean
      allowMcpWorkspaceCreate: boolean
      allowMcpGitWrite: boolean
      allowMcpGithubRepos: boolean
      features: {
        projects: boolean
        notifications: boolean
        status: boolean
        homeAccess: boolean
        vision: boolean
        browser: boolean
        presence: boolean
      }
      featureMeta: {
        id:
          | 'projects'
          | 'notifications'
          | 'status'
          | 'homeAccess'
          | 'vision'
          | 'browser'
          | 'presence'
        label: string
        hint: string
        defaultOn: boolean
      }[]
      updatedAt?: number
      endpointPath: string
      url: string | null
      version: string
      tokenCount: number
      tokens: {
        id: string
        prefix: string
        label: string
        createdAt: number
        kind?: string
        lastUsedAt?: number
        lastUsedIp?: string
        accessExpiresAt?: number
        refreshExpiresAt?: number
        secondsRemaining?: number | null
        nearExpiry?: boolean
      }[]
      catalog: {
        allowed: {
          name: string
          description: string
          feature: string
        }[]
        disabled: {
          name: string
          description: string
          feature: string
        }[]
        humanOnly: string[]
        features: Record<string, boolean>
      }
      clientConfigs: { cursorMcpJson: string; genericUrl: string }
      grokGuide: string
    }>('/api/mcp-server'),
  setMcpServer: (body: {
    enabled?: boolean
    allowMcpWorkspaceCreate?: boolean
    allowMcpGitWrite?: boolean
    allowMcpGithubRepos?: boolean
    features?: Partial<{
      projects: boolean
      notifications: boolean
      status: boolean
      homeAccess: boolean
      vision: boolean
      browser: boolean
      presence: boolean
    }>
  }) =>
    request<{
      ok: boolean
      enabled: boolean
      features: {
        projects: boolean
        notifications: boolean
        status: boolean
        homeAccess: boolean
        vision: boolean
        browser: boolean
        presence: boolean
      }
      url: string | null
      tokenCount: number
      tokens: { id: string; prefix: string; label: string; createdAt: number }[]
      catalog: {
        allowed: { name: string; description: string; feature: string }[]
        disabled: { name: string; description: string; feature: string }[]
        humanOnly: string[]
      }
      clientConfigs: { cursorMcpJson: string; genericUrl: string }
      grokGuide: string
      endpointPath: string
    }>('/api/mcp-server', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  setMcpServerEnabled: (enabled: boolean) =>
    request<{
      ok: boolean
      enabled: boolean
      url: string | null
      tokenCount: number
      tokens: { id: string; prefix: string; label: string; createdAt: number }[]
      catalog: {
        allowed: { name: string; description: string; feature: string }[]
        disabled: { name: string; description: string; feature: string }[]
        humanOnly: string[]
      }
      clientConfigs: { cursorMcpJson: string; genericUrl: string }
      endpointPath: string
    }>('/api/mcp-server', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  mintMcpToken: (label?: string) =>
    request<{
      ok: boolean
      id: string
      token: string
      accessToken: string
      refreshToken: string
      prefix: string
      refreshPrefix: string
      label: string
      createdAt: number
      kind: 'connector'
      accessExpiresAt: number
      accessExpiresIn: number
      refreshExpiresAt: number
      tokens: {
        id: string
        prefix: string
        label: string
        createdAt: number
        kind?: string
        lastUsedAt?: number
        lastUsedIp?: string
      }[]
      clientConfigs: { cursorMcpJson: string; genericUrl: string }
      url: string | null
    }>('/api/mcp-server/tokens', {
      method: 'POST',
      body: JSON.stringify({ label: label || undefined }),
    }),
  rotateMcpToken: (id: string) =>
    request<{
      ok: boolean
      id: string
      token: string
      accessToken: string
      refreshToken: string
      prefix: string
      refreshPrefix: string
      label: string
      accessExpiresAt: number
      accessExpiresIn: number
    }>(`/api/mcp-server/tokens/${encodeURIComponent(id)}/rotate`, { method: 'POST', body: '{}' }),
  revokeMcpToken: (id: string) =>
    request<{
      ok: boolean
      tokens: { id: string; prefix: string; label: string; createdAt: number }[]
    }>(`/api/mcp-server/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  revokeAllMcpTokens: () =>
    request<{ ok: boolean; revoked: number; tokens: unknown[] }>(
      '/api/mcp-server/tokens/revoke-all',
      { method: 'POST', body: '{}' },
    ),
  securityEvents: (opts?: {
    source?: string
    event?: string
    ip?: string
    result?: string
    class?: string
    q?: string
    from?: string
    to?: string
    offset?: number
    limit?: number
  }) => {
    const q = new URLSearchParams()
    if (opts) {
      for (const [k, v] of Object.entries(opts)) {
        if (v != null && v !== '' && v !== 'all') q.set(k, String(v))
      }
    }
    const qs = q.toString()
    return request<{
      total: number
      offset: number
      limit: number
      days: string[]
      integrityOk: boolean
      integrityError?: string
      tamperedAt?: { day: string; line: number }
      events: {
        id: string
        ts: string
        event: string
        source: string
        ip: string
        result: string
        class: string
        classLabel: string
        userAgent?: string
        status?: number
        connectorLabel?: string
        wgPeerName?: string
        deviceId?: string
        deviceName?: string
        trusted?: boolean
        firstSeen?: boolean
        message?: string
        retryAfter?: number
        remainingAttempts?: number
        failCount?: number
        method?: string
        previousFailCount?: number
        previousLockedUntil?: number
        emailSent?: boolean
        emailGap?: string
      }[]
    }>(`/api/security/events${qs ? `?${qs}` : ''}`)
  },
  securityStatus: () =>
    request<{
      lockout: { failCount: number; locked: boolean; retryAfter: number; threshold: number; localSeatRecovery?: boolean }
      mcpLockout: { failCount: number; locked: boolean; retryAfter: number; threshold: number; ip: string }
      devices: {
        id: string
        name: string
        trusted: boolean
        ip: string
        userAgent?: string
        class: string
        wgPeerName?: string
        connectorLabel?: string
        firstSeenAt: number
        lastSeenAt: number
        seenCount: number
      }[]
      stats: { files: number; bytes: number; headCount: number }
    }>('/api/security/status'),
  updateSecurityDevice: (id: string, patch: { name?: string; trusted?: boolean }) =>
    request<{
      ok: boolean
      device: {
        id: string
        name: string
        trusted: boolean
        ip: string
        class: string
      }
    }>(`/api/security/devices/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  securityExportUrl: (opts?: Record<string, string>, format: 'csv' | 'json' = 'json') => {
    const q = new URLSearchParams({ format })
    if (opts) {
      for (const [k, v] of Object.entries(opts)) {
        if (v) q.set(k, v)
      }
    }
    return `/api/security/export?${q}`
  },
  restartHomebased: () =>
    request<{ ok: boolean; unit: string; active: boolean }>('/api/system/restart/homebased', {
      method: 'POST',
      body: '{}',
    }),
  restartWireguard: (iface?: string) =>
    request<{ ok: boolean; results: { ok: boolean; unit: string }[] }>(
      '/api/system/restart/wireguard',
      { method: 'POST', body: JSON.stringify({ iface: iface || null }) },
    ),
  remoteAccess: () =>
    request<{
      ok: true
      selected: 'tailscale' | 'wireguard' | 'cloudflare' | null
      url: string | null
      errors: { id: 'tailscale' | 'wireguard' | 'cloudflare'; error: string }[]
      remoteUrl: string | null
      serveUrl: string | null
      hostAccepted: boolean
      cloudflare: {
        id: 'cloudflare'
        installed: boolean
        up: boolean
        url: string | null
        error: string | null
      }
      tailscale: {
        installed: boolean
        connected: boolean
        needsLogin: boolean
        backendState: string | null
        tailscaleIp: string | null
        magicDns: string | null
        remoteUrl: string | null
        serveUrl: string | null
        authUrl: string | null
        advertiseLan: boolean
        lanCidr: string | null
        routeApproval: string | null
        installCommand: string
        upCommand: string
        bootError: string | null
        serveError: string | null
        error: string | null
        version: string | null
      }
      wireguard: {
        installed?: boolean
        configured: boolean
        active: boolean
        serverPublicKey: string | null
        fingerprint: string | null
        listenPort: number | null
        mismatch: string[]
        error: string | null
        version?: string | null
        peers: {
          publicKey: string
          allowedIps: string | null
          latestHandshake: number | null
          rxBytes: number | null
          txBytes: number | null
        }[]
      }
    }>('/api/remote-access'),
  tailscaleLogin: () =>
    request<{
      state: 'not_installed' | 'needs_login' | 'login_expired' | 'running' | 'timeout' | 'error'
      loginUrl: string | null
      remoteUrl: string | null
      magicDns: string | null
      message: string | null
      operatorCommand: string | null
      installUrl: string
      installs: { os: string; url: string }[]
    }>('/api/remote-access/tailscale/login'),
  installRemote: async (path: string, onLine: (line: string) => void) => {
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders('POST'),
      },
      body: '{}',
    })
    if (!res.ok || !res.body) {
      throw new Error((await res.text()) || res.statusText)
    }
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let done: { ok?: boolean; error?: string | null; manualCommand?: string } | null = null
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      buf += dec.decode(chunk.value, { stream: true })
      const parts = buf.split('\n')
      buf = parts.pop() || ''
      for (const part of parts) {
        if (!part.trim()) continue
        const obj = JSON.parse(part) as { line?: string; done?: boolean; ok?: boolean; error?: string | null; manualCommand?: string }
        if (obj.line) onLine(obj.line)
        if (obj.done) done = obj
      }
    }
    if (!done?.ok) {
      const err = new Error(done?.error || 'install failed') as Error & { manualCommand?: string }
      err.manualCommand = done?.manualCommand || ''
      throw err
    }
    return done
  },
  tailscaleLoginStart: () =>
    request<{
      state: 'not_installed' | 'needs_login' | 'login_expired' | 'running' | 'timeout' | 'error'
      loginUrl: string | null
      remoteUrl: string | null
      magicDns: string | null
      message: string | null
      operatorCommand: string | null
      installUrl: string
      installs: { os: string; url: string }[]
    }>('/api/remote-access/tailscale/login', { method: 'POST', body: '{}' }),
  remoteAccessUp: () =>
    request<Record<string, unknown>>('/api/remote-access/tailscale/up', {
      method: 'POST',
      body: '{}',
    }),
  remoteAccessRoutes: (advertiseLan: boolean) =>
    request<Record<string, unknown>>('/api/remote-access/tailscale/routes', {
      method: 'POST',
      body: JSON.stringify({ advertiseLan }),
    }),
  wireguardStatus: () =>
    request<{
      installed: boolean
      configured: boolean
      active: boolean
      root: boolean
      managedByHomebase: boolean
      iface: string
      tools: { wg: boolean; wgQuick: boolean; iptables: boolean }
      state: {
        iface: string
        listenPort: number
        endpoint: string
        publicHost?: string
        lanHost?: string
        lanCidr: string
        vpnCidr: string
        serverAddress: string
      } | null
      clients: {
        id: string
        name: string
        address: string
        publicKey: string
        createdAt: number
        hasConfig: boolean
      }[]
      access: {
        lanHost: string | null
        vpnHost: string | null
        publicEndpoint: string | null
        publicEndpointSource: 'configured' | null
        publicEndpointError: string | null
        suggestedEndpoint: string | null
        outboundIface: string | null
        lanCidr: string | null
        dns: string
        reachabilityHint: string | null
      }
      portForward: {
        proto: string
        wanPort: number
        lanIp: string | null
        lanPort: number
      }
      appStore: { ios: string; android: string }
      defaults: {
        iface: string
        listenPort: number
        vpnCidr: string
        serverAddress: string
      }
      interfaces: {
        id: string
        configured: boolean
        active: boolean
        enabled: boolean
        peersLive: {
          publicKey: string
          endpoint: string | null
          latestHandshake: string | null
          transfer: string | null
        }[]
      }[]
    }>('/api/wireguard/status'),
  wireguardInstall: () =>
    request<{ ok: boolean; tools: { wg: boolean; wgQuick: boolean } }>(
      '/api/wireguard/install',
      { method: 'POST', body: '{}' },
    ),
  wireguardSetup: (body: {
    endpoint?: string
    listenPort?: number
    clientName?: string
    force?: boolean
  }) =>
    request<{
      ok: boolean
      active: boolean
      message?: string
      client?: { id: string; name: string; address: string; config: string }
      portForward?: {
        proto: string
        wanPort: number
        lanIp: string
        lanPort: number
      }
    }>('/api/wireguard/setup', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  wireguardAdopt: (body: { iface?: string; endpoint?: string } = {}) =>
    request<{ ok: boolean }>('/api/wireguard/adopt', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  wireguardStart: (iface?: string) =>
    request<{ ok: boolean; active: boolean }>('/api/wireguard/start', {
      method: 'POST',
      body: JSON.stringify({ iface }),
    }),
  wireguardStop: (iface?: string) =>
    request<{ ok: boolean; active: boolean }>('/api/wireguard/stop', {
      method: 'POST',
      body: JSON.stringify({ iface }),
    }),
  wireguardRestartIface: (iface?: string) =>
    request<{ ok: boolean; active: boolean }>('/api/wireguard/restart', {
      method: 'POST',
      body: JSON.stringify({ iface }),
    }),
  wireguardAddClient: (body: { name?: string; rotateId?: string } = {}) =>
    request<{
      ok: boolean
      client: { id: string; name: string; address: string; config: string }
    }>('/api/wireguard/clients', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  wireguardClientConfig: (id: string) =>
    request<{
      ok: boolean
      client: { id: string; name: string; address: string; config: string }
    }>(`/api/wireguard/clients/${encodeURIComponent(id)}/config`),
  wireguardRemoveClient: (id: string) =>
    request<{ ok: boolean }>(`/api/wireguard/clients/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  wireguardEndpoint: (endpoint: string) =>
    request<{ ok: boolean }>('/api/wireguard/endpoint', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),
  wireguardUninstall: (opts: { removePackages?: boolean } = {}) =>
    request<{ ok: boolean }>('/api/wireguard/uninstall', {
      method: 'POST',
      body: JSON.stringify({ confirm: true, ...opts }),
    }),
  authStatus: () =>
    request<{
      passwordSet: boolean
      initialized: boolean
      canBootstrap: boolean
      jwtTtlSec: number
      lockout: { locked: boolean; retryAfter: number; failCount: number; threshold?: number; localSeatRecovery?: boolean }
      legal?: {
        version: string
        accepted: boolean
        acceptedVersion: string | null
        acceptedAt: number | null
      }
    }>('/api/auth/status'),
  legalStatus: () =>
    fetch('/api/legal')
      .then(async (res) => {
        const body = await res.json().catch(() => ({}))
        if (!res.ok) {
          const err = new Error(
            typeof body.detail === 'string' ? body.detail : 'Legal status failed',
          ) as Error & { status?: number }
          err.status = res.status
          throw err
        }
        return body as {
          version: string
          accepted: boolean
          acceptedVersion: string | null
          acceptedAt: number | null
        }
      }),
  acceptLegal: (version: string) =>
    fetch('/api/legal/accept', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    }).then(async (res) => {
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(
          typeof body.detail === 'string'
            ? body.detail
            : JSON.stringify(body.detail || body),
        ) as Error & { status?: number; detail?: unknown }
        err.status = res.status
        err.detail = body.detail || body
        throw err
      }
      return body as {
        version: string
        accepted: boolean
        acceptedVersion: string | null
        acceptedAt: number | null
      }
    }),
  login: async (password: string) => {
    const res = await fetch('/api/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(JSON.stringify(body.detail || body)) as Error & {
        status?: number
        detail?: unknown
      }
      err.status = res.status
      err.detail = body.detail || body
      throw err
    }
    return body as SessionResponse
  },
  /** First-time setup only (login page). Fails once initialized. */
  bootstrapPassword: async (password: string) => {
    const res = await fetch('/api/auth/bootstrap', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(
        typeof body.detail === 'string'
          ? body.detail
          : JSON.stringify(body.detail || body),
      ) as Error & { status?: number; detail?: unknown }
      err.status = res.status
      err.detail = body.detail || body
      throw err
    }
    return body as SessionResponse
  },
  /** Localhost Share tab — requires current password + session. */
  changePassword: (password: string, currentPassword: string) =>
    request<SessionResponse>('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ password, currentPassword }),
    }),
  authSession: () =>
    fetch('/api/auth/session', { credentials: 'include' }).then(async (res) => {
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        return { authenticated: false as const }
      }
      return body as {
        authenticated: boolean
        expiresAt?: number
        expiresIn?: number
        csrfToken?: string
        scope?: 'session'
      }
    }),
  logout: () =>
    request<{ ok: boolean }>('/api/logout', { method: 'POST' }),
  wsTicket: () =>
    request<{ ticket: string; expiresAt: number; expiresIn: number }>('/api/ws-ticket', {
      method: 'POST',
    }),
  shareRedeem: async (shareId: string) => {
    const res = await fetch('/api/share/redeem', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shareId }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const err = new Error(JSON.stringify(body.detail || body)) as Error & {
        status?: number
        detail?: unknown
      }
      err.status = res.status
      err.detail = body.detail || body
      throw err
    }
    return body as SessionResponse
  },
  shareStatus: () =>
    request<{
      active: boolean
      consumed: boolean
      expiresIn: number
      shareId: string | null
      hostname: string
    }>('/api/share/status'),
  shareReveal: (port: number, protocol: string) =>
    request<{
      shareId: string
      loginUrl: string
      expiresIn: number
      hostname: string
      port: number
    }>('/api/share/reveal', {
      method: 'POST',
      body: JSON.stringify({ port, protocol }),
    }),
  shareHide: () =>
    request<{ ok: boolean; active: boolean }>('/api/share/hide', { method: 'POST' }),
  projects: () =>
    request<{ projects: Project[] }>('/api/projects', { cache: 'no-store' }),
  presets: () =>
    request<{ presets: { id: string; name: string }[] }>('/api/presets'),
  hostStat: (path: string) =>
    request<{ path: string; exists: boolean; isDirectory?: boolean; error?: string }>(
      `/api/fs/host-stat?path=${encodeURIComponent(path)}`,
    ),
  folderBrowse: (path?: string) =>
    request<{
      roots: string[]
      path: string | null
      children: { name: string; path: string }[]
    }>(
      path
        ? `/api/fs/folder-browse?path=${encodeURIComponent(path)}`
        : '/api/fs/folder-browse',
    ),
  folderSearch: (query: string, opts?: { maxDepth?: number; limit?: number }) => {
    const params = new URLSearchParams({ q: query })
    if (opts?.maxDepth != null) params.set('maxDepth', String(opts.maxDepth))
    if (opts?.limit != null) params.set('limit', String(opts.limit))
    return request<{
      roots: string[]
      query: string
      results: { name: string; path: string }[]
    }>(`/api/fs/folder-search?${params.toString()}`)
  },
  linkProjectFolder: (body: {
    path: string
    name?: string
    id?: string
    preset?: string
  }) =>
    request<{ ok: boolean; project: Project }>('/api/projects/link', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  upsertProject: (body: {
    path: string
    preset?: string
    id?: string
    name?: string
    ports?: unknown[]
    actions?: unknown[]
  }) =>
    request<{ ok: boolean; project: Project }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createWorkspace: (body: {
    parentPath: string
    folderName: string
    displayName?: string
  }) =>
    request<{ ok: boolean; project: Project }>('/api/workspaces/create', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  githubStatus: () =>
    request<{
      ok: boolean
      data?: {
        loggedIn: boolean
        user: string | null
        host: string
        hint: string | null
        detail?: string
        useOperatorLoginEnv?: boolean
        seatUser?: string
        seatHome?: string
        gitPath?: string | null
        gitVersion?: string | null
        ghPath?: string | null
        ghVersion?: string | null
        wrappedForSeat?: boolean
        envHint?: string | null
      }
      error?: string
    }>('/api/github/status'),
  unityStatus: () =>
    request<{
      ok: boolean
      hub: {
        present: boolean
        path: string | null
        version: string | null
        headlessOk: boolean
        note: string | null
      }
      editors: {
        cliPresent: boolean
        cliVersion: string | null
        editors: {
          version: string
          path: string | null
          modules: { id: string; installed: boolean; onDisk?: boolean }[]
        }[]
        webglReady: boolean
      }
      license: {
        ok: boolean
        products: { product: string; type: string }[]
        entitlementPresent: boolean
        legacyUlfPresent: boolean
        note: string | null
      }
      bridge: {
        port: number
        reachable: boolean
        xvfbPresent: boolean
        statusFiles: number
        sampleProject: {
          path: string
          exists: boolean
          hasMcpPackage: boolean
        }
      }
      checks: {
        id: string
        ok: boolean
        label: string
        detail: string | null
      }[]
    }>('/api/unity/status'),
  gitGithubStatus: () =>
    request<{
      ok: boolean
      settings: { useOperatorLoginEnv: boolean; updatedAt?: number }
      env: {
        useOperatorLoginEnv: boolean
        seat: { name: string; uid: number; home: string; shell: string }
        service: { user: string | null; home: string | null; uid: number | null }
        env: {
          HOME: string | null
          PATH: string | null
          USER: string | null
          wrappedForSeat: boolean
        }
        git: { found: boolean; path: string | null; version: string | null }
        gh: { found: boolean; path: string | null; version: string | null }
        install: {
          id: string
          packages: string[]
          argv: string[]
          hint: string
        } | null
        hint: string | null
      }
      auth: {
        loggedIn: boolean
        user: string | null
        host: string
        hint: string | null
        detail?: string
      } | null
    }>('/api/git-github'),
  setGitGithubSettings: (body: { useOperatorLoginEnv: boolean }) =>
    request<{
      ok: boolean
      settings: { useOperatorLoginEnv: boolean }
    }>('/api/git-github/settings', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitGithubSetupGit: () =>
    request<{ ok: boolean; error?: string }>('/api/git-github/setup-git', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  gitGithubTest: (body: { projectId?: string } = {}) =>
    request<{
      ok: boolean
      gh: { ok: boolean; loggedIn: boolean; user: string | null; detail: string }
      lsRemote: {
        ok: boolean
        projectId: string | null
        origin: string | null
        detail: string
      }
      hint: string | null
    }>('/api/git-github/test', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitGithubSignIn: (body: { projectId?: string } = {}) =>
    request<{
      ok: boolean
      sessionId?: string
      projectId?: string
      hint?: string
      error?: string
    }>('/api/git-github/signin', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  gitGithubInstall: (body: { confirm: boolean; projectId?: string }) =>
    request<{
      ok: boolean
      sessionId?: string
      projectId?: string
      hint?: string
      error?: string
      install?: { hint: string; argv: string[]; packages: string[] }
    }>('/api/git-github/install', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  githubRepos: (opts: { search?: string; limit?: number } = {}) => {
    const q = new URLSearchParams()
    if (opts.search) q.set('search', opts.search)
    if (opts.limit != null) q.set('limit', String(opts.limit))
    const qs = q.toString()
    return request<{
      ok: boolean
      repos: {
        name: string
        nameWithOwner: string
        url: string
        isPrivate: boolean
        defaultBranch: string
        description: string
      }[]
      user?: string
      count?: number
    }>(`/api/github/repos${qs ? `?${qs}` : ''}`)
  },
  cloneGithubWorkspace: (body: {
    repo: string
    workspaceName?: string
    branch?: string
  }) =>
    request<{
      ok: boolean
      project: Project
      path?: string
      origin?: string | null
      branch?: string
      openGitPanel?: boolean
    }>('/api/workspaces/clone-github', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  githubConnect: (
    id: string,
    body: { repo: string; setUpstream?: boolean },
  ) =>
    request<{ ok: boolean; origin?: string | null; repo?: string }>(
      `/api/projects/${encodeURIComponent(id)}/github/connect`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  githubCreateRepo: (
    id: string,
    body: {
      name?: string
      visibility?: 'private' | 'public'
      confirm: boolean
    },
  ) =>
    request<{
      ok: boolean
      origin?: string | null
      name?: string
      visibility?: string
      pushed?: boolean
    }>(`/api/projects/${encodeURIComponent(id)}/github/create-repo`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteProject: (id: string) =>
    request<{
      ok: boolean
      id: string
      killedSessions?: string[]
      chatsDeleted?: number
      agentsUnmapped?: number
    }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  cursorCredentials: () =>
    request<{
      configured: boolean
      hint: string | null
      source?: string
      keyLoaded?: boolean
      envSet?: boolean
      diagnostics?: {
        keyLoaded: boolean
        source: string
        len: number
        prefix: string | null
        suffix: string | null
        looksLikeCursorKey: boolean | null
      }
    }>('/api/cursor/credentials'),
  setCursorCredentials: (apiKey: string) =>
    request<{
      configured: boolean
      hint: string | null
      source?: string
      keyLoaded?: boolean
    }>('/api/cursor/credentials', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    }),
  probeCursorCredentials: (apiKey?: string) =>
    request<{
      ok: boolean
      httpStatus: number
      message: string
      diagnostics: {
        keyLoaded: boolean
        len: number
        prefix: string | null
        suffix: string | null
        rawLen: number | null
        leadWs: number | null
        trailWs: number | null
        hadInvisible: boolean | null
        looksLikeCursorKey: boolean | null
      }
    }>('/api/cursor/credentials/probe', {
      method: 'POST',
      body: JSON.stringify(apiKey != null ? { apiKey } : {}),
    }),
  clearCursorCredentials: () =>
    request<{ configured: boolean; hint: string | null }>('/api/cursor/credentials', {
      method: 'DELETE',
    }),
  callbackAuth: () =>
    request<{ configured: boolean; hint: string | null; envSet: boolean }>('/api/callback-auth'),
  setCallbackAuth: (value: string) =>
    request<{ configured: boolean; hint: string | null; envSet: boolean }>('/api/callback-auth', {
      method: 'POST',
      body: JSON.stringify({ value }),
    }),
  clearCallbackAuth: () =>
    request<{ configured: boolean; hint: string | null; envSet: boolean }>('/api/callback-auth', {
      method: 'DELETE',
    }),
  usage: (opts?: { refresh?: boolean }) =>
    request<{
      generatedAt: number
      spending: {
        ok: boolean
        error: string | null
        email: string | null
        planName: string | null
        price: string | null
        cycleKind: 'weekly' | 'monthly' | 'unknown'
        cycleEndMs: number | null
        daysRemaining: number | null
        cursorModels: { label: string; percent: number | null; width: number; detail: string | null }
        otherModels: { label: string; percent: number | null; width: number; detail: string | null }
        grokBot: {
          includedLabel: string | null
          percent: number | null
          width: number
          resetMs: number | null
          daysRemaining: number | null
        } | null
        onDemandMode: 'disabled' | 'fixed' | 'unlimited' | null
        onDemandLimitDollars: number | null
        dashboardUrl: string
      }
      projects: number
      homebase: {
        chats: number
        projectsWithChats: number
        userMessages: number
        assistantMessages: number
        thinkingMessages: number
        thinkingMs: number
        toolCalls: number
        toolErrors: number
        fileEdits: number
        imagesAttached: number
        models: { id: string; chats: number }[]
        modes: { id: string; chats: number }[]
        byDay: {
          day: string
          userMessages: number
          assistantMessages: number
          thinkingMs: number
          toolCalls: number
          inputTokens: number
          outputTokens: number
        }[]
        tokens: {
          input: number
          output: number
          cacheRead: number
          cacheWrite: number
          total: number
          events: number
          ledgerOnly: boolean
        }
        oldestAt: number | null
        newestAt: number | null
      }
      cursor: {
        ok: boolean
        configured: boolean
        keyHint: string | null
        me: {
          apiKeyName?: string
          createdAt?: string
          userId?: number
          userEmail?: string
          userFirstName?: string
          userLastName?: string
        } | null
        meError?: string
        billing: {
          available: boolean
          error?: string
          spendCents?: number
          overallSpendCents?: number
          members?: Array<{
            email?: string
            name?: string
            spendCents?: number
            overallSpendCents?: number
          }>
          events?: {
            count: number
            chargedCents: number
            inputTokens: number
            outputTokens: number
            cacheReadTokens: number
            cacheWriteTokens: number
            byModel: { model: string; count: number; chargedCents: number }[]
            tokenBasedCount?: number
            requestBasedCount?: number
            byKind?: { kind: string; count: number }[]
          }
          range?: { startMs: number; endMs: number }
          subscriptionCycleStartMs?: number
          totalMembers?: number
        } | null
        dashboardUrl: string
        note: string
      }
      ai: {
        plan: {
          family: 'x_subscription' | 'legacy_cursor' | 'request_based' | 'unknown'
          familyLabel: string
          tier: string | null
          tierLabel: string | null
          source: 'auto' | 'manual'
          confidence: 'high' | 'medium' | 'low'
          billingModel: 'usage_based' | 'request_based' | 'mixed' | 'unknown'
          cycleKind: 'weekly' | 'monthly' | 'unknown'
          cycleStartMs?: number
          cycleEndMs?: number
          daysRemaining: number | null
          hoursRemaining: number | null
          renewalLabel: string
          dashboardUrl: string
          manageUrl: string
          note: string
          signals: string[]
        }
        pools: {
          cursorModels: Array<{
            id: string
            pool: string
            chats: number
            events: number
            chargedCents: number
          }>
          otherModels: Array<{
            id: string
            pool: string
            chats: number
            events: number
            chargedCents: number
          }>
          unknown: Array<{
            id: string
            pool: string
            chats: number
            events: number
            chargedCents: number
          }>
        }
        poolSummary: {
          cursorModels: {
            models: number
            chats: number
            events: number
            chargedCents: number
          }
          otherModels: {
            models: number
            chats: number
            events: number
            chargedCents: number
          }
          unknown: {
            models: number
            chats: number
            events: number
            chargedCents: number
          }
        }
        sources: {
          homebaseChat: { chats: number; models: number; tokensCaptured: number }
          mcp: {
            tokenCount: number
            tokens: Array<{ id: string; label: string; prefix: string; createdAt: number }>
            toolCalls7d: number
            actors7d: Array<{ label: string; calls: number }>
          }
        }
        availableTiers: Array<{ family: string; tier: string; label: string }>
      }
    }>(`/api/usage${opts?.refresh ? '?refresh=1' : ''}`),
  setUsageOnDemand: (body: {
    mode: 'disabled' | 'fixed' | 'unlimited'
    dollars?: number
  }) =>
    request<{ ok: boolean }>('/api/usage/on-demand', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  startUsagePlanCheckout: (tier: 'pro' | 'pro_plus' | 'ultra') =>
    request<{ ok: boolean; url: string }>('/api/usage/plan-checkout', {
      method: 'POST',
      body: JSON.stringify({ tier }),
    }),
  setUsagePlan: (body: { family: string; tier?: string | null }) =>
    request<Record<string, unknown>>('/api/usage/plan', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  onboarding: () =>
    request<{
      complete: boolean
      skippedRemote?: boolean
      remoteMode?: 'wireguard' | 'cloudflare' | null
    }>('/api/onboarding'),
  saveOnboarding: (body: {
    complete?: boolean
    skippedRemote?: boolean
    remoteMode?: 'wireguard' | 'cloudflare' | null
    replay?: boolean
  }) =>
    request<{
      complete: boolean
      skippedRemote?: boolean
      remoteMode?: 'wireguard' | 'cloudflare' | null
    }>('/api/onboarding', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  systemReset: (mode: 'soft' | 'hard', confirm?: string) =>
    request<{ ok: boolean; removed: number }>('/api/system/reset', {
      method: 'POST',
      body: JSON.stringify({ mode, confirm }),
    }),
  cloudflareStatus: () =>
    request<{
      installed: boolean
      binary: string | null
      loggedIn: boolean
      /** Client-safe first/last-4 placeholder; never the full token. */
      tokenHint: string | null
      tunnelName: string | null
      hostname: string | null
      running: boolean
      publicUrl: string | null
      mode: string | null
      linux: boolean
      localPort: number
      guidance: {
        installMac: string
        installLinux: string
        dashboard: string
        docs: string
      }
    }>('/api/cloudflare/status'),
  /** Optional server OpenAI transcription (HOMEBASE_TRANSCRIBE_API_KEY). */
  speechStatus: () =>
    request<{ configured: boolean; provider: string | null; model: string | null }>(
      '/api/speech/status',
    ),
  speechTranscribe: async (blob: Blob, filename?: string) => {
    const fd = new FormData()
    const name =
      filename ||
      (blob.type.includes('mp4') || blob.type.includes('aac')
        ? 'speech.m4a'
        : blob.type.includes('ogg')
          ? 'speech.ogg'
          : 'speech.webm')
    fd.append('file', blob, name)
    fd.append('language', 'en')
    const res = await fetch('/api/speech/transcribe', {
      method: 'POST',
      credentials: 'include',
      headers: {
        ...authHeaders('POST'),
      },
      body: fd,
    })
    if (!res.ok) {
      let detail: unknown = res.statusText
      try {
        detail = await res.json()
      } catch {
        /* ignore */
      }
      const payload =
        typeof detail === 'object' && detail && 'detail' in detail
          ? (detail as { detail: unknown }).detail
          : detail
      const message =
        typeof payload === 'string'
          ? payload
          : payload != null
            ? JSON.stringify(payload)
            : String(detail)
      throw new Error(message)
    }
    return (await res.json()) as { text: string; configured: true }
  },
  cloudflareInstall: () =>
    request<Record<string, unknown>>('/api/cloudflare/install', {
      method: 'POST',
      body: '{}',
    }),
  cloudflareConfigure: (body: {
    token: string
    hostname?: string
    tunnelName?: string
  }) =>
    request<Record<string, unknown>>('/api/cloudflare/configure', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  cloudflareHostname: (hostname: string) =>
    request<Record<string, unknown>>('/api/cloudflare/hostname', {
      method: 'POST',
      body: JSON.stringify({ hostname }),
    }),
  cloudflareStart: () =>
    request<Record<string, unknown>>('/api/cloudflare/start', {
      method: 'POST',
      body: '{}',
    }),
  cloudflareStop: () =>
    request<Record<string, unknown>>('/api/cloudflare/stop', {
      method: 'POST',
      body: '{}',
    }),
  cloudflareClear: () =>
    request<Record<string, unknown>>('/api/cloudflare/clear', {
      method: 'POST',
      body: '{}',
    }),
  action: (
    id: string,
    actionId: string,
    extraArgs: string[] = [],
    opts: {
      callbackUrl?: string
      callbackAuth?: string
      goal?: string
      cycles?: number
      maxMinutes?: number
      testers?: number
      dryRun?: boolean
    } = {},
  ) =>
    request<{ type?: string; session?: Session; sessions?: Session[]; selfqa?: unknown }>(
      `/api/projects/${id}/action`,
      {
        method: 'POST',
        body: JSON.stringify({ actionId, extraArgs, ...opts }),
      },
    ),
  selfqaStatus: (id: string) =>
    request<{
      supported: { ok: boolean; message?: string }
      active: Record<string, unknown> | null
      latest: Record<string, unknown> | null
      latestSummaryPath?: string
      latestSummaryTail?: string
      latestReportPath?: string
      sessionOutput?: string
    }>(`/api/projects/${id}/selfqa`),
  selfqaStart: (
    id: string,
    body: {
      goal?: string
      cycles?: number
      maxMinutes?: number
      testers?: number | 'any'
      dryRun?: boolean
    } = {},
  ) =>
    request<{ ok: boolean; selfqa?: Record<string, unknown>; status?: unknown; error?: string }>(
      `/api/projects/${id}/selfqa`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  selfqaStop: (id: string) =>
    request<{ ok: boolean; killed?: string[]; selfqa?: unknown; status?: unknown }>(
      `/api/projects/${id}/selfqa/stop`,
      { method: 'POST', body: '{}' },
    ),
  cursorJobs: (id: string) =>
    request<{ jobs: CursorJobRow[] }>(`/api/projects/${id}/cursor-jobs`),
  acceptCodeQuality: (id: string, jobId: string, ids: string[]) =>
    request<{ ok: boolean; job: CursorJobRow }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/code-quality/accept`,
      { method: 'POST', body: JSON.stringify({ ids }) },
    ),
  cursorJob: (id: string, jobId: string, detail = false) =>
    request<{ job: CursorJobRow }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}${detail ? '?detail=1' : ''}`,
    ),
  approveRecursiveChecklist: (
    id: string,
    jobId: string,
    edits?: { items: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>; allowedPaths?: string[] },
  ) =>
    request<{ ok: boolean }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/checklist/approve`,
      { method: 'POST', body: JSON.stringify(edits ?? {}) },
    ),
  recheckRecursive: (id: string, jobId: string) =>
    request<{ ok: boolean }>(`/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/recheck`, {
      method: 'POST',
      body: '{}',
    }),
  forceDoneRecursive: (id: string, jobId: string) =>
    request<{ ok: boolean }>(`/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/force-done`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    }),
  editRecursiveChecklist: (
    id: string,
    jobId: string,
    edits: { items: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>; allowedPaths?: string[] },
  ) =>
    request<{ ok: boolean }>(`/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/checklist/edit`, {
      method: 'POST',
      body: JSON.stringify(edits),
    }),
  acceptRecursiveOffer: (id: string, offerId: string, body: { target: 'profile' | 'checklist'; text?: string }) =>
    request<{ ok: boolean; savedTo?: string }>(`/api/projects/${id}/recursive-offers/${encodeURIComponent(offerId)}/accept`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  declineRecursiveOffer: (id: string, offerId: string) =>
    request<{ ok: boolean }>(`/api/projects/${id}/recursive-offers/${encodeURIComponent(offerId)}/decline`, {
      method: 'POST',
      body: '{}',
    }),
  recursiveSettings: () =>
    request<{ settings: RecursiveSettingsDto; defaults: RecursiveSettingsDto }>('/api/recursive/settings'),
  saveRecursiveSettings: (patch: Partial<RecursiveSettingsDto>) =>
    request<{ ok: boolean; settings: RecursiveSettingsDto }>('/api/recursive/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),
  cancelCursorJob: (id: string, jobId: string) =>
    request<{ ok: boolean; job?: Record<string, unknown>; error?: string }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST', body: '{}' },
    ),
  dismissCursorJob: (id: string, jobId: string) =>
    request<{ ok: boolean; job?: CursorJobRow; error?: string }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/dismiss`,
      { method: 'POST', body: '{}' },
    ),
  undismissCursorJob: (id: string, jobId: string) =>
    request<{ ok: boolean; job?: CursorJobRow; error?: string }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/undismiss`,
      { method: 'POST', body: '{}' },
    ),
  verifyChecklistItem: (
    id: string,
    jobId: string,
    body: { itemId: string; verdict: 'done' | 'n/a' | 'open'; evidence: string },
  ) =>
    request<{ ok: boolean; job?: CursorJobRow; error?: string }>(
      `/api/projects/${id}/cursor-jobs/${encodeURIComponent(jobId)}/checklist/verify`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  stop: (id: string) =>
    request<{ killedSessions: string[] }>(`/api/projects/${id}/stop`, { method: 'POST' }),
  fixOwnership: (id: string) =>
    request<{
      ok: boolean
      repair: { repaired: number; samples: string[]; skipped?: string }
      ownership: {
        ok: boolean
        foreignCount: number
        samples: string[]
        owner?: { uid: number; name: string }
      }
    }>(`/api/projects/${id}/fix-ownership`, { method: 'POST', body: '{}' }),
  sessions: (project?: string) =>
    request<{ sessions: Session[] }>(
      project ? `/api/sessions?project=${project}` : '/api/sessions',
    ),
  killSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${sessionId}`, { method: 'DELETE' }),
  /** Ctrl+C twice — interrupt foreground process; session stays alive. */
  interruptSession: (sessionId: string) =>
    request<{ ok: boolean }>(`/api/sessions/${sessionId}/interrupt`, { method: 'POST' }),
  cursorModels: () =>
    request<{
      configured: boolean
      default: string
      models: import('./types').CursorModel[]
      error?: string
    }>('/api/cursor/models'),
  cursorWorkspace: (projectId: string) =>
    request<{
      configured: boolean
      workspace: {
        tabs: {
          id: string
          title: string
          cwd: string
          messages: { role: string; at?: number }[]
          updatedAt?: number
          running?: boolean
        }[]
        activeId: string | null
      }
    }>(`/api/cursor/${encodeURIComponent(projectId)}`),
  /** Lean chat list — no full histories / images. */
  cursorChats: (projectId: string) =>
    request<{
      configured: boolean
      activeId: string | null
      chats: {
        id: string
        title: string
        cwd: string
        updatedAt: number
        running: boolean
        messageCount: number
        model?: string
        mode?: string
        recent: {
          role: string
          streaming?: boolean
          text?: string
          tool?: {
            name?: string
            status?: string
            detail?: string
            path?: string
            command?: string
          }
          file?: { path?: string; action?: string }
          task?: { status?: string; name?: string }
        }[]
      }[]
    }>(`/api/cursor/${encodeURIComponent(projectId)}/chats`),
  cursorCreateChat: (projectId: string, body: { title?: string; cwd?: string } = {}) =>
    request<{
      ok: boolean
      chat: { id: string; title: string; cwd: string }
    }>(`/api/cursor/${encodeURIComponent(projectId)}/chats`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  cursorDeleteChat: (projectId: string, chatId: string) =>
    request<{ ok: boolean; deleted: boolean; activeId: string | null }>(
      `/api/cursor/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}`,
      { method: 'DELETE' },
    ),
  /** Full on-disk message (bypasses wire …[truncated] slim) for Copy. */
  cursorMessageFull: (projectId: string, chatId: string, messageId: string) =>
    request<{
      id: string
      role: string
      text: string
      tool?: {
        name?: string
        status?: string
        detail?: string
        output?: string
        path?: string
        command?: string
        before?: string
        after?: string
      }
      file?: { path?: string; action?: string; before?: string; after?: string }
      todos?: Array<{ id?: string; content: string; status: string }>
    }>(
      `/api/cursor/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
    ),
  fsList: (id: string, path = '', opts: { all?: boolean } = {}) => {
    const q = new URLSearchParams()
    // Allow "" (project-relative) and "/" (Linux root)
    if (path !== '') q.set('path', path)
    if (opts.all) q.set('all', '1')
    const qs = q.toString()
    return request<{ path: string; entries: FsEntry[]; includeIgnored?: boolean }>(
      `/api/projects/${id}/fs${qs ? `?${qs}` : ''}`,
    )
  },
  fsRead: (id: string, path: string) =>
    request<{ path: string; content: string; language: string; size: number }>(
      `/api/projects/${id}/fs/read?path=${encodeURIComponent(path)}`,
    ),
  fsWrite: (id: string, path: string, content: string) =>
    request<{ ok: boolean }>(`/api/projects/${id}/fs/write`, {
      method: 'PUT',
      body: JSON.stringify({ path, content }),
    }),
  fsCreate: (id: string, path: string, type: 'file' | 'dir') =>
    request<{ ok: boolean; path: string; type: 'file' | 'dir' }>(`/api/projects/${id}/fs/create`, {
      method: 'POST',
      body: JSON.stringify({ path, type }),
    }),
  fsRename: (id: string, from: string, to: string) =>
    request<{ ok: boolean; from: string; path: string }>(`/api/projects/${id}/fs/rename`, {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    }),
  fsDelete: (id: string, path: string, opts: { recursive?: boolean } = {}) =>
    request<{ ok: boolean; path: string; type: 'file' | 'dir' }>(`/api/projects/${id}/fs/delete`, {
      method: 'POST',
      body: JSON.stringify({ path, recursive: opts.recursive === true }),
    }),
  fsUpload: (id: string, dir: string, file: File, opts: { overwrite?: boolean } = {}) => {
    const q = new URLSearchParams({ dir, name: file.name })
    if (opts.overwrite) q.set('overwrite', '1')
    return request<{ ok: boolean; path: string; size: number; replaced: boolean }>(
      `/api/projects/${id}/fs/upload?${q.toString()}`,
      {
        method: 'PUT',
        body: file,
        headers: { 'Content-Type': 'application/octet-stream' },
      },
    )
  },
  /** Same-origin cookie auth — use as an `<a download>` href. Folders arrive as .tar.gz. */
  fsDownloadUrl: (id: string, path: string, opts: { all?: boolean } = {}) => {
    const q = new URLSearchParams({ path })
    if (opts.all) q.set('all', '1')
    return `/api/projects/${encodeURIComponent(id)}/fs/download?${q.toString()}`
  },
  gitStatus: (id: string) =>
    request<{
      ok: boolean
      branch: string
      ahead: number
      behind: number
      dirty: boolean
      files: { path: string; index: string; worktree: string; status: string }[]
      commits: {
        hash: string
        short: string
        subject: string
        author: string
        date: string
      }[]
      remotes: string[]
      originUrl: string | null
    }>(`/api/projects/${encodeURIComponent(id)}/git`),
  gitBranches: (id: string) =>
    request<{
      ok: boolean
      local: string[]
      remote: string[]
      current: string
    }>(`/api/projects/${encodeURIComponent(id)}/git/branches`),
  gitAction: (
    id: string,
    body: {
      action: string
      branch?: string
      name?: string
      base?: string
      checkout?: boolean
      noFf?: boolean
      abortOnConflict?: boolean
      message?: string
      stageAll?: boolean
      paths?: string[]
      mode?: 'push' | 'list' | 'pop'
      limit?: number
      staged?: boolean
      path?: string
      /** GUI human confirmed protected-branch push warning. */
      confirmProtected?: boolean
    },
  ) =>
    request<Record<string, unknown>>(
      `/api/projects/${encodeURIComponent(id)}/git`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  appPinStatus: () =>
    request<{
      enabled: boolean
      locked: boolean
      idleMs: number
      awayGraceMs?: number
      lockout?: { locked: boolean; retryAfter: number; failCount: number; threshold?: number }
    }>('/api/app-pin/status'),
  // keepalive: these fire from visibilitychange / pagehide / freeze, where a
  // plain fetch can be cancelled. Unlike sendBeacon it still carries CSRF.
  appPinLock: () =>
    request<{ ok: boolean; locked: boolean }>('/api/app-pin/lock', { method: 'POST', keepalive: true }),
  appPinAway: () =>
    request<{ ok: boolean; locked: boolean }>('/api/app-pin/away', { method: 'POST', keepalive: true }),
  appPinPresent: () =>
    request<{ ok: boolean; locked: boolean }>('/api/app-pin/present', { method: 'POST' }),
  appPinAwayGrace: (awayGraceMs: number) =>
    request<{ ok: boolean; awayGraceMs: number }>('/api/app-pin/away-grace', {
      method: 'POST',
      body: JSON.stringify({ awayGraceMs }),
    }),
  appPinUnlock: (pin: string) =>
    request<{ ok: boolean; locked: boolean }>('/api/app-pin/unlock', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    }),
  appPinSet: (pin: string, currentPin?: string) =>
    request<{ ok: boolean; enabled: boolean }>('/api/app-pin/set', {
      method: 'POST',
      body: JSON.stringify({ pin, currentPin }),
    }),
  appPinClear: (currentPin: string) =>
    request<{ ok: boolean; enabled: boolean }>('/api/app-pin/clear', {
      method: 'POST',
      body: JSON.stringify({ currentPin }),
    }),
  appPinIdle: (idleMs: number) =>
    request<{ ok: boolean; idleMs: number }>('/api/app-pin/idle', {
      method: 'POST',
      body: JSON.stringify({ idleMs }),
    }),
  appPinImport: (salt: string, hash: string, idleMs?: number) =>
    request<{ ok: boolean; enabled: boolean; imported: boolean }>('/api/app-pin/import', {
      method: 'POST',
      body: JSON.stringify({ salt, hash, idleMs }),
    }),
  notifications: (opts: {
    offset?: number
    limit?: number
    unreadOnly?: boolean
    history?: boolean
  } = {}) => {
    const q = new URLSearchParams()
    if (opts.offset != null) q.set('offset', String(opts.offset))
    if (opts.limit != null) q.set('limit', String(opts.limit))
    if (opts.unreadOnly) q.set('unreadOnly', 'true')
    if (opts.history) q.set('history', 'true')
    return request<{
      total: number
      unread: number
      offset: number
      limit: number
      items: NotificationItem[]
    }>(`/api/notifications?${q}`)
  },
  markRead: (ids: string[] = [], all = false) =>
    request<{ marked: number }>('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify({ ids, all }),
    }),
  clearRead: () => request<{ removed: number }>('/api/notifications/read', { method: 'DELETE' }),
  trace: (limit = 300, afterId = 0) =>
    request<{ items: TraceLine[]; lastId: number; max: number }>(
      `/api/trace?limit=${limit}&afterId=${afterId}`,
    ),
  traceJournal: (limit = 200, unit = 'homebased') =>
    request<{
      items: TraceLine[]
      lastId: number
      max: number
      unit: string
      error?: string | null
    }>(`/api/trace/journal?limit=${limit}&unit=${encodeURIComponent(unit)}`),
  sudoStatus: () =>
    request<{
      cached: boolean
      sessionCached?: boolean
      persistent?: boolean
      expiresAt: number | null
      ttlSec: number
      askpassWaiting: boolean
      pending?: {
        id: string
        command?: string
        prompt?: string
        needsAllow?: boolean
      } | null
    }>('/api/sudo/status'),
  setSudo: (password: string, opts?: { ttlSec?: number; persistent?: boolean }) =>
    request<{
      cached: boolean
      sessionCached?: boolean
      persistent?: boolean
      ttlSec: number
      askpassWaiting: boolean
    }>('/api/sudo', {
      method: 'POST',
      body: JSON.stringify({
        password,
        ttlSec: opts?.ttlSec,
        persistent: opts?.persistent,
      }),
    }),
  allowSudo: (id?: string) =>
    request<{ ok: boolean; error?: string; ttlSec?: number; cached?: boolean }>(
      '/api/sudo/allow',
      { method: 'POST', body: JSON.stringify({ id }) },
    ),
  denySudo: (id?: string) =>
    request<{ ok: boolean }>('/api/sudo/deny', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  clearSudo: () => request<{ ok: boolean }>('/api/sudo', { method: 'DELETE' }),
  clearPersistentSudo: () =>
    request<{ ok: boolean }>('/api/sudo/persistent', { method: 'DELETE' }),
  selfDeployStatus: () =>
    request<{
      enabled: boolean
      privilegeInstalled: boolean
      attempts: {
        at: number
        who: string
        source: string
        result: string
        reason: string
      }[]
    }>('/api/self-deploy'),
  setSelfDeploy: (body: {
    enabled?: boolean
    ownerPassword?: string
  }) =>
    request<{
      enabled: boolean
      privilegeInstalled: boolean
      attempts: {
        at: number
        who: string
        source: string
        result: string
        reason: string
      }[]
    }>('/api/self-deploy', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  mcpDebugAccess: (withAudit = false) =>
    request<McpDebugAccessStatus>(`/api/settings/mcp-debug-access${withAudit ? '?audit=1' : ''}`),
  setMcpDebugAccess: (body: { enabled: boolean; ownerPassword?: string; ownerPin?: string }) =>
    request<McpDebugAccessStatus>('/api/settings/mcp-debug-access', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  desktopNotifications: () =>
    request<{ enabled: boolean; changedAt: number | null; changedBy: string | null }>(
      '/api/settings/desktop-notifications',
    ),
  setDesktopNotifications: (body: { enabled: boolean }) =>
    request<{ enabled: boolean; changedAt: number | null; changedBy: string | null }>(
      '/api/settings/desktop-notifications',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  removeSelfDeployPrivilege: () =>
    request<{
      enabled: boolean
      privilegeInstalled: boolean
      attempts: {
        at: number
        who: string
        source: string
        result: string
        reason: string
      }[]
    }>('/api/self-deploy/privilege', { method: 'DELETE' }),
  expoCredentialStatus: () =>
    request<{
      authMode: 'token' | 'password'
      projectAuth: Record<string, 'token' | 'password'>
      submitAllow: Record<string, boolean>
      buildAllow: Record<string, boolean>
      slots: Record<
        string,
        { saved: boolean; type: string; updatedAt: number | null; lastUsedAt: number | null }
      >
    }>('/api/expo/credentials'),
  saveExpoCredentials: (body: Record<string, unknown>) =>
    request<unknown>('/api/expo/credentials', { method: 'POST', body: JSON.stringify(body) }),
  deleteExpoCredentials: (body: { ownerPassword: string; which: string; confirm: true }) =>
    request<unknown>('/api/expo/credentials', { method: 'DELETE', body: JSON.stringify(body) }),
  setExpoAuthMode: (body: {
    ownerPassword: string
    mode: 'token' | 'password' | 'default'
    projectId?: string
  }) => request<unknown>('/api/expo/auth-mode', { method: 'POST', body: JSON.stringify(body) }),
  setExpoSubmitAllow: (body: { ownerPassword: string; projectId: string; allowed: boolean }) =>
    request<unknown>('/api/expo/submit-allow', { method: 'POST', body: JSON.stringify(body) }),
  setExpoBuildAllow: (body: { ownerPassword: string; projectId: string; allowed: boolean }) =>
    request<unknown>('/api/expo/build-allow', { method: 'POST', body: JSON.stringify(body) }),
  expoProjectStatus: (projectId: string) =>
    request<{
      expo: boolean
      credentials: { expoSaved: boolean; appleSaved: boolean }
      authMode: 'token' | 'password'
      buildAllowed: boolean
      submitAllowed: boolean
      job: { state?: string } | null
      lines: string[]
    }>(`/api/projects/${encodeURIComponent(projectId)}/expo/status`),
  expoBuild: (projectId: string, body: { profile: string; platform: string }) =>
    request<unknown>(`/api/projects/${encodeURIComponent(projectId)}/expo/build`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  expoSubmit: (projectId: string, body: { buildId: string; confirm: true }) =>
    request<unknown>(`/api/projects/${encodeURIComponent(projectId)}/expo/submit`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  browserStatus: () =>
    request<{
      ok: boolean
      running: boolean
      url?: string | null
      controller?: 'agent' | 'human' | null
      displayMode?: 'xvfb' | 'headless' | 'seat' | null
      display?: string | null
      askPending?: { id: string; prompt: string; createdAt: number } | null
      viewport?: { width: number; height: number } | null
      viewers?: number
      guidance?: string
    }>('/api/browser/status'),
  /** Start the shared virtual browser (Bots → Browser). Never the operator's own browser. */
  browserOpen: (url?: string) =>
    request<BotBrowserStatus>('/api/browser/open', {
      method: 'POST',
      body: JSON.stringify(url ? { url } : {}),
    }),
  browserClose: () =>
    request<BotBrowserStatus>('/api/browser/close', { method: 'POST', body: '{}' }),
  browserTakeControl: () =>
    request<{
      ok: boolean
      running: boolean
      controller?: 'agent' | 'human' | null
      url?: string | null
      displayMode?: 'xvfb' | 'headless' | 'seat' | null
      display?: string | null
      askPending?: { id: string; prompt: string; createdAt: number } | null
      viewport?: { width: number; height: number } | null
    }>('/api/browser/take-control', { method: 'POST', body: '{}' }),
  browserReleaseControl: () =>
    request<{
      ok: boolean
      running: boolean
      controller?: 'agent' | 'human' | null
      url?: string | null
      displayMode?: 'xvfb' | 'headless' | 'seat' | null
      display?: string | null
      askPending?: { id: string; prompt: string; createdAt: number } | null
      viewport?: { width: number; height: number } | null
    }>('/api/browser/release-control', { method: 'POST', body: '{}' }),
  browserInput: (body: {
    action: string
    x?: number
    y?: number
    px?: number
    py?: number
    text?: string
    pressEnter?: boolean
    key?: string
    keyAction?: string
    keys?: string[]
    button?: string | number
    clickCount?: number
    deltaX?: number
    deltaY?: number
  }) =>
    request<Record<string, unknown>>('/api/browser/input', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  visionStatus: () =>
    request<{
      ok: boolean
      armed: boolean
      remainingSec: number
      until: number | null
      linux: boolean
      platform: string
      display?: string
      screenW?: number
      screenH?: number
      error?: string | null
      guidance?: string
      /** Seat-user ~/.homebase — default Vision chat cwd */
      workspace?: string
    }>('/api/vision/status'),
  visionArmStatus: () =>
    request<{
      armed: boolean
      remainingSec: number
      until: number | null
      linux: boolean
      platform: string
    }>('/api/vision/arm'),
  visionArm: (ttlSec?: number) =>
    request<{
      ok: boolean
      armed: boolean
      remainingSec: number
      until: number | null
      error?: string
    }>('/api/vision/arm', {
      method: 'POST',
      body: JSON.stringify(ttlSec != null ? { ttlSec } : {}),
    }),
  visionDisarm: () =>
    request<{ ok: boolean; armed: boolean }>('/api/vision/disarm', {
      method: 'POST',
      body: '{}',
    }),
  homeAccess: () => request<{ widgets: AccessWidget[] }>('/api/home-access'),
  homeAccessUpsert: (widget: Partial<AccessWidget> & { kind: string; label: string }) =>
    request<{ widget: AccessWidget }>('/api/home-access/widgets', {
      method: 'POST',
      body: JSON.stringify(widget),
    }),
  homeAccessUpdate: (id: string, widget: Partial<AccessWidget>) =>
    request<{ widget: AccessWidget }>(`/api/home-access/widgets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(widget),
    }),
  homeAccessDelete: (id: string) =>
    request<{ ok: boolean }>(`/api/home-access/widgets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  homeAccessInvoke: (id: string, value?: unknown) =>
    request<{ widget: AccessWidget }>(
      `/api/home-access/widgets/${encodeURIComponent(id)}/invoke`,
      {
        method: 'POST',
        body: JSON.stringify(value === undefined ? {} : { value }),
      },
    ),
  botsRoster: (includeHidden = false) =>
    request<{
      sections: BotSection[]
      bots: BotProfile[]
      groups: BotGroup[]
      root: string
      defaultModel: string
      primaryBotId?: string | null
      collabLevel?: number
      reasoningDepth?: number
      hiddenCount?: number
    }>(`/api/bots${includeHidden ? '?includeHidden=1' : ''}`),
  botsSettings: () => request<BotsSettings>('/api/bots/settings'),
  botsSettingsPatch: (
    body: Partial<{ defaultModel: string; collabLevel: number; reasoningDepth: number; verifyFromDepth3: boolean }>,
  ) =>
    request<BotsSettings>('/api/bots/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  /** Who is working right now + last-message previews (roster status). */
  botsActivity: () => request<BotsActivity>('/api/bots/activity'),
  /** Choose (or clear with null) the operator's primary bot. */
  botSetPrimary: (botId: string | null) =>
    request<{ primaryBotId: string | null }>('/api/bots/primary', {
      method: 'PUT',
      body: JSON.stringify({ botId }),
    }),
  botFollowUps: (botId?: string) =>
    request<{
      followUps: Array<{
        id: string
        botId: string
        groupId?: string
        note: string
        dueAt: number
        createdAt: number
      }>
    }>(`/api/bots/followups${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`),
  botFollowUpCancel: (id: string) =>
    request<{ ok: boolean; removed: boolean }>(
      `/api/bots/followups/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  botGet: (botId: string) =>
    request<{ bot: BotProfile; memory: { bot: BotMemoryItem[]; shared: BotMemoryItem[] } }>(
      `/api/bots/${encodeURIComponent(botId)}`,
    ),
  botCreate: (body: {
    name: string
    slug?: string
    label?: string
    color?: string
    avatar?: string
    instructions?: string
    sectionId?: string
    model?: string
    chatMode?: BotChatMode
    form?: BotPresenceForm
  }) =>
    request<{ bot: BotProfile }>('/api/bots', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  botUpdate: (
    botId: string,
    body: Partial<{
      name: string
      label: string | null
      color: string
      avatar: string
      instructions: string
      sectionId: string | null
      pinned: boolean
      hidden: boolean
      model: string | null
      chatMode: BotChatMode | null
      form: BotPresenceForm | null
      skills: BotSkills
      browserProfile: 'side' | 'own' | null
      side: 'devcon1' | 'personal' | 'unassigned'
    }>,
  ) =>
    request<{ bot: BotProfile }>(`/api/bots/${encodeURIComponent(botId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  botDelete: (botId: string) =>
    request<{ ok: boolean; projectId: string }>(`/api/bots/${encodeURIComponent(botId)}`, {
      method: 'DELETE',
    }),
  botDuplicate: (botId: string, body: { name?: string } = {}) =>
    request<{ bot: BotProfile; connectorsCopied: number; secretsToSet: string[] }>(
      `/api/bots/${encodeURIComponent(botId)}/duplicate`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  botRename: (botId: string, slug: string) =>
    request<{ bot: BotProfile; oldPath: string; newPath: string }>(`/api/bots/${encodeURIComponent(botId)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ slug }),
    }),
  botSectionUpsert: (body: { id?: string; name: string; order?: number }) =>
    request<{ section: BotSection }>('/api/bots/sections', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  botSectionDelete: (sectionId: string) =>
    request<{ ok: boolean }>(`/api/bots/sections/${encodeURIComponent(sectionId)}`, {
      method: 'DELETE',
    }),
  botMemoryList: (botId: string) =>
    request<{ bot: BotMemoryItem[]; shared: BotMemoryItem[] }>(
      `/api/bots/${encodeURIComponent(botId)}/memory`,
    ),
  botMemoryAdd: (
    botId: string,
    body: { text: string; kind?: string; shared?: boolean },
  ) =>
    request<{ item: BotMemoryItem }>(`/api/bots/${encodeURIComponent(botId)}/memory`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  botMemoryForget: (memoryId: string, botId?: string) =>
    request<{ ok: boolean; removed: boolean }>(
      `/api/bots/memory/${encodeURIComponent(memoryId)}${
        botId ? `?botId=${encodeURIComponent(botId)}` : ''
      }`,
      { method: 'DELETE' },
    ),
  botGroupCreate: (body: { name?: string; botIds: string[]; sectionId?: string }) =>
    request<{ group: BotGroup }>('/api/bots/groups', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  botGroupUpdate: (
    groupId: string,
    body: Partial<{
      name: string
      botIds: string[]
      sectionId: string | null
      leadBotId: string | null
    }>,
  ) =>
    request<{ group: BotGroup }>(`/api/bots/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  botGroupDelete: (groupId: string) =>
    request<{ ok: boolean }>(`/api/bots/groups/${encodeURIComponent(groupId)}`, {
      method: 'DELETE',
    }),
  botRoutines: (botId?: string) =>
    request<{ routines: BotRoutine[] }>(
      `/api/bots/routines${botId ? `?botId=${encodeURIComponent(botId)}` : ''}`,
    ),
  botRoutineCreate: (body: {
    botId: string
    name: string
    enabled?: boolean
    schedule: Record<string, unknown>
    preflight?: Record<string, unknown>
    wakeWhen?: Record<string, unknown>
    wakePrompt: string
  }) =>
    request<{ routine: BotRoutine }>('/api/bots/routines', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  botRoutineUpdate: (routineId: string, body: Record<string, unknown>) =>
    request<{ routine: BotRoutine }>(
      `/api/bots/routines/${encodeURIComponent(routineId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),
  botRoutineDelete: (routineId: string) =>
    request<{ ok: boolean }>(`/api/bots/routines/${encodeURIComponent(routineId)}`, {
      method: 'DELETE',
    }),
  // 1.26 — per-bot connectors + secret names (values are write-only).
  botConnectors: (botId: string) =>
    request<{ connectors: BotConnectorRow[]; secrets: BotSecretMeta[] }>(
      `/api/bots/${encodeURIComponent(botId)}/connectors`,
    ),
  botConnectorCreate: (botId: string, body: Record<string, unknown>) =>
    request<{ connector: BotConnectorRow }>(`/api/bots/${encodeURIComponent(botId)}/connectors`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  botConnectorUpdate: (botId: string, connectorId: string, body: Record<string, unknown>) =>
    request<{ connector: BotConnectorRow }>(
      `/api/bots/${encodeURIComponent(botId)}/connectors/${encodeURIComponent(connectorId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),
  botConnectorDelete: (botId: string, connectorId: string) =>
    request<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/connectors/${encodeURIComponent(connectorId)}`,
      { method: 'DELETE' },
    ),
  botSecretSet: (botId: string, name: string, value: string) =>
    request<{ secret: BotSecretMeta }>(
      `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
      { method: 'PUT', body: JSON.stringify({ value }) },
    ),
  botTriggers: (botId: string) =>
    request<{ triggers: BotTriggerRow[] }>(`/api/bots/${encodeURIComponent(botId)}/triggers`),
  botTriggerCreate: (botId: string, body: Record<string, unknown>) =>
    request<{ trigger: BotTriggerRow; signingSecret?: string }>(
      `/api/bots/${encodeURIComponent(botId)}/triggers`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  botTriggerUpdate: (botId: string, triggerId: string, body: Record<string, unknown>) =>
    request<{ trigger: BotTriggerRow }>(
      `/api/bots/${encodeURIComponent(botId)}/triggers/${encodeURIComponent(triggerId)}`,
      { method: 'PATCH', body: JSON.stringify(body) },
    ),
  botTriggerRotate: (botId: string, triggerId: string) =>
    request<{ signingSecret: string }>(
      `/api/bots/${encodeURIComponent(botId)}/triggers/${encodeURIComponent(triggerId)}/rotate`,
      { method: 'POST' },
    ),
  botTriggerDelete: (botId: string, triggerId: string) =>
    request<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/triggers/${encodeURIComponent(triggerId)}`,
      { method: 'DELETE' },
    ),
  botWorkersAll: () =>
    request<{ workers: import('./botWorkersView').WorkerRow[]; caps: { perBot: number; total: number } }>(
      '/api/bot-workers',
    ),
  botWorkerCancel: (workerId: string) =>
    request<{ worker: import('./botWorkersView').WorkerRow }>(
      `/api/bot-workers/${encodeURIComponent(workerId)}/cancel`,
      { method: 'POST' },
    ),
  botTranscriptGrants: (botId: string) =>
    request<{ grants: Array<{ readerBotId: string; targetBotId: string; createdAt: number }> }>(
      `/api/bots/${encodeURIComponent(botId)}/transcript-grants`,
    ),
  botTranscriptGrant: (botId: string, targetId: string, confirmCrossSide = false) =>
    request<{ grant: unknown }>(
      `/api/bots/${encodeURIComponent(botId)}/transcript-grants/${encodeURIComponent(targetId)}`,
      { method: 'PUT', body: JSON.stringify({ confirmCrossSide }) },
    ),
  botTranscriptRevoke: (botId: string, targetId: string) =>
    request<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/transcript-grants/${encodeURIComponent(targetId)}`,
      { method: 'DELETE' },
    ),
  botSpendGet: (botId: string) =>
    request<import('./botSpendForm').BotSpendState>(`/api/bots/${encodeURIComponent(botId)}/spend`),
  botSpendSet: (botId: string, body: { period: string; maxTokens: number | null; maxTurns: number | null }) =>
    request<import('./botSpendForm').BotSpendState>(`/api/bots/${encodeURIComponent(botId)}/spend`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  botSpendResume: (botId: string) =>
    request<import('./botSpendForm').BotSpendState>(`/api/bots/${encodeURIComponent(botId)}/spend/resume`, {
      method: 'POST',
    }),
  botSecretSetInject: (botId: string, name: string, inject: boolean) =>
    request<{ secret: BotSecretMeta }>(
      `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
      { method: 'PATCH', body: JSON.stringify({ inject }) },
    ),
  botSecretDelete: (botId: string, name: string) =>
    request<{ ok: boolean }>(
      `/api/bots/${encodeURIComponent(botId)}/secrets/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),
  botRoutineRun: (routineId: string, forceWake?: boolean) =>
    request<{ ok: boolean; woke: boolean; reason: string }>(
      `/api/bots/routines/${encodeURIComponent(routineId)}/run`,
      {
        method: 'POST',
        body: JSON.stringify({ forceWake: Boolean(forceWake) }),
      },
    ),
  contingency: () =>
    request<{
      script: string
      defaultScript: string
      isDefault: boolean
      updatedAt: number
      pinRequired: boolean
      encryptedAtRest: boolean
      ticketActive: boolean
      ticketExpiresAt: number | null
    }>('/api/contingency'),
  contingencyUnlockScript: (password: string, pin?: string) =>
    request<{ ok: boolean; pinRequired: boolean }>('/api/contingency/script/unlock', {
      method: 'POST',
      body: JSON.stringify({
        password,
        ...(pin != null && pin !== '' ? { pin } : {}),
      }),
    }),
  contingencySetScript: (script: string, password: string, pin?: string) =>
    request<{
      ok: boolean
      script: string
      defaultScript: string
      isDefault: boolean
      updatedAt: number
      pinRequired: boolean
      encryptedAtRest: boolean
    }>('/api/contingency/script', {
      method: 'PUT',
      body: JSON.stringify({
        script,
        password,
        ...(pin != null && pin !== '' ? { pin } : {}),
      }),
    }),
  contingencyAuthorize: (pin?: string) =>
    request<{ ok: boolean; ticket: string; expiresAt: number; pinRequired: boolean }>(
      '/api/contingency/authorize',
      {
        method: 'POST',
        body: JSON.stringify(pin != null ? { pin } : {}),
      },
    ),
  contingencyRevoke: () =>
    request<{ ok: boolean }>('/api/contingency/revoke', {
      method: 'POST',
      body: '{}',
    }),
  contingencyExecute: (ticket: string) =>
    request<{ ok: boolean; started: boolean; message: string }>('/api/contingency/execute', {
      method: 'POST',
      body: JSON.stringify({ ticket }),
    }),
}

/** 1.26 — bot event trigger (webhook signing secret is never part of this row). */
export type BotTriggerRow = {
  id: string
  botId: string
  name: string
  kind: 'webhook' | 'git' | 'email'
  enabled: boolean
  wakePrompt: string
  cooldownMs: number
  events?: string[]
  branches?: string[]
  remote?: string
  ref?: string
  imapHost?: string
  imapPort?: number
  imapUser?: string
  imapPasswordSecret?: string
  mailbox?: string
  pollMs?: number
  lastFiredAt?: number
  lastResult?: { at: number; woke: boolean; reason: string }
  hookPath?: string
  createdAt: number
  updatedAt: number
}

/** 1.26 — per-bot MCP connector (never holds secret values). */
export type BotConnectorRow = {
  id: string
  botId: string
  name: string
  transport: 'stdio' | 'http'
  enabled: boolean
  command?: string
  args?: string[]
  envSecrets?: string[]
  url?: string
  headers?: Record<string, string>
  oauthClientId?: string
  oauthScopes?: string[]
  allowOauthWrites?: boolean
  authApprovedAt?: number
  authPending?: boolean
  createdAt: number
  updatedAt: number
}

export type BotSecretMeta = { name: string; updatedAt: number; inject?: boolean }

