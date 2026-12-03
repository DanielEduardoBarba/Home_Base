'use client'

import { useEffect, useState } from 'react'
import { formaReadyCached, previewModel } from '../lib/formaApi'

/** Next to a model path in chat: sends the file to Forma and shows the rendered preview inline. */
export function FormaChatButton({ projectId, path }: { projectId: string; path: string }) {
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [url, setUrl] = useState('')
  const [err, setErr] = useState('')

  useEffect(() => {
    let live = true
    void formaReadyCached().then((r) => live && setReady(r))
    return () => {
      live = false
    }
  }, [])

  if (!ready || !projectId) return null

  async function go() {
    setBusy(true)
    setErr('')
    try {
      const r = await previewModel(projectId, path)
      setUrl(r.url)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <span className="inline-flex flex-col align-top gap-1 ml-1.5">
      <button
        type="button"
        className="hb-btn hb-btn-ghost text-[11px] !min-h-7 !px-2"
        disabled={busy}
        onClick={() => void go()}
      >
        {busy ? 'Rendering…' : url ? 'Re-render in Forma' : 'View in Forma'}
      </button>
      {err && (
        <span className="text-danger text-[11px] max-w-[18rem] whitespace-normal" role="alert">
          {err}
        </span>
      )}
      {url && <img src={url} alt={`Forma preview of ${path}`} className="rounded-lg border border-line max-w-[18rem] h-auto" />}
    </span>
  )
}
