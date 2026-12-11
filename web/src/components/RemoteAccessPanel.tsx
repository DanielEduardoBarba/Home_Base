import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import { useSceneRefresh } from '../lib/sceneRefresh'

type RemoteView = Awaited<ReturnType<typeof api.remoteAccess>>

function stateLabel(view: RemoteView): { label: string; tone: 'ok' | 'warn' | 'mute' | 'danger' } {
  const ts = view.tailscale
  if (ts.error) return { label: 'Error', tone: 'danger' }
  if (!ts.installed) return { label: 'Not set up', tone: 'mute' }
  if (ts.connected) return { label: 'Connected', tone: 'ok' }
  return { label: 'Connecting', tone: 'warn' }
}

const toneClass = {
  ok: 'bg-ok/15 text-ok border-ok/30',
  warn: 'bg-warn/15 text-warn border-warn/30',
  mute: 'bg-line/40 text-mute border-line',
  danger: 'bg-danger/15 text-danger border-danger/30',
} as const

async function copyText(value: string): Promise<void> {
  await navigator.clipboard.writeText(value)
}

function CommandBlock({ label, command }: { label: string; command: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="space-y-1">
      <p className="text-[11px] text-mute">{label}</p>
      <div className="flex items-start gap-2">
        <pre className="flex-1 overflow-x-auto rounded-lg border border-line bg-panel-2/50 px-2 py-1.5 text-[11px] text-text">
          {command}
        </pre>
        <button
          type="button"
          className="hb-btn hb-btn-sm shrink-0"
          onClick={() => {
            void copyText(command).then(() => {
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1500)
            })
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  )
}

export function RemoteAccessPanel() {
  const [view, setView] = useState<RemoteView | null>(null)
  const [error, setError] = useState('')
  const [authKey, setAuthKey] = useState('')
  const [busy, setBusy] = useState('')
  const [copiedUrl, setCopiedUrl] = useState(false)

  const load = useCallback(async () => {
    try {
      const next = await api.remoteAccess()
      setView(next)
      setError('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useSceneRefresh(load)
  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!view?.tailscale.installed || view.tailscale.connected) return
    const timer = window.setInterval(() => {
      void load()
    }, 3000)
    return () => window.clearInterval(timer)
  }, [view?.tailscale.installed, view?.tailscale.connected, load])

  async function run(name: string, fn: () => Promise<unknown>) {
    setBusy(name)
    setError('')
    try {
      await fn()
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy('')
    }
  }

  const ts = view?.tailscale
  const pill = view ? stateLabel(view) : null
  const url = view?.remoteUrl

  return (
    <section className="hb-surface p-3.5 space-y-3" aria-labelledby="remote-access-title">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 id="remote-access-title" className="hb-label">
            Remote Access
          </h2>
          <p className="text-xs text-mute mt-1 leading-relaxed">
            Tailscale is on when it is installed. The MagicDNS name is the address to save.
            It does not change when the public IP changes, and it does not need a port forward.
          </p>
        </div>
        {pill && (
          <span
            role="status"
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${toneClass[pill.tone]}`}
          >
            {pill.label}
          </span>
        )}
      </div>

      {view?.selected && (
        <p className="text-xs text-text" role="status">
          Using {view.selected}
          {view.url ? ` · ${view.url}` : ''}
        </p>
      )}
      {view?.errors.map((item) => (
        <p key={item.id} className="text-xs text-danger whitespace-pre-wrap break-words">
          {item.id}: {item.error}
        </p>
      ))}
      {view?.cloudflare && (view.cloudflare.installed || view.cloudflare.error) && (
        <p className="text-[11px] text-mute">
          Cloudflare {view.cloudflare.up ? 'up' : 'down'}
          {view.cloudflare.url ? ` · ${view.cloudflare.url}` : ''}
          {view.cloudflare.error ? ` · ${view.cloudflare.error}` : ''}
        </p>
      )}

      {error && <p className="text-xs text-danger whitespace-pre-wrap break-words">{error}</p>}
      {!view && !error && <p className="text-xs text-mute">Checking Tailscale…</p>}

      {ts && !ts.installed && (
        <div className="space-y-2">
          <p className="text-xs text-text leading-relaxed">
            Tailscale is not installed on this laptop. Install it, then connect. Home Base will
            keep it up across reboots once it is logged in.
          </p>
          <CommandBlock label="Install" command={ts.installCommand} />
          <CommandBlock label="Connect" command={ts.upCommand} />
        </div>
      )}

      {ts?.installed && !ts.connected && (
        <div className="space-y-2">
          <p className="text-xs text-text leading-relaxed">
            Tailscale is installed and waiting for a login. Open the link, then this page updates
            on its own.
          </p>
          {ts.authUrl && (
            <a className="text-xs text-sky break-all underline" href={ts.authUrl} target="_blank" rel="noreferrer">
              {ts.authUrl}
            </a>
          )}
          <CommandBlock label="If the button cannot reach Tailscale, copy this" command={ts.upCommand} />
          <button
            type="button"
            className="hb-btn hb-btn-sm"
            disabled={busy === 'up'}
            onClick={() => void run('up', () => api.remoteAccessUp())}
          >
            {busy === 'up' ? 'Connecting…' : 'Connect Tailscale'}
          </button>
        </div>
      )}

      {ts?.connected && url && (
        <div className="space-y-2 rounded-xl border border-ok/30 bg-ok/10 px-3 py-2">
          <p className="text-[11px] text-mute">Remote URL</p>
          <p className="text-sm font-semibold break-all">{url}</p>
          {ts.tailscaleIp && <p className="text-[11px] text-mute">Tailnet IP {ts.tailscaleIp}</p>}
          {ts.magicDns && <p className="text-[11px] text-mute">MagicDNS {ts.magicDns}</p>}
          {(view?.serveUrl || ts.serveUrl) && (
            <p className="text-[11px] text-mute">HTTPS {view?.serveUrl || ts.serveUrl}</p>
          )}
          <button
            type="button"
            className="hb-btn hb-btn-sm"
            onClick={() => {
              void copyText(url).then(() => {
                setCopiedUrl(true)
                window.setTimeout(() => setCopiedUrl(false), 1500)
              })
            }}
          >
            {copiedUrl ? 'Copied' : 'Copy remote URL'}
          </button>
        </div>
      )}

      {ts?.bootError && <p className="text-xs text-warn leading-relaxed">{ts.bootError}</p>}
      {ts?.serveError && <p className="text-xs text-warn leading-relaxed">{ts.serveError}</p>}
      {ts?.error && <p className="text-xs text-danger leading-relaxed">{ts.error}</p>}

      {ts && (
        <div className="space-y-2 border-t border-line pt-3">
          <h3 className="text-xs font-semibold">Remote admin key</h3>
          <p className="text-[11px] text-mute leading-relaxed">
            A Tailscale auth key brings this laptop online without anyone at the router. It is
            stored encrypted and is not shown again.
            {ts.authKeyHint ? ` Saved key ${ts.authKeyHint}.` : ''}
          </p>
          <label className="block text-[11px] text-mute" htmlFor="ts-auth-key">
            Auth key
          </label>
          <input
            id="ts-auth-key"
            type="password"
            autoComplete="off"
            className="w-full rounded-[var(--radius-control)] bg-panel-2 border border-line px-3 py-2.5 text-sm"
            value={authKey}
            onChange={(e) => setAuthKey(e.target.value)}
          />
          <div className="flex gap-2">
            <button
              type="button"
              className="hb-btn hb-btn-sm"
              disabled={authKey.trim().length < 8 || busy === 'key'}
              onClick={() =>
                void run('key', async () => {
                  await api.remoteAccessAuthKey(authKey.trim())
                  setAuthKey('')
                })
              }
            >
              {busy === 'key' ? 'Saving…' : 'Save and connect'}
            </button>
            {ts.authKeyHint && (
              <button
                type="button"
                className="hb-btn hb-btn-sm"
                disabled={busy === 'clear'}
                onClick={() => void run('clear', () => api.remoteAccessClearAuthKey())}
              >
                Remove key
              </button>
            )}
          </div>
        </div>
      )}

      {ts?.installed && (
        <label className="flex items-start gap-2 text-xs leading-relaxed">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={ts.advertiseLan}
            disabled={busy === 'route'}
            onChange={(e) => void run('route', () => api.remoteAccessRoutes(e.target.checked))}
          />
          <span>
            Advertise this LAN ({ts.lanCidr || '192.168.1.0/24'}) to the tailnet.
            {ts.routeApproval ? ` ${ts.routeApproval}` : ' This needs approval in the Tailscale admin console.'}
          </span>
        </label>
      )}

      {view && (
        <div className="space-y-2 border-t border-line pt-3">
          <h3 className="text-xs font-semibold">WireGuard</h3>
          <p className="text-[11px] text-mute leading-relaxed">
            Direct UDP 51820. Use a DNS name as the endpoint, not the raw public IP. The Netgear
            CAX30 does not deliver port-forward rules; only a DMZ does, and that exposes the laptop.
          </p>
          {!view.wireguard.configured && (
            <p className="text-xs text-mute">WireGuard is not configured. Tailscale does not need it.</p>
          )}
          {view.wireguard.configured && (
            <div className="space-y-1 text-[11px]">
              <p>Fingerprint {view.wireguard.fingerprint || 'unknown'}</p>
              <p>UDP {view.wireguard.listenPort ?? 'unknown'}</p>
              <p>Server key {view.wireguard.serverPublicKey || 'unknown'}</p>
              {view.wireguard.error && <p className="text-warn">{view.wireguard.error}</p>}
              {view.wireguard.mismatch.map((line) => (
                <p key={line} className="text-warn">
                  {line}
                </p>
              ))}
              <ul className="space-y-1">
                {view.wireguard.peers.map((peer) => (
                  <li key={peer.publicKey} className="break-all">
                    {peer.publicKey} · rx {peer.rxBytes ?? '—'} · tx {peer.txBytes ?? '—'} · handshake{' '}
                    {peer.latestHandshake ? new Date(peer.latestHandshake * 1000).toLocaleString() : 'none'}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
