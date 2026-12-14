import type { ChatImage, ChatMsg } from './chatTypes'

/** Matches server WIRE_TRUNC_MARK — wire/storage slim suffix. */
export const WIRE_TRUNC_MARK = '\n…[truncated]'

export function isWireTruncated(text: string | undefined): boolean {
  return !!text && text.endsWith(WIRE_TRUNC_MARK)
}

function isHistoryStub(id: string): boolean {
  return id === 'hb-wire-trim' || id === 'hb-history-trim' || /-r\d+$/.test(id)
}

function isPendingId(id: string | undefined): boolean {
  return String(id || '').startsWith('pending-')
}

/** Prefer the longer local body when the server wire slim clipped the same bubble. */
function preferFullerText(server: ChatMsg, local: ChatMsg | undefined): ChatMsg {
  if (!local) return server
  const sText = server.text || ''
  const lText = local.text || ''
  if (!lText) return server
  if (isWireTruncated(sText) && (!isWireTruncated(lText) || lText.length > sText.length)) {
    return { ...server, text: lText }
  }
  if (!isWireTruncated(lText) && lText.length > sText.length && sText.length > 0) {
    // Same id, local still has the streamed full body.
    if (local.id && server.id && local.id === server.id) {
      return { ...server, text: lText }
    }
  }
  return server
}

function imageHasData(img: ChatImage | undefined): boolean {
  return !!(img && String(img.data || '').trim())
}

/** Prefer local base64 when the wire slim emptied image data (>100KB). */
function restoreImageData(server: ChatMsg, local: ChatMsg | undefined): ChatMsg {
  if (server.role !== 'user' || !server.images?.length) return server
  if (!server.images.some((img) => !imageHasData(img))) return server
  const pool = local?.images?.filter(imageHasData) || []
  if (!pool.length) return server
  return {
    ...server,
    images: server.images.map((img, i) => {
      if (imageHasData(img)) return img
      const byIdx = pool[i]
      if (byIdx) return { ...img, data: byIdx.data }
      const byName =
        img.name && pool.find((p) => p.name && p.name === img.name)
      if (byName) return { ...img, data: byName.data }
      return pool[0] ? { ...img, data: pool[0]!.data } : img
    }),
  }
}

/**
 * Merge server tab messages with local optimistic bubbles.
 *
 * Server snapshots are a *suffix window* (newest part of the chat). Local rows
 * before that window stay as history; local rows after the last overlapping
 * server id (streaming ahead of persistence) stay as a suffix. Optimistic
 * `pending-*` user bubbles append until the server acks them.
 *
 * Important: never dump every local-only id into the prefix — that put live
 * assistant/tool bubbles above older history ("later messages on top").
 */
export function mergeChatMessages(
  prev: ChatMsg[] | undefined,
  incoming: ChatMsg[],
): ChatMsg[] {
  const next = incoming.filter((m) => m.id !== 'hb-wire-trim')
  if (!prev?.length) return next
  const realPrev = prev.filter((m) => m.id && !isHistoryStub(m.id))
  if (!realPrev.length) return next

  const prevIds = new Set(realPrev.map((m) => m.id))
  const newServerUsers = next.filter(
    (m) => m.role === 'user' && !prevIds.has(m.id),
  )
  const dropPendings = newServerUsers.length > 0

  // Match pending locals to restore image data onto slimmed server copies.
  const pendingByText = new Map<string, ChatMsg>()
  for (const m of realPrev) {
    if (m.role !== 'user') continue
    if (!isPendingId(m.id)) continue
    pendingByText.set(m.text || '', m)
  }

  const enriched = next.map((m) => {
    const byId = realPrev.find((p) => p.id === m.id)
    let out = preferFullerText(m, byId)
    if (out.role === 'user') {
      const local =
        pendingByText.get(m.text || '') ||
        (isPendingId(m.id) ? undefined : byId)
      out = restoreImageData(out, local)
    }
    return out
  })

  const ids = new Set(enriched.map((m) => m.id))
  const serverUserTexts = new Set(
    enriched.filter((m) => m.role === 'user').map((m) => m.text || ''),
  )

  const keepPending = (m: ChatMsg): boolean => {
    if (m.role !== 'user' || !isPendingId(m.id)) return false
    if (dropPendings) return false
    if (serverUserTexts.has(m.text || '')) return false
    return true
  }

  const pendings = realPrev.filter(keepPending)
  const confirmed = realPrev.filter((m) => !isPendingId(m.id))

  let older: ChatMsg[] = []
  let newer: ChatMsg[] = []

  if (enriched.length) {
    const first = enriched[0]!
    const firstIdx = confirmed.findIndex((m) => m.id === first.id)
    if (firstIdx >= 0) {
      older = confirmed.slice(0, firstIdx).filter((m) => !ids.has(m.id))
      let lastIdx = -1
      for (let i = confirmed.length - 1; i >= 0; i--) {
        if (ids.has(confirmed[i]!.id)) {
          lastIdx = i
          break
        }
      }
      if (lastIdx >= 0 && lastIdx < confirmed.length - 1) {
        newer = confirmed.slice(lastIdx + 1).filter((m) => !ids.has(m.id))
      }
    } else {
      // No overlapping ids (e.g. tools-only wire window). Split by `at` when
      // present so local history stays above and in-flight rows stay below.
      const firstAt = typeof first.at === 'number' ? first.at : 0
      if (firstAt > 0) {
        older = confirmed.filter(
          (m) => !ids.has(m.id) && (m.at || 0) > 0 && (m.at || 0) < firstAt,
        )
        newer = confirmed.filter(
          (m) => !ids.has(m.id) && (m.at || 0) >= firstAt,
        )
      } else {
        // No timestamps and no overlap — keep locals as history prefix (same
        // as bots when `at` is missing).
        older = confirmed.filter((m) => !ids.has(m.id))
      }
    }
  } else {
    older = confirmed.filter((m) => !ids.has(m.id))
  }

  return chronologicalMessages([...older, ...enriched, ...newer, ...pendings])
}

/**
 * Stable chronological order for display. Uses `at` when both sides have it;
 * otherwise keeps the original index so equal/missing timestamps stay put.
 * Safety net for any already-scrambled client state after a bad merge.
 */
export function chronologicalMessages(messages: ChatMsg[]): ChatMsg[] {
  if (!messages || messages.length < 2) return messages || []
  let needsSort = false
  let lastAt = 0
  for (const m of messages) {
    const at = typeof m.at === 'number' && m.at > 0 ? m.at : 0
    if (at && lastAt && at < lastAt) {
      needsSort = true
      break
    }
    if (at) lastAt = at
  }
  if (!needsSort) return messages
  return messages
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      const atA = typeof a.m.at === 'number' && a.m.at > 0 ? a.m.at : 0
      const atB = typeof b.m.at === 'number' && b.m.at > 0 ? b.m.at : 0
      if (atA && atB && atA !== atB) return atA - atB
      return a.i - b.i
    })
    .map(({ m }) => m)
}

/** Images that can actually render (wire may strip base64). */
export function renderableImages(images: ChatImage[] | undefined): ChatImage[] {
  if (!images?.length) return []
  return images.filter(imageHasData)
}
