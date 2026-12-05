/** 1.26.5 — pure helpers for the inline mcp_auth Connect card. */

import type { PendingApproval } from './chatTypes'

/** Parse `mcp_auth:linear` → `linear`. */
export function mcpAuthServerName(tool: string): string {
  const m = /^mcp_auth:(.+)$/i.exec(String(tool || '').trim())
  return m?.[1]?.trim() || ''
}

export function mcpAuthDisplayName(ap: PendingApproval): string {
  return (
    ap.connector?.connectorName ||
    mcpAuthServerName(ap.tool) ||
    ap.tool.replace(/^mcp_auth:/i, '') ||
    'connector'
  )
}

export function mcpAuthMissingSecrets(ap: PendingApproval): string[] {
  const list = ap.connector?.missingSecrets
  if (!Array.isArray(list)) return []
  return [...new Set(list.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean))]
}

/** Authorize is allowed once every required secret field has a non-empty value. */
export function mcpAuthCanAuthorize(
  missing: string[],
  values: Record<string, string>,
): boolean {
  if (!missing.length) return true
  return missing.every((n) => String(values[n] || '').length > 0)
}
