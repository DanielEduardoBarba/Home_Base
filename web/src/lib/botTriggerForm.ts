/** 1.26 — pure helpers for the bot Triggers form (unit-tested). */

export type TriggerKind = 'webhook' | 'git' | 'email'

export type TriggerDraft = {
  name: string
  kind: TriggerKind
  wakePrompt: string
  cooldownSec: string
  events: string
  branches: string
  remote: string
  ref: string
  pollMin: string
  imapHost: string
  imapPort: string
  imapUser: string
  imapPasswordSecret: string
  mailbox: string
}

export const EMPTY_TRIGGER_DRAFT: TriggerDraft = {
  name: '',
  kind: 'webhook',
  wakePrompt: '',
  cooldownSec: '60',
  events: '',
  branches: '',
  remote: '',
  ref: 'refs/heads/main',
  pollMin: '5',
  imapHost: '',
  imapPort: '993',
  imapUser: '',
  imapPasswordSecret: '',
  mailbox: 'INBOX',
}

export function splitList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))]
}

function num(raw: string, mult: number): number | undefined {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.round(n * mult) : undefined
}

export function triggerDraftToBody(d: TriggerDraft): Record<string, unknown> {
  const body: Record<string, unknown> = {
    name: d.name.trim() || `${d.kind} trigger`,
    kind: d.kind,
    wakePrompt: d.wakePrompt.trim(),
  }
  const cooldownMs = num(d.cooldownSec, 1000)
  if (cooldownMs) body.cooldownMs = cooldownMs
  if (d.kind === 'webhook') {
    body.events = splitList(d.events).map((s) => s.toLowerCase())
    body.branches = splitList(d.branches)
  } else if (d.kind === 'git') {
    body.remote = d.remote.trim()
    body.ref = d.ref.trim() || 'refs/heads/main'
    const pollMs = num(d.pollMin, 60_000)
    if (pollMs) body.pollMs = pollMs
  } else {
    body.imapHost = d.imapHost.trim()
    body.imapPort = num(d.imapPort, 1) ?? 993
    body.imapTls = true
    body.imapUser = d.imapUser.trim()
    body.imapPasswordSecret = d.imapPasswordSecret.trim().toUpperCase()
    body.mailbox = d.mailbox.trim() || 'INBOX'
    const pollMs = num(d.pollMin, 60_000)
    if (pollMs) body.pollMs = pollMs
  }
  return body
}

/** Full webhook URL from the page origin + server hookPath. */
export function webhookUrl(origin: string, hookPath?: string): string {
  if (!hookPath) return ''
  return `${origin.replace(/\/+$/, '')}${hookPath}`
}

export function triggerSummary(t: {
  kind: TriggerKind
  remote?: string
  ref?: string
  imapUser?: string
  imapHost?: string
  events?: string[]
  branches?: string[]
}): string {
  if (t.kind === 'git') return `${t.remote || ''} ${t.ref || ''}`.trim()
  if (t.kind === 'email') return `${t.imapUser || ''} @ ${t.imapHost || ''}`
  const parts: string[] = []
  if (t.events?.length) parts.push(`events: ${t.events.join(', ')}`)
  if (t.branches?.length) parts.push(`branches: ${t.branches.join(', ')}`)
  return parts.join(' · ') || 'any signed POST'
}
