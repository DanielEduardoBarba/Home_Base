/** 1.26 — duplicate / rename-slug helpers (pure, tested). */
export function duplicateNotice(r: { bot: { name: string }; connectorsCopied: number; secretsToSet: string[] }): string {
  const parts = [`Created ${r.bot.name}.`]
  if (r.connectorsCopied) parts.push(`${r.connectorsCopied} connector${r.connectorsCopied === 1 ? '' : 's'} copied.`)
  if (r.secretsToSet.length) {
    parts.push(`Secret values are never copied — add these in its Connectors: ${r.secretsToSet.join(', ')}.`)
  }
  return parts.join(' ')
}

/** Folder-safe slug suggestion (same whitespace rule the server applies). */
export function normalizeSlugInput(raw: string): string {
  return String(raw || '').trim().replace(/\s+/g, '-')
}
