'use client'

import { useState, type FormEvent } from 'react'

export type BotSudoPrompt = {
  id: string
  command: string
  prompt: string
  hasVault: boolean
}

/**
 * Bots-scene sudo gate — fixed modal (same visibility as GlobalSudoGate).
 * Inline cards were easy to scroll past; toast → Bots must land on this overlay.
 */
export function BotSudoCard({
  prompt,
  busy,
  onSubmit,
  onAllowSaved,
  onDeny,
}: {
  prompt: BotSudoPrompt
  busy: boolean
  onSubmit: (password: string, remember: boolean) => void
  onAllowSaved: () => void
  onDeny: () => void
}) {
  const [password, setPassword] = useState('')
  const [remember, setRemember] = useState(false)

  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    if (!password.trim() || busy) return
    onSubmit(password, remember)
    setPassword('')
  }

  return (
    <div className="hb-global-sudo-backdrop" role="presentation" data-hb-sudo-local="1">
      <form
        className="hb-global-sudo"
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-label="Sudo password required"
      >
        <div className="hb-global-sudo-head">
          <strong>Sudo needed</strong>
          <span>Encrypted vault · never stored as a chat message</span>
        </div>
        {(prompt.command || prompt.prompt) && (
          <pre className="hb-global-sudo-cmd">{prompt.command || prompt.prompt}</pre>
        )}
        {prompt.hasVault ? (
          <button
            type="button"
            className="hb-btn hb-btn-primary"
            disabled={busy}
            onClick={onAllowSaved}
          >
            {busy ? 'Allowing…' : 'Allow saved password'}
          </button>
        ) : null}
        <input
          type="password"
          className="hb-global-sudo-input"
          value={password}
          autoComplete="current-password"
          placeholder={prompt.hasVault ? 'Or enter a different password' : 'Laptop sudo password'}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus={!prompt.hasVault}
        />
        <label className="hb-bots-check">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          Save encrypted (still requires Allow each time)
        </label>
        <div className="hb-global-sudo-actions">
          <button
            type="submit"
            className="hb-btn hb-btn-primary"
            disabled={busy || !password.trim()}
          >
            {busy ? 'Sending…' : remember ? 'Save & use' : 'Use once'}
          </button>
          <button
            type="button"
            className="hb-btn hb-btn-ghost"
            disabled={busy}
            onClick={onDeny}
          >
            Deny
          </button>
        </div>
      </form>
    </div>
  )
}
