/** Pure helpers for Work → Files manage actions (new / rename / delete / upload). */

/** Matches the server upload cap (`MAX_UPLOAD_BYTES`). */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

export function joinPath(dir: string, name: string): string {
  const base = dir.replace(/\/+$/, '')
  return `${base}/${name}`
}

/** True when `path` is `root` or a descendant. */
export function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root.replace(/\/+$/, '')}/`)
}

/** After `from` → `to`, where does `open` live now? Unchanged when unrelated. */
export function remapPath(open: string, from: string, to: string): string {
  if (open === from) return to
  if (isWithin(open, from)) return to + open.slice(from.length)
  return open
}

/** Error copy for a proposed entry name, or '' when it is usable. */
export function entryNameError(
  raw: string,
  siblings: readonly string[],
  current?: string,
): string {
  const name = raw.trim()
  if (!name) return 'Enter a name'
  if (name === '.' || name === '..') return 'That name is reserved'
  if (/[/\\]/.test(name)) return 'Names cannot contain / or \\'
  if (new TextEncoder().encode(name).length > 255) return 'Name is too long'
  if (name !== current && siblings.includes(name)) return `“${name}” already exists here`
  return ''
}

/** Selection range covering the name without its extension (`report.final.md` → `report.final`). */
export function stemRange(name: string): [number, number] {
  const dot = name.lastIndexOf('.')
  return [0, dot > 0 ? dot : name.length]
}

export function splitUploadConflicts<T extends { name: string }>(
  files: readonly T[],
  siblings: readonly string[],
): { fresh: T[]; conflicts: T[] } {
  const taken = new Set(siblings)
  const fresh: T[] = []
  const conflicts: T[] = []
  for (const f of files) (taken.has(f.name) ? conflicts : fresh).push(f)
  return { fresh, conflicts }
}

/** Readable message from an `api` error (string detail or `{ message }` detail). */
export function opErrorMessage(e: unknown): string {
  const detail = (e as { detail?: unknown } | null)?.detail
  if (detail && typeof detail === 'object' && 'message' in detail) {
    return String((detail as { message: unknown }).message)
  }
  if (typeof detail === 'string' && detail) return detail
  return e instanceof Error ? e.message : String(e)
}

/** Read/open failures that mean “use Download instead of the text editor”. */
export function isUneditableError(message: string): boolean {
  return /binary file|too large to edit/i.test(message)
}
