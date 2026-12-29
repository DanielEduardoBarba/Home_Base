'use client'

import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'

export function ExpoProjectPanel({ projectId }: { projectId: string }) {
  const [profile, setProfile] = useState<'development' | 'preview' | 'production'>('preview')
  const [platform, setPlatform] = useState<'ios' | 'android' | 'all'>('ios')
  const [expo, setExpo] = useState(false)
  const [saved, setSaved] = useState(false)
  const [lines, setLines] = useState<string[]>([])
  const [state, setState] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [askCreds, setAskCreds] = useState(false)
  const [saveFuture, setSaveFuture] = useState(true)
  const [token, setToken] = useState('')
  const [ownerPassword, setOwnerPassword] = useState('')
  const [different, setDifferent] = useState(false)
  const [confirmSubmit, setConfirmSubmit] = useState(false)

  const refresh = useCallback(() => {
    void api.expoProjectStatus(projectId).then((s) => {
      setExpo(!!s.expo)
      setSaved(!!s.credentials?.expoSaved)
      setLines(Array.isArray(s.lines) ? s.lines : [])
      setState(s.job?.state || '')
    })
  }, [projectId])

  useEffect(() => {
    refresh()
    const t = setInterval(refresh, 4000)
    return () => clearInterval(t)
  }, [refresh])

  if (!expo) return null

  const startBuild = () => {
    setBusy(true)
    setMsg('')
    void api
      .expoBuild(projectId, { profile, platform })
      .then(() => {
        setMsg('Build started')
        refresh()
      })
      .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <p className="text-sm">Expo EAS</p>
      <div className="grid grid-cols-2 gap-2">
        <select
          value={profile}
          onChange={(e) => setProfile(e.target.value as typeof profile)}
          className="rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11"
        >
          <option value="development">development</option>
          <option value="preview">preview</option>
          <option value="production">production</option>
        </select>
        <select
          value={platform}
          onChange={(e) => setPlatform(e.target.value as typeof platform)}
          className="rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11"
        >
          <option value="ios">ios</option>
          <option value="android">android</option>
          <option value="all">all</option>
        </select>
      </div>
      {saved && !different ? (
        <div className="space-y-2">
          <p className="text-xs text-mute">Using your saved Expo credentials</p>
          <button type="button" className="hb-btn hb-btn-primary text-sm !min-h-11 w-full" disabled={busy} onClick={startBuild}>
            Build
          </button>
          <button type="button" className="text-xs text-sky" onClick={() => setDifferent(true)}>
            Use different credentials
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
          disabled={busy}
          onClick={() => {
            if (!saved || different) setAskCreds(true)
            else startBuild()
          }}
        >
          Build
        </button>
      )}
      <button
        type="button"
        className="hb-btn hb-btn-ghost text-sm !min-h-11 w-full"
        disabled={busy}
        onClick={() => setConfirmSubmit(true)}
      >
        Submit to Apple
      </button>
      {state && <p className="text-xs font-mono text-mute">Status: {state}</p>}
      {lines.length > 0 && (
        <pre className="text-xs font-mono text-mute max-h-40 overflow-auto whitespace-pre-wrap">{lines.join('\n')}</pre>
      )}
      {msg && <p className="text-xs text-sky">{msg}</p>}

      {askCreds && (
        <div className="rounded-lg border border-line p-3 space-y-2">
          <p className="text-sm">Expo credentials</p>
          <p className="text-xs text-mute">An Expo access token is recommended. It can be revoked later.</p>
          <input
            type="password"
            placeholder="EXPO_TOKEN"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11"
          />
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={saveFuture} onChange={(e) => setSaveFuture(e.target.checked)} />
            Save for future builds
          </label>
          {saveFuture && (
            <input
              type="password"
              placeholder="Home Base password"
              value={ownerPassword}
              onChange={(e) => setOwnerPassword(e.target.value)}
              className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11"
            />
          )}
          <button
            type="button"
            className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
            disabled={busy || !token || (saveFuture && !ownerPassword)}
            onClick={() => {
              if (!saveFuture) {
                setMsg('Save the token in Settings before building. Builds reuse saved credentials only.')
                return
              }
              setBusy(true)
              void api
                .saveExpoCredentials({ ownerPassword, expo: { kind: 'token', token } })
                .then(() => {
                  setToken('')
                  setOwnerPassword('')
                  setAskCreds(false)
                  setDifferent(false)
                  setSaved(true)
                  startBuild()
                })
                .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false))
            }}
          >
            Save and build
          </button>
        </div>
      )}

      {confirmSubmit && (
        <div className="rounded-lg border border-line p-3 space-y-2">
          <p className="text-sm">Submit the latest production iOS build to App Store Connect / TestFlight?</p>
          <button
            type="button"
            className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
            disabled={busy}
            onClick={() => {
              setBusy(true)
              void api
                .expoSubmit(projectId, { buildId: 'latest', confirm: true })
                .then(() => {
                  setConfirmSubmit(false)
                  setMsg('Submit started')
                  refresh()
                })
                .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false))
            }}
          >
            Confirm submit
          </button>
          <button type="button" className="hb-btn hb-btn-ghost text-sm !min-h-11 w-full" onClick={() => setConfirmSubmit(false)}>
            Cancel
          </button>
        </div>
      )}
    </section>
  )
}
