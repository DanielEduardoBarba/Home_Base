import type { ChatImage, ChatMsg } from './chatTypes'

/** Matches server WIRE_TRUNC_MARK — wire/storage slim suffix. */
export const WIRE_TRUNC_MARK = '\n…[truncated]'

export function isWireTruncated(text: string | undefined): boolean {
  return !!text && text.endsWith(WIRE_TRUNC_MARK)
}

function isHistoryStub(id: string): boolean {
  return id === 'hb-wire-trim' || id === 'hb-history-trim' || /-r\d+$/.test(id)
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
 * - Drops pending-* user msgs once the server acks a new user message (fixes
 *   double bubbles when attaching images).
 * - Restores image bytes the wire slim stripped so thumbs don't break.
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
    if (!String(m.id || '').startsWith('pending-')) continue
    pendingByText.set(m.text || '', m)
  }

  const enriched = next.map((m) => {
    const byId = realPrev.find((p) => p.id === m.id)
    let out = preferFullerText(m, byId)
    if (out.role === 'user') {
      const local =
        pendingByText.get(m.text || '') ||
        (String(m.id || '').startsWith('pending-') ? undefined : byId)
      out = restoreImageData(out, local)
    }
    return out
  })

  const ids = new Set(enriched.map((m) => m.id))
  const serverUserTexts = new Set(
    enriched.filter((m) => m.role === 'user').map((m) => m.text || ''),
  )

  const older = realPrev.filter((m) => {
    if (ids.has(m.id)) return false
    if (m.role === 'user' && String(m.id || '').startsWith('pending-')) {
      if (dropPendings) return false
      if (serverUserTexts.has(m.text || '')) return false
      return true
    }
    return true
  })
  return [...older, ...enriched]
}

/** Images that can actually render (wire may strip base64). */
export function renderableImages(images: ChatImage[] | undefined): ChatImage[] {
  if (!images?.length) return []
  return images.filter(imageHasData)
}
