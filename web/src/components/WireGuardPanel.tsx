import QRCode from 'qrcode'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'
import { HoldButton } from './HoldButton'

type WgStatus = Awaited<ReturnType<typeof api.wireguardStatus>>

const PORT_PRESETS = [51821, 51820] as const

function hostOnly(endpoint: string): string {
  const ep = endpoint.trim()
  if (!ep) return ''
  if (ep.startsWith('[')) {
    const end = ep.indexOf(']')
    return end > 0 ? ep.slice(1, end) : ep
  }
  const colon = ep.lastIndexOf(':')
  if (colon > 0 && /^\d{1,5}$/.test(ep.slice(colon + 1))) return ep.slice(0, colon)
  return ep
}

function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const status = (err as Error & { status?: number }).status
  if (status != null) return false
  return /failed to fetch|networkerror|load failed|network/i.test(err.message)
}

async function toQr(text: string, size = 220): Promise<string> {
  return QRCode.toDataURL(text, {
    width: size,
    margin: 2,
    color: { dark: '#041018', light: '#f4f8ff' },
    errorCorrectionLevel: 'M',
  })
}

function StatusPill({ active, label }: { active: boolean; label: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
        active
          ? 'bg-ok/15 text-ok border border-ok/30'
          : 'bg-line/40 text-mute border border-line'
      }`}
    >
      <span
        className={`w-1.5 h-1.5 rounded-full ${active ? 'bg-ok' : 'bg-mute'}`}
        aria-hidden
      />
      {label}
    </span>
  )
}

export function WireGuardPanel() {
  const [status, setStatus] = useState<WgStatus | null>(null)
  const [error, setError] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState('')
  const [step, setStep] = useState(0)
  const [endpoint, setEndpoint] = useState('')
  const [listenPort, setListenPort] = useState(51821)
  const [customPort, setCustomPort] = useState('')
  const [clientName, setClientName] = useState('phone')
  const [iosQr, setIosQr] = useState('')
  const [androidQr, setAndroidQr] = useState('')
  const [configQr, setConfigQr] = useState('')
  const [configText, setConfigText] = useState('')
  const [configLabel, setConfigLabel] = useState('')
  const [newClientName, setNewClientName] = useState('')
  const [showUninstall, setShowUninstall] = useState(false)
  const [removePkgs, setRemovePkgs] = useState(false)

  const load = useCallback(async (opts?: { soft?: boolean }) => {
    try {
      const s = await api.wireguardStatus()
      setStatus(s)
      setError('')
      const serverEp = s.state?.endpoint || s.access.suggestedEndpoint || ''
      setEndpoint(serverEp ? hostOnly(serverEp) : '')
      const port =
        s.state?.listenPort ||
        s.diagnostics?.listenPort ||
        s.defaults.listenPort ||
        51821
      setListenPort(port)
      if (!(PORT_PRESETS as readonly number[]).includes(port)) {
        setCustomPort(String(port))
      }
      void toQr(s.appStore.ios, 160).then(setIosQr)
      void toQr(s.appStore.android, 160).then(setAndroidQr)
      return s
    } catch (e) {
      if (!opts?.soft) setError(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [])

  useSceneRefresh(() => {
    void load({ soft: true })
  })

  useEffect(() => {
    void load()
  }, [load])

  async function showConfig(config: string, label: string) {
    setConfigText(config)
    setConfigLabel(label)
    setConfigQr(await toQr(config, 240))
  }

  async function recoverAfterDrop(): Promise<WgStatus | null> {
    // Restarting wg drops an in-flight VPN browser session → Failed to fetch.
    setMsg('VPN service updated — reconnecting…')
    for (const wait of [600, 1200, 2000, 3000]) {
      await new Promise((r) => setTimeout(r, wait))
      const s = await load({ soft: true })
      if (s) {
        setError('')
        return s
      }
    }
    return null
  }

  async function run(action: string, fn: () => Promise<unknown>) {
    setBusy(action)
    setMsg('')
    setError('')
    try {
      await fn()
      await load()
    } catch (e) {
      if (isNetworkFailure(e)) {
        const s = await recoverAfterDrop()
        if (s) {
          setMsg(
            s.configured
              ? 'VPN updated. If this page looked stuck, the tunnel restarted under you — you’re back.'
              : 'Reconnected after a dropped request.',
          )
          return
        }
      }
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  function PortPicker({
    disabled,
    onPick,
  }: {
    disabled?: boolean
    onPick?: (port: number) => void
  }) {
    const apply = (port: number) => {
      setListenPort(port)
      onPick?.(port)
    }
    return (
      <div className="space-y-1.5">
        <span className="text-[11px] text-mute">UDP listen / WAN forward port</span>
        <div className="flex flex-wrap gap-1.5">
          {PORT_PRESETS.map((p) => (
            <button
              key={p}
              type="button"
              disabled={disabled}
              className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold border font-mono transition-colors ${
                listenPort === p
                  ? 'border-accent bg-accent/15 text-text'
                  : 'border-line bg-panel-2/40 text-mute'
              }`}
              onClick={() => {
                setCustomPort('')
                apply(p)
              }}
            >
              {p}
              {p === 51821 ? ' · recommended' : ''}
            </button>
          ))}
          <label className="inline-flex items-center gap-1 rounded-lg border border-line bg-panel-2/40 px-2 py-1">
            <span className="text-[10px] text-mute">Custom</span>
            <input
              className="w-16 bg-transparent text-[11px] font-mono outline-none"
              inputMode="numeric"
              placeholder="port"
              disabled={disabled}
              value={
                customPort ||
                (!(PORT_PRESETS as readonly number[]).includes(listenPort)
                  ? String(listenPort)
                  : '')
              }
              onChange={(e) => {
                const raw = e.target.value.replace(/\D/g, '').slice(0, 5)
                setCustomPort(raw)
                const n = Number(raw)
                if (n >= 1024 && n <= 65535) apply(n)
              }}
            />
          </label>
        </div>
        <p className="text-[10px] text-mute leading-snug">
          Phone endpoint and the WireGuard service always use this same port. Prefer{' '}
          <span className="font-mono">51821</span> on Comcast —{' '}
          <span className="font-mono">51820</span> is often filtered.
        </p>
      </div>
    )
  }

  const configured = Boolean(status?.configured)
  const active = Boolean(status?.active)
  const installed = Boolean(status?.installed)
  const managed = Boolean(status?.managedByHomebase)
  const onboarding = !configured

  // Guided onboarding steps when not configured
  const onboardingSteps = [
    { title: 'Install', blurb: 'Add WireGuard tools on this laptop.' },
    { title: 'Create tunnel', blurb: 'Generate keys and start the VPN service.' },
    { title: 'Router', blurb: 'Forward one UDP port from the internet to this laptop.' },
    { title: 'Phone app', blurb: 'Install WireGuard, then scan your tunnel QR.' },
  ]

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="hb-label">VPN · WireGuard</h2>
          <p className="text-xs text-mute mt-1 leading-relaxed">
            Phone → laptop tunnel for Home Base. Setup once on the laptop, then connect from
            cellular.
          </p>
        </div>
        {status && (
          <StatusPill
            active={active}
            label={active ? 'Up' : configured ? 'Down' : installed ? 'Ready' : 'Not installed'}
          />
        )}
      </div>

      {error && (
        <p className="text-xs text-danger whitespace-pre-wrap break-words">{error}</p>
      )}
      {msg && <p className="text-xs text-sky whitespace-pre-wrap break-words">{msg}</p>}

      {!status && !error && (
        <p className="text-xs text-mute">Loading VPN status…</p>
      )}

      {status && !status.root && (
        <p className="text-[11px] text-warn leading-relaxed rounded-xl border border-warn/30 bg-warn/10 px-3 py-2">
          Setup/start/stop need root. Production homebased runs as root; this process does not.
        </p>
      )}

      {/* ——— Onboarding ——— */}
      {status && onboarding && (
        <div className="space-y-3">
          <div className="flex gap-1">
            {onboardingSteps.map((s, i) => (
              <button
                key={s.title}
                type="button"
                className={`flex-1 rounded-lg px-1.5 py-1.5 text-[10px] font-semibold border transition-colors ${
                  step === i
                    ? 'border-accent bg-accent/15 text-text'
                    : i < step
                      ? 'border-ok/40 bg-ok/10 text-ok'
                      : 'border-line bg-panel-2/40 text-mute'
                }`}
                onClick={() => setStep(i)}
              >
                {i + 1}. {s.title}
              </button>
            ))}
          </div>
          <p className="text-xs text-mute">{onboardingSteps[step]?.blurb}</p>

          {step === 0 && (
            <div className="space-y-2">
              <p className="text-[11px] text-mute font-mono">
                wg {status.tools.wg ? '✓' : '✗'} · wg-quick {status.tools.wgQuick ? '✓' : '✗'} ·
                iptables {status.tools.iptables ? '✓' : '✗'}
              </p>
              {installed ? (
                <button
                  type="button"
                  className="hb-btn hb-btn-primary text-sm !min-h-10 w-full"
                  onClick={() => setStep(1)}
                >
                  Continue
                </button>
              ) : (
                <button
                  type="button"
                  className="hb-btn hb-btn-primary text-sm !min-h-10 w-full"
                  disabled={!!busy || !status.root}
                  onClick={() =>
                    void run('install', async () => {
                      await api.wireguardInstall()
                      setMsg('WireGuard packages installed')
                      setStep(1)
                    })
                  }
                >
                  {busy === 'install' ? 'Installing…' : 'Install WireGuard'}
                </button>
              )}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-2">
              <label className="block space-y-1">
                <span className="text-[11px] text-mute">Public host (IP or hostname)</span>
                <input
                  className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono"
                  value={endpoint}
                  onChange={(e) => setEndpoint(hostOnly(e.target.value))}
                  placeholder={
                    hostOnly(status.access.suggestedEndpoint || '') ||
                    status.access.publicIp ||
                    'x.x.x.x'
                  }
                />
              </label>
              <PortPicker disabled={!!busy} />
              <label className="block space-y-1">
                <span className="text-[11px] text-mute">First phone name</span>
                <input
                  className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm"
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  placeholder="phone"
                />
              </label>
              <p className="text-[11px] text-mute leading-relaxed">
                LAN {status.access.lanHost || '—'} · via{' '}
                {status.access.outboundIface || '—'} · VPN {status.defaults.serverAddress}
                {' · '}
                endpoint{' '}
                <span className="font-mono">
                  {endpoint || status.access.publicIp || 'host'}:{listenPort}
                </span>
              </p>
              <button
                type="button"
                className="hb-btn hb-btn-primary text-sm !min-h-10 w-full"
                disabled={!!busy || !status.root || !installed}
                onClick={() =>
                  void run('setup', async () => {
                    const r = await api.wireguardSetup({
                      endpoint: endpoint || undefined,
                      listenPort,
                      clientName: clientName || 'phone',
                    })
                    setMsg(r.message || 'Tunnel created')
                    if (r.client?.config) {
                      await showConfig(r.client.config, r.client.name)
                    }
                    setStep(2)
                  })
                }
              >
                {busy === 'setup' ? 'Creating…' : 'Create & start VPN'}
              </button>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-2">
              <div className="rounded-xl border border-line bg-panel-2/50 px-3 py-2.5 text-xs space-y-1.5">
                <p className="font-semibold text-sm">Router port forward</p>
                <p className="text-mute leading-relaxed">
                  On your home router, forward WAN → this laptop:
                </p>
                <p className="font-mono text-[12px]">
                  {status.portForward.proto} {status.portForward.wanPort} →{' '}
                  {status.portForward.lanIp || 'LAN-IP'}:{status.portForward.lanPort}
                </p>
                <p className="text-mute leading-relaxed">
                  Without this, the phone can only connect on the same Wi‑Fi (or not at all from
                  cellular). Test on <strong className="text-text font-semibold">cellular</strong>{' '}
                  — home Wi‑Fi often cannot hairpin back to your public IP.
                </p>
              </div>
              <button
                type="button"
                className="hb-btn hb-btn-primary text-sm !min-h-10 w-full"
                onClick={() => setStep(3)}
              >
                I forwarded the port
              </button>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl border border-line bg-panel-2/40 p-2 text-center space-y-1.5">
                  <p className="text-[11px] font-semibold">iPhone / iPad</p>
                  {iosQr ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={iosQr} alt="App Store WireGuard QR" className="mx-auto w-full max-w-[140px] rounded-lg" />
                  ) : (
                    <p className="text-[10px] text-mute py-8">…</p>
                  )}
                  <a
                    href={status.appStore.ios}
                    className="text-[10px] text-sky underline-offset-2 hover:underline break-all"
                    target="_blank"
                    rel="noreferrer"
                  >
                    App Store
                  </a>
                </div>
                <div className="rounded-xl border border-line bg-panel-2/40 p-2 text-center space-y-1.5">
                  <p className="text-[11px] font-semibold">Android</p>
                  {androidQr ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={androidQr} alt="Play Store WireGuard QR" className="mx-auto w-full max-w-[140px] rounded-lg" />
                  ) : (
                    <p className="text-[10px] text-mute py-8">…</p>
                  )}
                  <a
                    href={status.appStore.android}
                    className="text-[10px] text-sky underline-offset-2 hover:underline break-all"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Play Store
                  </a>
                </div>
              </div>
              <p className="text-[11px] text-mute leading-relaxed">
                Open WireGuard → Create from QR code, then scan the tunnel config below. Test on{' '}
                <strong className="text-text font-semibold">cellular</strong>, not home Wi‑Fi.
              </p>
              {configQr ? (
                <div className="rounded-xl border border-accent/30 bg-accent/5 p-3 text-center space-y-2">
                  <p className="text-xs font-semibold">Tunnel · {configLabel}</p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={configQr}
                    alt="WireGuard config QR"
                    className="mx-auto w-full max-w-[220px] rounded-lg"
                  />
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost text-xs !min-h-9 w-full"
                    onClick={() => {
                      void navigator.clipboard?.writeText(configText)
                      setMsg('Config copied')
                    }}
                  >
                    Copy config text
                  </button>
                </div>
              ) : (
                <p className="text-[11px] text-mute">
                  Finish step 2 to generate a phone config, or add a client after setup.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {/* ——— Manage existing ——— */}
      {status && configured && (
        <div className="space-y-3">
          <div className="rounded-xl border border-line bg-panel-2/50 px-3 py-2.5 text-xs space-y-1.5">
            <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
              <span>
                <span className="text-mute">iface </span>
                {status.iface}
              </span>
              {status.access.vpnHost && (
                <span>
                  <span className="text-mute">vpn </span>
                  {status.access.vpnHost}
                </span>
              )}
              {status.access.lanHost && (
                <span>
                  <span className="text-mute">lan </span>
                  {status.access.lanHost}
                </span>
              )}
            </div>
            <p className="text-[11px] text-mute leading-relaxed">
              iPhone Talk needs HTTPS on this VPN (default{' '}
              <span className="font-mono">:8443</span>). Trust the local CA once — see Voice check /
              docs/VOICE-IOS.md. HTTP stays available for MCP.
            </p>
            {status.state?.endpoint && (
              <p className="font-mono text-[11px] break-all">
                <span className="text-mute">endpoint </span>
                {status.state.endpoint}
              </p>
            )}
            {(status.access.lastSeenPublicIp || status.access.publicIp) && (
              <p className="font-mono text-[11px] break-all">
                <span className="text-mute">wan ip </span>
                {status.access.publicIp || status.access.lastSeenPublicIp}
                {status.access.lastSeenPublicIp &&
                status.access.publicIp &&
                status.access.lastSeenPublicIp !== status.access.publicIp
                  ? ` (tracked ${status.access.lastSeenPublicIp})`
                  : ''}
              </p>
            )}
            <p className="text-mute leading-relaxed">
              Router: {status.portForward.proto} {status.portForward.wanPort} →{' '}
              {status.portForward.lanIp || 'LAN'}:{status.portForward.lanPort}
            </p>

            <div className="space-y-2 pt-1 border-t border-line/60">
              <PortPicker disabled={!!busy || !status.root} />
              <div className="flex flex-col gap-1.5 sm:flex-row">
                <button
                  type="button"
                  className="hb-btn hb-btn-primary text-sm !min-h-10 flex-1"
                  disabled={
                    !!busy ||
                    !status.root ||
                    listenPort === (status.state?.listenPort || status.portForward.wanPort)
                  }
                  onClick={() =>
                    void run('listen-port', async () => {
                      const r = await api.wireguardListenPort(listenPort)
                      setMsg(
                        r.message ||
                          `Moved VPN to UDP ${listenPort}. Update the router forward, then tap QR on each phone.`,
                      )
                      setConfigQr('')
                      setConfigText('')
                    })
                  }
                >
                  {busy === 'listen-port'
                    ? 'Applying port…'
                    : `Apply UDP ${listenPort}`}
                </button>
                {status.diagnostics?.ispRiskyPort && (
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost text-sm !min-h-10 flex-1"
                    disabled={!!busy || !status.root}
                    onClick={() => {
                      const port =
                        status.diagnostics?.recommendedListenPort ||
                        status.defaults.listenPort
                      setListenPort(port)
                      setCustomPort('')
                      void run('listen-port-safe', async () => {
                        const r = await api.wireguardListenPort(port)
                        setMsg(
                          r.message ||
                            `Moved VPN to UDP ${port}. Update the router forward, then tap QR on each phone.`,
                        )
                        setConfigQr('')
                        setConfigText('')
                      })
                    }}
                  >
                    Use recommended {status.diagnostics.recommendedListenPort}
                  </button>
                )}
              </div>
              <label className="block space-y-1">
                <span className="text-[11px] text-mute">
                  Public host (optional pin — port always follows listen above)
                </span>
                <div className="flex gap-2">
                  <input
                    className="flex-1 rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono"
                    value={endpoint}
                    onChange={(e) => setEndpoint(hostOnly(e.target.value))}
                    placeholder={status.access.publicIp || 'x.x.x.x'}
                    disabled={!!busy}
                  />
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost text-sm !min-h-10 shrink-0"
                    disabled={!!busy || !status.root || !endpoint.trim()}
                    onClick={() =>
                      void run('endpoint', async () => {
                        const r = await api.wireguardEndpoint(
                          `${hostOnly(endpoint)}:${listenPort}`,
                        )
                        setMsg(
                          r.message ||
                            `Endpoint set to ${hostOnly(endpoint)}:${listenPort}`,
                        )
                        setConfigQr('')
                        setConfigText('')
                      })
                    }
                  >
                    {busy === 'endpoint' ? '…' : 'Pin host'}
                  </button>
                </div>
              </label>
            </div>

            {(status.diagnostics?.warnings?.length || 0) > 0 && (
              <div className="space-y-1.5 rounded-lg border border-warn/30 bg-warn/10 px-2.5 py-2">
                {status.diagnostics!.warnings.map((w) => (
                  <p key={w} className="text-[11px] text-warn leading-relaxed">
                    {w}
                  </p>
                ))}
              </div>
            )}
            {(status.interfaces[0]?.peersLive?.length || 0) > 0 && (
              <div className="pt-1 space-y-1">
                {status.interfaces[0]!.peersLive.map((p) => (
                  <p key={p.publicKey} className="text-[10px] text-mute font-mono truncate">
                    peer {p.publicKey.slice(0, 8)}…
                    {p.latestHandshake ? ` · handshake ${p.latestHandshake}` : ' · no handshake'}
                    {p.transfer ? ` · ${p.transfer}` : ''}
                  </p>
                ))}
              </div>
            )}
            <p className="text-[11px] text-mute leading-relaxed">
              Always download the phone tunnel from Home Base (QR). Old{' '}
              <span className="font-mono">wireguard-home</span> configs use different keys and will
              never handshake with this laptop.
            </p>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <button
              type="button"
              className="hb-btn hb-btn-ghost text-sm !min-h-10"
              disabled={!!busy || active || !status.root}
              onClick={() =>
                void run('start', async () => {
                  await api.wireguardStart(status.iface)
                  setMsg('VPN started')
                })
              }
            >
              {busy === 'start' ? '…' : 'Start'}
            </button>
            <HoldButton
              label={busy === 'stop' ? '…' : 'Stop'}
              holdLabel="Hold…"
              holdMs={1600}
              tone="danger"
              disabled={!!busy || !active || !status.root}
              className="text-sm !min-h-10"
              title="Hold to stop VPN — drops phone tunnels"
              onConfirm={() =>
                void run('stop', async () => {
                  await api.wireguardStop(status.iface)
                  setMsg('VPN stopped')
                })
              }
            />
            <HoldButton
              label={busy === 'restart' ? '…' : 'Restart'}
              holdLabel="Hold…"
              holdMs={1400}
              tone="warn"
              disabled={!!busy || !status.root}
              className="text-sm !min-h-10"
              title="Hold to restart VPN — brief disconnect"
              onConfirm={() =>
                void run('restart', async () => {
                  await api.wireguardRestartIface(status.iface)
                  setMsg('VPN restarted')
                })
              }
            />
          </div>
          <p className="text-[10px] text-mute leading-snug">
            Hold Stop / Restart — a tap alone won’t drop your tunnel.
          </p>

          {!managed && (
            <button
              type="button"
              className="hb-btn hb-btn-ghost text-sm !min-h-10 w-full"
              disabled={!!busy || !status.root}
              onClick={() =>
                void run('adopt', async () => {
                  await api.wireguardAdopt({
                    iface: status.iface,
                    endpoint: endpoint || undefined,
                  })
                  setMsg('Existing WireGuard adopted into Home Base')
                })
              }
            >
              {busy === 'adopt' ? '…' : 'Manage with Home Base'}
            </button>
          )}

          {managed && (
            <div className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-mute">
                Phones
              </h3>
              {status.clients.length === 0 && (
                <p className="text-[11px] text-mute">No clients yet.</p>
              )}
              {status.clients.map((c) => (
                <div
                  key={c.id}
                  className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 ${
                    c.needsReconfigure
                      ? 'border-warn/40 bg-warn/10'
                      : 'border-line bg-panel-2/40'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold truncate">{c.name}</p>
                      {c.needsReconfigure ? (
                        <span className="rounded-full border border-warn/40 bg-warn/15 px-2 py-0.5 text-[10px] font-semibold text-warn">
                          Reconfigure
                        </span>
                      ) : (
                        <span className="rounded-full border border-ok/30 bg-ok/10 px-2 py-0.5 text-[10px] font-semibold text-ok">
                          Current
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] text-mute font-mono">{c.address}</p>
                    {c.issuedEndpoint && (
                      <p className="text-[10px] text-mute font-mono truncate">
                        issued {c.issuedEndpoint}
                        {c.currentEndpoint && c.currentEndpoint !== c.issuedEndpoint
                          ? ` → now ${c.currentEndpoint}`
                          : ''}
                      </p>
                    )}
                    {c.needsReconfigure &&
                      (c.reconfigureReasons || []).slice(0, 2).map((reason) => (
                        <p key={reason} className="text-[10px] text-warn leading-snug">
                          {reason}
                        </p>
                      ))}
                  </div>
                  {c.hasConfig ? (
                    <button
                      type="button"
                      className={`hb-btn text-xs !min-h-9 ${
                        c.needsReconfigure ? 'hb-btn-primary' : 'hb-btn-ghost'
                      }`}
                      disabled={!!busy}
                      onClick={() =>
                        void run(`cfg-${c.id}`, async () => {
                          const r = await api.wireguardClientConfig(c.id)
                          await showConfig(r.client.config, r.client.name)
                          setMsg(
                            c.needsReconfigure
                              ? `Updated QR for ${r.client.name} — re-import on the device`
                              : `Showing QR for ${r.client.name}`,
                          )
                        })
                      }
                    >
                      {c.needsReconfigure ? 'Update QR' : 'QR'}
                    </button>
                  ) : (
                    <HoldButton
                      label="Rotate"
                      holdLabel="Hold…"
                      holdMs={1200}
                      tone="warn"
                      disabled={!!busy || !status.root}
                      className="text-xs !min-h-9"
                      title={`Hold to rotate keys for ${c.name}`}
                      onConfirm={() =>
                        void run(`rot-${c.id}`, async () => {
                          const r = await api.wireguardAddClient({
                            rotateId: c.id,
                            name: c.name,
                          })
                          await showConfig(r.client.config, r.client.name)
                          setMsg(`Rotated keys for ${r.client.name}`)
                        })
                      }
                    />
                  )}
                  <HoldButton
                    label="Remove"
                    holdLabel="Hold…"
                    holdMs={1600}
                    tone="danger"
                    disabled={!!busy || !status.root}
                    className="text-xs !min-h-9"
                    title={`Hold to remove ${c.name} from VPN`}
                    onConfirm={() =>
                      void run(`rm-${c.id}`, async () => {
                        await api.wireguardRemoveClient(c.id)
                        if (configLabel === c.name) {
                          setConfigQr('')
                          setConfigText('')
                        }
                        setMsg(`Removed ${c.name}`)
                      })
                    }
                  />
                </div>
              ))}

              <div className="flex gap-2">
                <input
                  className="flex-1 rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm"
                  placeholder="New phone name"
                  value={newClientName}
                  onChange={(e) => setNewClientName(e.target.value)}
                />
                <button
                  type="button"
                  className="hb-btn hb-btn-primary text-sm !min-h-10 shrink-0"
                  disabled={!!busy || !status.root}
                  onClick={() =>
                    void run('add', async () => {
                      const r = await api.wireguardAddClient({
                        name: newClientName || undefined,
                      })
                      setNewClientName('')
                      await showConfig(r.client.config, r.client.name)
                      setMsg(`Added ${r.client.name}`)
                    })
                  }
                >
                  {busy === 'add' ? '…' : 'Add'}
                </button>
              </div>
            </div>
          )}

          {/* App download QRs (always handy) */}
          <details className="rounded-xl border border-line bg-panel-2/30 px-3 py-2">
            <summary className="text-xs font-semibold cursor-pointer select-none">
              Download WireGuard app
            </summary>
            <div className="grid grid-cols-2 gap-2 mt-2">
              <div className="text-center space-y-1">
                <p className="text-[10px] text-mute">iOS</p>
                {iosQr && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={iosQr} alt="iOS app QR" className="mx-auto w-[120px] rounded-lg" />
                )}
              </div>
              <div className="text-center space-y-1">
                <p className="text-[10px] text-mute">Android</p>
                {androidQr && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={androidQr}
                    alt="Android app QR"
                    className="mx-auto w-[120px] rounded-lg"
                  />
                )}
              </div>
            </div>
          </details>

          {configQr && (
            <div className="rounded-xl border border-accent/30 bg-accent/5 p-3 text-center space-y-2">
              <p className="text-xs font-semibold">Tunnel QR · {configLabel}</p>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={configQr}
                alt="WireGuard config QR"
                className="mx-auto w-full max-w-[220px] rounded-lg"
              />
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-xs !min-h-9 w-full"
                onClick={() => {
                  void navigator.clipboard?.writeText(configText)
                  setMsg('Config copied')
                }}
              >
                Copy config text
              </button>
            </div>
          )}

          <div className="pt-1 border-t border-line space-y-2">
            {!showUninstall ? (
              <button
                type="button"
                className="text-[11px] text-mute underline-offset-2 hover:underline"
                onClick={() => setShowUninstall(true)}
              >
                Remove WireGuard…
              </button>
            ) : (
              <div className="space-y-2 rounded-xl border border-danger/30 bg-danger/5 px-3 py-2.5">
                <p className="text-xs text-mute leading-relaxed">
                  Stops the tunnel, deletes the config, and clears Home Base VPN state.
                </p>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={removePkgs}
                    onChange={(e) => setRemovePkgs(e.target.checked)}
                  />
                  Also uninstall wireguard packages
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost text-sm !min-h-10 flex-1"
                    onClick={() => setShowUninstall(false)}
                  >
                    Cancel
                  </button>
                  <HoldButton
                    label={busy === 'uninstall' ? '…' : 'Uninstall'}
                    holdLabel="Hold…"
                    holdMs={2000}
                    tone="danger"
                    disabled={!!busy || !status.root}
                    className="text-sm !min-h-10 flex-1"
                    title="Hold to remove WireGuard entirely"
                    onConfirm={() =>
                      void run('uninstall', async () => {
                        await api.wireguardUninstall({ removePackages: removePkgs })
                        setConfigQr('')
                        setConfigText('')
                        setShowUninstall(false)
                        setStep(0)
                        setMsg('WireGuard removed')
                      })
                    }
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
