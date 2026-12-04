'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, wsUrl } from '../lib/api'
import type { BotBrowserStatus } from '../lib/types'
import { connectWithReconnect, type WsReconnectHandle } from '../lib/wsReconnect'

export type BrowserFocus = {
  editable?: boolean
  tag?: string
  role?: string
  type?: string
  name?: string
}

/**
 * The bots' shared virtual browser, from the operator's side: live frames to
 * watch, who is driving, and the controls to take over and hand back.
 *
 * It is one isolated Chrome on a virtual display — never the operator's own
 * browser — that every bot drives in turn. Frames only stream while `watching`
 * is on, so an idle Bots tab costs nothing.
 */
export function useSharedBrowser(watching: boolean) {
  const [status, setStatus] = useState<BotBrowserStatus>({ running: false })
  const [frameUrl, setFrameUrl] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const frameBlobRef = useRef<string | null>(null)
  const handleRef = useRef<WsReconnectHandle | null>(null)

  const refresh = useCallback(async () => {
    try {
      const st = (await api.browserStatus()) as BotBrowserStatus
      setStatus(st)
      return st
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return null
    }
  }, [])

  // Cheap status poll: is it running, who drives, does a bot need the human.
  useEffect(() => {
    let cancelled = false
    const tick = () => {
      void api
        .browserStatus()
        .then((st) => {
          if (!cancelled) setStatus(st as BotBrowserStatus)
        })
        .catch(() => undefined)
    }
    tick()
    const t = window.setInterval(tick, watching ? 3000 : 6000)
    return () => {
      cancelled = true
      window.clearInterval(t)
    }
  }, [watching])

  // Live frames only while someone is actually looking.
  useEffect(() => {
    if (!watching || !status.running) {
      handleRef.current?.dispose()
      handleRef.current = null
      if (frameBlobRef.current) {
        URL.revokeObjectURL(frameBlobRef.current)
        frameBlobRef.current = null
      }
      setFrameUrl(null)
      return
    }
    const handle = connectWithReconnect({
      url: () => wsUrl('/ws/browser'),
      onMessage: (ev) => {
        if (typeof ev.data !== 'string') return
        let msg: Record<string, unknown>
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>
        } catch {
          return
        }
        const type = String(msg.type || '')
        if (type === 'hello' || type === 'status') {
          setStatus((prev) => ({
            ...prev,
            running: Boolean(msg.running ?? prev.running),
            url: (msg.url as string | null | undefined) ?? prev.url,
            controller: (msg.controller as BotBrowserStatus['controller']) ?? prev.controller,
            displayMode: (msg.displayMode as BotBrowserStatus['displayMode']) ?? prev.displayMode,
            display: (msg.display as string | null | undefined) ?? prev.display,
            driver:
              msg.driver === undefined ? prev.driver : (msg.driver as BotBrowserStatus['driver']),
            askPending:
              msg.askPending === undefined
                ? prev.askPending
                : (msg.askPending as BotBrowserStatus['askPending']),
            viewport: (msg.viewport as BotBrowserStatus['viewport']) ?? prev.viewport,
          }))
          return
        }
        if (type === 'frame' && typeof msg.data === 'string') {
          try {
            const bin = atob(msg.data)
            const bytes = new Uint8Array(bin.length)
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
            const next = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
            if (frameBlobRef.current) URL.revokeObjectURL(frameBlobRef.current)
            frameBlobRef.current = next
            setFrameUrl(next)
            if (msg.url) setStatus((prev) => ({ ...prev, url: String(msg.url) }))
          } catch {
            /* ignore a bad frame */
          }
        }
      },
    })
    handleRef.current = handle
    return () => {
      handle.dispose()
      if (handleRef.current === handle) handleRef.current = null
    }
  }, [watching, status.running])

  useEffect(
    () => () => {
      if (frameBlobRef.current) URL.revokeObjectURL(frameBlobRef.current)
    },
    [],
  )

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    setBusy(true)
    try {
      const out = await fn()
      setError('')
      return out
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      return null
    } finally {
      setBusy(false)
    }
  }, [])

  const open = useCallback(
    async (url?: string) => {
      const st = await run(() => api.browserOpen(url))
      if (st) setStatus(st)
      return !!st
    },
    [run],
  )

  const close = useCallback(async () => {
    const st = await run(() => api.browserClose())
    if (st) setStatus(st)
  }, [run])

  const takeControl = useCallback(async () => {
    const st = await run(() => api.browserTakeControl())
    if (st) setStatus((prev) => ({ ...prev, ...(st as BotBrowserStatus) }))
    return !!st
  }, [run])

  const releaseControl = useCallback(async () => {
    const st = await run(() => api.browserReleaseControl())
    if (st) setStatus((prev) => ({ ...prev, ...(st as BotBrowserStatus) }))
    return !!st
  }, [run])

  /** Click at a normalized point; resolves with what got focus (to offer typing). */
  const click = useCallback(
    async (x: number, y: number): Promise<BrowserFocus | null> => {
      const res = (await run(() => api.browserInput({ action: 'click', x, y }))) as {
        focus?: BrowserFocus
        openTypeOverlay?: boolean
      } | null
      if (!res) return null
      return res.focus || (res.openTypeOverlay ? { editable: true } : {})
    },
    [run],
  )

  const scroll = useCallback((x: number | undefined, y: number | undefined, dx: number, dy: number) => {
    void api
      .browserInput({ action: 'scroll', x, y, deltaX: dx, deltaY: dy })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [])

  const type = useCallback(
    async (text: string, pressEnter: boolean) => {
      const res = await run(() => api.browserInput({ action: 'type', text, pressEnter }))
      return !!res
    },
    [run],
  )

  const key = useCallback(
    async (name: string) => {
      const res = await run(() => api.browserInput({ action: 'key', key: name }))
      return !!res
    },
    [run],
  )

  const human = status.controller === 'human' || Boolean(status.askPending)

  return {
    status,
    frameUrl,
    busy,
    error,
    setError,
    /** The operator is driving (took control, or a bot handed over). */
    human,
    refresh,
    open,
    close,
    takeControl,
    releaseControl,
    click,
    scroll,
    type,
    key,
  }
}

export type SharedBrowser = ReturnType<typeof useSharedBrowser>
