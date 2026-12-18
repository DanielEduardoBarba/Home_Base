import QRCode from 'qrcode'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { writeClipboard } from '../lib/termClipboard'
import { useSceneRefresh } from '../lib/sceneRefresh'
import { HoldButton } from './HoldButton'

const PUBLIC_ENDPOINT_PROMPT = 'Set your public endpoint (hostname or address) first'

type WgStatus = Awaited<ReturnType<typeof api.wireguardStatus>>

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
  const [clientName, setClientName] = useState('phone')
  const [iosQr, setIosQr] = useState('')
  const [androidQr, setAndroidQr] = useState('')
  const [configQr, setConfigQr] = useState('')
  const [configText, setConfigText] = useState('')
  const [configLabel, setConfigLabel] = useState('')
  const [newClientName, setNewClientName] = useState('')
  const [showUninstall, setShowUninstall] = useState(false)
  const [removePkgs, setRemovePkgs] = useState(false)

  const load = useCallback(async () => {
    try {
      const s = await api.wireguardStatus()
      setStatus(s)
      setError('')
      setEndpoint((prev) => {
        if (prev) return prev
        return s.access.publicEndpoint || ''
      })
      if (!s.access.publicEndpoint) {
        setConfigQr('')
        setConfigText('')
      }
      void toQr(s.appStore.ios, 160).then(setIosQr)
      void toQr(s.appStore.android, 160).then(setAndroidQr)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useSceneRefresh(load)

  useEffect(() => {
    void load()
  }, [load])

  async function showConfig(config: string, label: string) {
    setConfigText(config)
    setConfigLabel(label)
    setConfigQr(await toQr(config, 240))
  }

  async function run(action: string, fn: () => Promise<unknown>) {
    setBusy(action)
    setMsg('')
    setError('')
    try {
      await fn()
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  const configured = Boolean(status?.configured)
  const active = Boolean(status?.active)
  const installed = Boolean(status?.installed)
  const managed = Boolean(status?.managedByHomebase)
  const onboarding = !configured
  const publicReady = Boolean(status?.access.publicEndpoint)
  const endpointPrompt = status?.access.publicEndpointError || PUBLIC_ENDPOINT_PROMPT

  // Guided onboarding steps when not configured
  const onboardingSteps = [
    { title: 'Install', blurb: 'Add WireGuard tools on this laptop.' },
    { title: 'Create tunnel', blurb: 'Generate keys and start the VPN service.' },
    { title: 'Phone', blurb: 'Use Tailscale from outside the house. WireGuard stays on the home network.' },
  ]

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="hb-label">VPN · WireGuard</h2>
          <p className="text-xs text-mute mt-1 leading-relaxed">
            Home-network tunnel. From outside the house, Tailscale is the VPN. It does not need any change on the router.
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
          <div className="hb-seg w-full" role="group" aria-label="WireGuard setup">
            {onboardingSteps.map((s, i) => (
              <button
                key={s.title}
                type="button"
                className="hb-seg-btn min-w-0 flex-1"
                data-active={step === i}
                aria-current={step === i ? 'step' : undefined}
                onClick={() => setStep(i)}
              >
                <span className={i < step ? 'text-ok' : undefined}>{i + 1}.</span> {s.title}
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
                  disabled={!!busy}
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
                <span className="text-[11px] text-mute">Public endpoint (hostname or address)</span>
                <input
                  className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="hostname or public address"
                />
              </label>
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
                LAN IP {status.access.lanHost || '—'} · Public endpoint{' '}
                {status.access.publicEndpoint || 'not set'} · Source{' '}
                {status.access.publicEndpointSource === 'configured' ? 'configured' : 'not set'}
              </p>
              {!endpoint.trim() && (
                <p className="text-[11px] text-warn leading-relaxed">{PUBLIC_ENDPOINT_PROMPT}</p>
              )}
              <button
                type="button"
                className="hb-btn hb-btn-primary text-sm !min-h-10 w-full"
                disabled={!!busy || !status.root || !installed}
                onClick={() =>
                  void run('setup', async () => {
                    const r = await api.wireguardSetup({
                      endpoint: endpoint || undefined,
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
                Open WireGuard → Create from QR code, then scan the tunnel config below. The QR
                stays off until a public endpoint is saved. UDP 51820 has to be reachable from the
                internet, or use Tailscale.
              </p>
              {publicReady && configQr ? (
                <div className="rounded-xl border border-accent/30 bg-accent/5 p-3 text-center space-y-2">
                  <p className="text-xs font-semibold">Tunnel · {configLabel}</p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={configQr}
                    alt="WireGuard config QR"
                    className="mx-auto w-full max-w-[220px] rounded-lg"
                  />
                  <textarea
                    readOnly
                    value={configText}
                    rows={6}
                    className="w-full rounded-lg border border-line bg-panel-2 px-2.5 py-2 text-left font-mono text-[10px] leading-snug text-mute resize-y"
                    aria-label="WireGuard config text"
                    onFocus={(e) => e.currentTarget.select()}
                  />
                  <button
                    type="button"
                    className="hb-btn hb-btn-ghost text-xs !min-h-9 w-full"
                    onClick={() => {
                      void writeClipboard(configText).then((ok) => {
                        if (ok) {
                          setError('')
                          setMsg('Config copied')
                        } else {
                          setMsg('')
                          setError('Could not copy — select the config text above')
                        }
                      })
                    }}
                  >
                    Copy config text
                  </button>
                </div>
              ) : (
                <p className="text-[11px] text-mute">
                  {publicReady
                    ? 'Finish step 2 to generate a phone config, or add a client after setup.'
                    : PUBLIC_ENDPOINT_PROMPT}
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
              <span>
                <span className="text-mute">LAN IP </span>
                {status.access.lanHost || '—'}
              </span>
              <span>
                <span className="text-mute">Public endpoint </span>
                {status.access.publicEndpoint || 'not set'}
              </span>
              <span>
                <span className="text-mute">Source </span>
                {status.access.publicEndpointSource === 'configured' ? 'configured' : 'not set'}
              </span>
            </div>
            <p className="text-[11px] text-mute leading-relaxed">
              iPhone Talk needs HTTPS on this VPN (default{' '}
              <span className="font-mono">:8443</span>). Trust the local CA once — see Voice check /
              docs/VOICE-IOS.md. HTTP stays available for MCP.
            </p>
            {!publicReady && (
              <p className="text-[11px] text-warn leading-relaxed">{endpointPrompt}</p>
            )}
            {status.access.reachabilityHint && (
              <p className="text-[11px] leading-relaxed">
                <span className="text-mute">Reachable from outside? </span>
                {status.access.reachabilityHint}
              </p>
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
              <label className="block space-y-1">
                <span className="text-[11px] text-mute">Public endpoint (hostname or address)</span>
                <input
                  className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm font-mono"
                  value={endpoint}
                  onChange={(e) => setEndpoint(e.target.value)}
                  placeholder="hostname or public address"
                />
              </label>
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-10 w-full"
                disabled={!!busy || !status.root}
                onClick={() =>
                  void run('endpoint', async () => {
                    await api.wireguardEndpoint(endpoint.trim())
                    setMsg(endpoint.trim() ? 'Public endpoint saved' : PUBLIC_ENDPOINT_PROMPT)
                  })
                }
              >
                {busy === 'endpoint' ? 'Saving…' : 'Save public endpoint'}
              </button>
              <h3 className="text-[11px] font-semibold uppercase tracking-wide text-mute">
                Phones
              </h3>
              {status.clients.length === 0 && (
                <p className="text-[11px] text-mute">No clients yet.</p>
              )}
              {status.clients.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-panel-2/40 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold truncate">{c.name}</p>
                    <p className="text-[10px] text-mute font-mono">{c.address}</p>
                  </div>
                  {c.hasConfig ? (
                    <button
                      type="button"
                      className="hb-btn hb-btn-ghost text-xs !min-h-9"
                      disabled={!!busy || !publicReady}
                      title={publicReady ? 'Show the phone config QR' : endpointPrompt}
                      onClick={() =>
                        void run(`cfg-${c.id}`, async () => {
                          const r = await api.wireguardClientConfig(c.id)
                          await showConfig(r.client.config, r.client.name)
                          setMsg(`Showing QR for ${r.client.name}`)
                        })
                      }
                    >
                      QR
                    </button>
                  ) : (
                    <HoldButton
                      label="Rotate"
                      holdLabel="Hold…"
                      holdMs={1200}
                      tone="warn"
                      disabled={!!busy || !status.root || !publicReady}
                      className="text-xs !min-h-9"
                      title={publicReady ? `Hold to rotate keys for ${c.name}` : endpointPrompt}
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
                  disabled={!!busy || !status.root || !publicReady}
                  title={publicReady ? 'Add a phone' : endpointPrompt}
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

          {publicReady && configQr && (
            <div className="rounded-xl border border-accent/30 bg-accent/5 p-3 text-center space-y-2">
              <p className="text-xs font-semibold">Tunnel QR · {configLabel}</p>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={configQr}
                alt="WireGuard config QR"
                className="mx-auto w-full max-w-[220px] rounded-lg"
              />
              <textarea
                readOnly
                value={configText}
                rows={6}
                className="w-full rounded-lg border border-line bg-panel-2 px-2.5 py-2 text-left font-mono text-[10px] leading-snug text-mute resize-y"
                aria-label="WireGuard config text"
                onFocus={(e) => e.currentTarget.select()}
              />
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-xs !min-h-9 w-full"
                onClick={() => {
                  void writeClipboard(configText).then((ok) => {
                    if (ok) {
                      setError('')
                      setMsg('Config copied')
                    } else {
                      setMsg('')
                      setError('Could not copy — select the config text above')
                    }
                  })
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
