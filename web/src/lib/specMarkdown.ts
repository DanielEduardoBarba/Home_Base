/** Allow only safe URLs in rendered spec markdown. */
export function safeMarkdownUrl(url: string): string {
  const raw = String(url || '').trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:')
  ) {
    return ''
  }
  return raw
}
