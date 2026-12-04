'use client'

import { useState, type FormEvent } from 'react'

export type BotSudoPrompt = {
  id: string
  command: string
  prompt: string
  hasVault: boolean
}

/**
 * Bots-scene sudo card (Grok-bot flow). Not shared with ChatPanel chrome.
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
    <form
      className="hb-botchat-sudo"
      onSubmit={submit}
      role="dialog"
      aria-label="Sudo"
      data-hb-sudo-local="1"
    >
      <div className="hb-botchat-sudo-head">
        <strong>Sudo</strong>
        <span>Encrypted · never logged as a chat message</span>
      </div>
      {(prompt.command || prompt.prompt) && (
        <pre className="hb-botchat-sudo-cmd">{prompt.command || prompt.prompt}</pre>
      )}
      {prompt.hasVault ? (
        <button
          type="button"
          className="hb-btn hb-btn-primary hb-btn-sm"
          disabled={busy}
          onClick={onAllowSaved}
        >
          {busy ? 'Allowing…' : 'Allow saved password'}
        </button>
      ) : null}
      <input
        type="password"
        className="hb-botchat-sudo-input"
        value={password}
        autoComplete="current-password"
        placeholder={prompt.hasVault ? 'Or enter a different password' : 'sudo password'}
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
      <div className="hb-botchat-sudo-actions">
        <button
          type="submit"
          className="hb-btn hb-btn-primary hb-btn-sm"
          disabled={busy || !password.trim()}
        >
          {busy ? 'Sending…' : remember ? 'Save & use' : 'Use once'}
        </button>
        <button
          type="button"
          className="hb-btn hb-btn-ghost hb-btn-sm"
          disabled={busy}
          onClick={onDeny}
        >
          Deny
        </button>
      </div>
    </form>
  )
}
