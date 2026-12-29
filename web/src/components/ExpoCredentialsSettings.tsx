'use client'

import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'
import type { Project } from '../lib/types'

type Slot = { saved: boolean; type: string; updatedAt: number | null; lastUsedAt: number | null }
type Status = {
  authMode: 'token' | 'password'
  projectAuth: Record<string, 'token' | 'password'>
  submitAllow: Record<string, boolean>
  buildAllow: Record<string, boolean>
  slots: Record<string, Slot>
}

const SLOTS: { id: string; title: string; hint: string }[] = [
  { id: 'expoToken', title: 'Expo access token', hint: 'Default. Revocable EXPO_TOKEN.' },
  { id: 'appleAsc', title: 'App Store Connect API key', hint: 'Default for Apple. Key ID, issuer ID, and .p8.' },
  { id: 'expoPassword', title: 'Expo username and password', hint: 'Off unless password mode is selected.' },
  { id: 'applePassword', title: 'Apple ID and app-specific password', hint: 'Off unless password mode is selected.' },
]

function when(ts: number | null | undefined): string {
  return ts ? new Date(ts).toLocaleString() : 'never'
}

export function ExpoCredentialsSettings() {
  const [status, setStatus] = useState<Status | null>(null)
  const [projects, setProjects] = useState<Project[]>([])
  const [msg, setMsg] = useState('')
  const [password, setPassword] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [token, setToken] = useState('')
  const [username, setUsername] = useState('')
  const [expoPassword, setExpoPassword] = useState('')
  const [keyId, setKeyId] = useState('')
  const [issuerId, setIssuerId] = useState('')
  const [p8, setP8] = useState('')
  const [appleId, setAppleId] = useState('')
  const [appPassword, setAppPassword] = useState('')

  const refresh = useCallback(() => {
    void api.expoCredentialStatus().then(setStatus).catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
    void api.projects().then((r) => setProjects(r.projects || [])).catch(() => undefined)
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const needPassword = () => {
    if (!password) {
      setMsg('Enter the Home Base password')
      return false
    }
    return true
  }

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <p className="text-xs text-mute leading-relaxed">
        Default auth is the Expo access token and the App Store Connect API key. Password mode is
        available, but builds and submits do not use it unless you switch the global default or a
        project to password mode. MCP can only see whether the active credentials are saved.
      </p>
      <label className="block space-y-1.5">
        <span className="text-xs text-mute">Home Base password (required to change credentials or toggles)</span>
        <input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11"
        />
      </label>
      <div className="space-y-1.5">
        <p className="text-xs text-mute">Global default auth mode</p>
        <div className="flex gap-2">
          {(['token', 'password'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={`hb-btn text-sm !min-h-11 ${status?.authMode === mode ? 'hb-btn-primary' : 'hb-btn-ghost'}`}
              onClick={() => {
                if (!needPassword()) return
                void api
                  .setExpoAuthMode({ ownerPassword: password, mode })
                  .then(() => {
                    setMsg(mode === 'token' ? 'Token mode is the default' : 'Password mode is the default')
                    refresh()
                  })
                  .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
              }}
            >
              {mode === 'token' ? 'Token (default)' : 'Password'}
            </button>
          ))}
        </div>
      </div>

      {SLOTS.map((slot) => {
        const row = status?.slots?.[slot.id]
        return (
          <div key={slot.id} className="rounded-lg border border-line p-3 space-y-1">
            <p className="text-sm">{slot.title}</p>
            <p className="text-xs text-mute">{slot.hint}</p>
            <p className="text-xs font-mono text-mute">
              {row?.saved ? 'saved' : 'not saved'} · updated {when(row?.updatedAt)} · last used {when(row?.lastUsedAt)}
            </p>
            <div className="flex gap-2">
              <button type="button" className="hb-btn hb-btn-primary text-sm !min-h-11" onClick={() => setEditing(slot.id)}>
                {row?.saved ? 'Replace' : 'Add'}
              </button>
              <button
                type="button"
                className="hb-btn hb-btn-ghost text-sm !min-h-11"
                disabled={!row?.saved}
                onClick={() => setConfirmDelete(slot.id)}
              >
                Delete
              </button>
            </div>
          </div>
        )
      })}

      {editing && (
        <div className="rounded-lg border border-line p-3 space-y-2">
          <p className="text-sm">Save {SLOTS.find((s) => s.id === editing)?.title}</p>
          {editing === 'expoToken' && (
            <input type="password" placeholder="EXPO_TOKEN" value={token} onChange={(e) => setToken(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
          )}
          {editing === 'expoPassword' && (
            <>
              <input placeholder="Expo username" value={username} onChange={(e) => setUsername(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
              <input type="password" placeholder="Expo password" value={expoPassword} onChange={(e) => setExpoPassword(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
            </>
          )}
          {editing === 'appleAsc' && (
            <>
              <input placeholder="Key ID" value={keyId} onChange={(e) => setKeyId(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
              <input placeholder="Issuer ID" value={issuerId} onChange={(e) => setIssuerId(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
              <textarea placeholder="Paste the .p8 private key" value={p8} onChange={(e) => setP8(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm min-h-24" />
            </>
          )}
          {editing === 'applePassword' && (
            <>
              <input placeholder="Apple ID" value={appleId} onChange={(e) => setAppleId(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
              <input type="password" placeholder="App-specific password" value={appPassword} onChange={(e) => setAppPassword(e.target.value)} className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11" />
            </>
          )}
          <button
            type="button"
            className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
            onClick={() => {
              if (!needPassword()) return
              const body: Record<string, unknown> = { ownerPassword: password }
              if (editing === 'expoToken') body.expo = { kind: 'token', token }
              if (editing === 'expoPassword') body.expo = { kind: 'password', username, password: expoPassword }
              if (editing === 'appleAsc') body.apple = { kind: 'asc', keyId, issuerId, p8 }
              if (editing === 'applePassword') body.apple = { kind: 'appleId', appleId, appSpecificPassword: appPassword }
              void api
                .saveExpoCredentials(body)
                .then(() => {
                  setEditing(null)
                  setToken('')
                  setExpoPassword('')
                  setP8('')
                  setAppPassword('')
                  setMsg('Saved')
                  refresh()
                })
                .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            }}
          >
            Save
          </button>
        </div>
      )}

      {confirmDelete && (
        <div className="rounded-lg border border-line p-3 space-y-2">
          <p className="text-sm">Delete this saved credential?</p>
          <button
            type="button"
            className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
            onClick={() => {
              if (!needPassword()) return
              void api
                .deleteExpoCredentials({ ownerPassword: password, which: confirmDelete, confirm: true })
                .then(() => {
                  setConfirmDelete(null)
                  setMsg('Deleted')
                  refresh()
                })
                .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            }}
          >
            Confirm delete
          </button>
        </div>
      )}

      <div className="space-y-2">
        <p className="text-sm">Per project</p>
        {projects.map((project) => {
          const override = status?.projectAuth?.[project.id]
          const buildsOn = status?.buildAllow?.[project.id] !== false
          const submitOn = status?.submitAllow?.[project.id] === true
          return (
            <div key={project.id} className="rounded-lg border border-line p-3 space-y-2">
              <p className="text-sm">{project.name || project.id}</p>
              <p className="text-xs text-mute">
                Auth: {override || `global ${status?.authMode || 'token'}`} · builds {buildsOn ? 'allowed' : 'off'} · MCP Apple submit {submitOn ? 'on' : 'off'}
              </p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="hb-btn hb-btn-ghost text-xs !min-h-11" onClick={() => {
                  if (!needPassword()) return
                  void api.setExpoAuthMode({ ownerPassword: password, mode: 'default', projectId: project.id }).then(refresh)
                }}>Use global</button>
                <button type="button" className="hb-btn hb-btn-ghost text-xs !min-h-11" onClick={() => {
                  if (!needPassword()) return
                  void api.setExpoAuthMode({ ownerPassword: password, mode: 'token', projectId: project.id }).then(refresh)
                }}>Token</button>
                <button type="button" className="hb-btn hb-btn-ghost text-xs !min-h-11" onClick={() => {
                  if (!needPassword()) return
                  void api.setExpoAuthMode({ ownerPassword: password, mode: 'password', projectId: project.id }).then(refresh)
                }}>Password</button>
                <button type="button" className="hb-btn hb-btn-ghost text-xs !min-h-11" onClick={() => {
                  if (!needPassword()) return
                  void api.setExpoBuildAllow({ ownerPassword: password, projectId: project.id, allowed: !buildsOn }).then(refresh)
                }}>{buildsOn ? 'Turn builds off' : 'Allow builds'}</button>
                <button type="button" className="hb-btn hb-btn-ghost text-xs !min-h-11" onClick={() => {
                  if (!needPassword()) return
                  void api.setExpoSubmitAllow({ ownerPassword: password, projectId: project.id, allowed: !submitOn }).then(refresh)
                }}>{submitOn ? 'Turn MCP submit off' : 'Allow MCP submit to Apple'}</button>
              </div>
            </div>
          )
        })}
      </div>
      {msg && <p className="text-xs text-sky">{msg}</p>}
    </section>
  )
}
