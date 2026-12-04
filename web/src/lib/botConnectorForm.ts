/** 1.26 — pure helpers for the bot Connectors form (unit-tested). */

export type ConnectorDraft = {
  name: string
  transport: 'stdio' | 'http'
  command: string
  args: string
  envSecrets: string
  url: string
  headers: string
  oauthClientId: string
}

export const EMPTY_CONNECTOR_DRAFT: ConnectorDraft = {
  name: '',
  transport: 'stdio',
  command: '',
  args: '',
  envSecrets: '',
  url: '',
  headers: '',
  oauthClientId: '',
}

/** One arg per line (args may contain spaces). */
export function parseArgsField(raw: string): string[] {
  return raw
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** Comma / space / newline separated secret NAMES. */
export function parseSecretNames(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean))]
}

/** `Header: value` per line. Values should reference ${SECRET_NAME}. */
export function parseHeadersField(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split('\n')) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const k = line.slice(0, at).trim()
    const v = line.slice(at + 1).trim()
    if (k) out[k] = v
  }
  return out
}

export function connectorDraftToBody(d: ConnectorDraft): Record<string, unknown> {
  const base = { name: d.name.trim().toLowerCase(), transport: d.transport }
  if (d.transport === 'stdio') {
    return {
      ...base,
      command: d.command.trim(),
      args: parseArgsField(d.args),
      envSecrets: parseSecretNames(d.envSecrets),
    }
  }
  return {
    ...base,
    url: d.url.trim(),
    headers: parseHeadersField(d.headers),
    ...(d.oauthClientId.trim() ? { oauthClientId: d.oauthClientId.trim() } : {}),
  }
}

/** Secret names a connector needs that the bot has not stored yet. */
export function missingSecretNames(
  c: { envSecrets?: string[]; headers?: Record<string, string> },
  stored: string[],
): string[] {
  const need = new Set<string>(c.envSecrets || [])
  for (const v of Object.values(c.headers || {})) {
    for (const m of v.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)) need.add(m[1]!)
  }
  const have = new Set(stored)
  return [...need].filter((n) => !have.has(n)).sort()
}
