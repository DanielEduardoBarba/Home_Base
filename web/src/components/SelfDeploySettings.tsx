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
  privilegeInstalled: boolean
  attempts: Attempt[]
}

export function SelfDeploySettings() {
  const [status, setStatus] = useState<Status>({
    enabled: false,
    privilegeInstalled: false,
    attempts: [],
  })
  const [ownerPassword, setOwnerPassword] = useState('')
  const [askPassword, setAskPassword] = useState(false)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(() => {
    void api
      .selfDeployStatus()
      .then((s) =>
        setStatus({
          enabled: !!s.enabled,
          privilegeInstalled: !!s.privilegeInstalled,
          attempts: Array.isArray(s.attempts) ? s.attempts : [],
        }),
      )
      .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  const apply = (s: { enabled?: boolean; privilegeInstalled?: boolean; attempts?: Attempt[] }) => {
    setStatus({
      enabled: !!s.enabled,
      privilegeInstalled: !!s.privilegeInstalled,
      attempts: Array.isArray(s.attempts) ? s.attempts : [],
    })
  }

  return (
    <section className="hb-surface p-3.5 space-y-3">
      <ul className="text-xs font-mono space-y-1 text-mute">
        <li className={status.enabled ? 'text-ok' : undefined}>
          {status.enabled ? '✓' : '·'} MCP / bot self-deploy {status.enabled ? 'on' : 'off'}
        </li>
        <li className={status.privilegeInstalled ? 'text-ok' : undefined}>
          {status.privilegeInstalled ? '✓' : '·'} Helper{' '}
          {status.privilegeInstalled ? 'installed' : 'not installed'}
        </li>
      </ul>
      <p className="text-xs text-mute leading-relaxed">
        Default is off. No sudo password is stored. The switch is {status.enabled ? 'on' : 'off'}.
        The helper is {status.privilegeInstalled ? 'installed' : 'not installed'}. Turning this on
        works only while Home Base is running as root, and only after every protection is verified.
        The helper deploys a verified GitHub commit of origin/development_grok, never the writable
        checkout. Turning the switch off removes the helper immediately. The first deploy of this
        change still needs your sudo password, because this switch does not exist until then.
      </p>
      {status.enabled ? (
        <p className="text-xs text-mute">Self-deploy is on. Deploys do not ask for a password again.</p>
      ) : askPassword ? (
        <label className="block space-y-1.5">
          <span className="text-xs text-mute">Home Base password (required once to turn the switch on)</span>
          <input
            type="password"
            autoComplete="current-password"
            value={ownerPassword}
            onChange={(e) => setOwnerPassword(e.target.value)}
            className="w-full rounded-lg bg-panel-2 border border-line px-3 py-2.5 text-sm !min-h-11 outline-none focus:border-accent"
          />
        </label>
      ) : (
        <button type="button" className="text-xs text-sky" onClick={() => setAskPassword(true)}>
          Enter password to turn self-deploy on
        </button>
      )}
      <button
        type="button"
        className={`hb-btn text-sm !min-h-11 w-full ${status.enabled ? 'hb-btn-ghost' : 'hb-btn-primary'}`}
        disabled={busy || (!status.enabled && (!askPassword || !ownerPassword))}
        onClick={() => {
          if (!status.enabled && !askPassword) {
            setAskPassword(true)
            return
          }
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
              setAskPassword(false)
              setMsg(next ? 'Self-deploy switch on' : 'Self-deploy switch off')
            })
            .catch((e) => {
              const err = e as Error & { status?: number; detail?: unknown }
              const detail = err.detail
              const code =
                detail && typeof detail === 'object' && 'code' in detail
                  ? String((detail as { code?: string }).code || '')
                  : ''
              if (code === 'bad_password') {
                setOwnerPassword('')
                setMsg('Incorrect password')
                return
              }
              setMsg(err instanceof Error ? err.message : String(e))
            })
            .finally(() => setBusy(false))
        }}
      >
        {status.enabled ? 'Turn self-deploy off' : 'Turn self-deploy on'}
      </button>
      <button
        type="button"
        className="hb-btn hb-btn-ghost text-sm !min-h-11 w-full"
        disabled={busy || !status.privilegeInstalled}
        onClick={() => {
          setBusy(true)
          setMsg('')
          void api
            .removeSelfDeployPrivilege()
            .then((s) => {
              apply(s)
              setMsg('Deploy privilege removed')
            })
            .catch((e) => setMsg(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
        }}
      >
        Remove deploy privilege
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
