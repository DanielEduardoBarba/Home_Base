/**
 * Tell the server which chats this window has open, so Clear chats in another
 * window will skip them. Sent on change and on a short interval; the server
 * applies a few-minute TTL.
 */
import { getCsrfToken } from './auth'
import { keepChatIdsFromUi } from './clearChatsApi'

const CLIENT_KEY = 'hb-open-chats-client-id'
const INTERVAL_MS = 45_000

export function openChatsClientId(): string {
  try {
    const existing = sessionStorage.getItem(CLIENT_KEY) || ''
    if (/^[A-Za-z0-9._:-]{8,80}$/.test(existing)) return existing
    const id = crypto.randomUUID()
    sessionStorage.setItem(CLIENT_KEY, id)
    return id
  } catch {
    return 'anon-client'
  }
}

export async function reportOpenChatsToServer(chatIds: string[] = keepChatIdsFromUi()): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const csrf = getCsrfToken()
  if (csrf) headers['X-CSRF-Token'] = csrf
  const ids = chatIds.filter((v) => typeof v === 'string' && v.length >= 1 && v.length <= 80).slice(0, 50)
  await fetch('/api/chats/open', {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({ clientId: openChatsClientId(), chatIds: ids }),
  })
}

/** Start a lightweight heartbeat. Returns a disposer. */
export function startOpenChatsHeartbeat(): () => void {
  let stopped = false
  const tick = () => {
    if (stopped) return
    // Always send on an interval so the TTL is refreshed even when ids are unchanged.
    void reportOpenChatsToServer().catch(() => undefined)
  }
  tick()
  const interval = window.setInterval(tick, INTERVAL_MS)
  const onVis = () => {
    if (document.visibilityState === 'visible') tick()
  }
  window.addEventListener('focus', tick)
  document.addEventListener('visibilitychange', onVis)
  window.addEventListener('storage', tick)
  return () => {
    stopped = true
    window.clearInterval(interval)
    window.removeEventListener('focus', tick)
    document.removeEventListener('visibilitychange', onVis)
    window.removeEventListener('storage', tick)
  }
}
