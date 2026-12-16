/** Breadcrumb segments for a folder-link absolute path under allowed roots. */

export type FolderBreadcrumb = { label: string; path: string }

/**
 * Build clickable crumbs from an allowed root down to `current`.
 * When `current` is null/empty, returns one crumb per root.
 */
export function folderLinkBreadcrumbs(
  current: string | null | undefined,
  roots: string[],
): FolderBreadcrumb[] {
  const path = String(current || '').trim()
  if (!path) {
    return roots.map((r) => ({
      label: r.split('/').filter(Boolean).pop() || r,
      path: r,
    }))
  }
  const matches = roots.filter(
    (r) => path === r || path.startsWith(r.endsWith('/') ? r : `${r}/`),
  )
  const root =
    matches.sort((a, b) => b.length - a.length)[0] || null
  if (!root) {
    return [{ label: path.split('/').filter(Boolean).pop() || path, path }]
  }
  const rel = path === root ? '' : path.slice(root.length).replace(/^\//, '')
  const parts = rel ? rel.split('/').filter(Boolean) : []
  const crumbs: FolderBreadcrumb[] = [
    { label: root.split('/').filter(Boolean).pop() || root, path: root },
  ]
  let acc = root
  for (const part of parts) {
    acc = `${acc}/${part}`
    crumbs.push({ label: part, path: acc })
  }
  return crumbs
}
