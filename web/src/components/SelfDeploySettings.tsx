'use client'

import { useCallback, useEffect, useState } from 'react'
import { api } from '../lib/api'

type Attempt = {
  at: number
  who: string
  source: string
  result: string
  reason: string
}

type Status = {
  enabled: boolean
  passwordSaved: boolean
  attempts: Attempt[]
}

export function SelfDeploySettings() {
  const [status, setStatus] = useState<Status>({
    enabled: false,
    passwordSaved: false,
    attempts: [],
  })
  const [ownerPassword, setOwnerPassword] = useState('')
  const [sudoPassword, setSudoPassword] = useState('')
  const [sudoConfirm, setSudoConfirm] = useState('')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(() => {
    void api
      .selfDeployStatus()
      .then((s) =>
        setStatus({
          enabled: !!s.enabled,
          passwordSaved: !!s.passwordSaved,
          attempts: Array.isArray(s.attempts) ? s.attempts : [],
        }),
      )
      .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const apply = (s: Status) => {
    setStatus({
      enabled: !!s.enabled,
      passwordSaved: !!s.passwordSaved,
      attempts: Array.isArray(s.attempts) ? s.attempts : [],
    })
  }

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <ul className="text-xs font-mono space-y-1 text-mute">
        <li className={status.enabled ? 'text-ok' : undefined}>
          {status.enabled ? '✓' : '·'} MCP / bot self-deploy {status.enabled ? 'on' : 'off'}
        </li>
        <li className={status.passwordSaved ? 'text-ok' : undefined}>
          {status.passwordSaved ? '✓' : '·'} Sudo password {status.passwordSaved ? 'saved' : 'not saved'}
        </li>
      </ul>
      <p className="text-xs text-mute leading-relaxed">
        Default is off. When on, and a password is saved, MCP can deploy Home Base. The password is
        encrypted on this machine and is never shown again. Turning the switch off, or deleting the
        password, stops further automated deploys immediately.
      </p>
      <label className="block space-y-1.5">
        <span className="text-xs text-mute">Home Base password (required to turn on or save)</span>
        <input
          type="password"
          autoComplete="current-password"
          value={ownerPassword}
          onChange={(e) => setOwnerPassword(e.target.value)}
          className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
        />
      </label>
      <button
        type="button"
        className={`hb-btn text-sm !min-h-11 w-full ${status.enabled ? 'hb-btn-ghost' : 'hb-btn-primary'}`}
        disabled={busy || (!status.enabled && !ownerPassword)}
        onClick={() => {
          setBusy(true)
          setMsg('')
          const next = !status.enabled
          void api
            .setSelfDeploy({
              enabled: next,
              ownerPassword: next ? ownerPassword : undefined,
            })
            .then((s) => {
              apply(s)
              setOwnerPassword('')
              setMsg(next ? 'Self-deploy switch on' : 'Self-deploy switch off')
            })
            .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
        }}
      >
        {status.enabled ? 'Turn self-deploy off' : 'Turn self-deploy on'}
      </button>
      <label className="block space-y-1.5">
        <span className="text-xs text-mute">
          {status.passwordSaved ? 'New sudo password' : 'Sudo password'}
        </span>
        <input
          type="password"
          autoComplete="new-password"
          placeholder="Laptop password used for sudo deploy"
          value={sudoPassword}
          onChange={(e) => setSudoPassword(e.target.value)}
          className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
        />
      </label>
      <label className="block space-y-1.5">
        <span className="text-xs text-mute">Confirm sudo password</span>
        <input
          type="password"
          autoComplete="new-password"
          value={sudoConfirm}
          onChange={(e) => setSudoConfirm(e.target.value)}
          className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
        />
      </label>
      <button
        type="button"
        className="hb-btn hb-btn-primary text-sm !min-h-11 w-full"
        disabled={
          busy || !sudoPassword || sudoPassword !== sudoConfirm || !ownerPassword
        }
        onClick={() => {
          if (sudoPassword !== sudoConfirm) {
            setMsg('Passwords do not match')
            return
          }
          setBusy(true)
          setMsg('')
          void api
            .setSelfDeploy({ password: sudoPassword, ownerPassword })
            .then((s) => {
              apply(s)
              setSudoPassword('')
              setSudoConfirm('')
              setOwnerPassword('')
              setMsg('Sudo password saved (encrypted)')
            })
            .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
        }}
      >
        {status.passwordSaved ? 'Update saved password' : 'Save sudo password'}
      </button>
      <button
        type="button"
        className="hb-btn hb-btn-ghost text-sm !min-h-11 w-full"
        disabled={busy || !status.passwordSaved}
        onClick={() => {
          setBusy(true)
          setMsg('')
          void api
            .deleteSelfDeployPassword()
            .then((s) => {
              apply(s)
              setMsg('Saved sudo password deleted')
            })
            .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
        }}
      >
        Delete saved password
      </button>
      {msg && (
        <p
          className={`text-xs ${
            /match|fail|error|denied|invalid|required|incorrect/i.test(msg)
              ? 'text-danger'
              : 'text-sky'
          }`}
        >
          {msg}
        </p>
      )}
      {status.attempts.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs text-mute">Recent attempts</p>
          <ul className="text-xs font-mono space-y-1 text-mute">
            {status.attempts.slice(0, 8).map((a) => (
              <li key={`${a.at}-${a.who}-${a.result}`}>
                {new Date(a.at).toLocaleString()} · {a.source} · {a.who} · {a.result} · {a.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
