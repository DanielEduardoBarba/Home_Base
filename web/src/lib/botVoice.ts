/**
 * 1.26 (20) — in-app voice for bot chats, using only the browser's Web Speech
 * API (no paid keys, nothing leaves the browser that the browser doesn't
 * already send for its own speech service). Everything is feature-detected:
 * where the API is missing, the controls are simply not shown.
 */

export const READ_ALOUD_KEY = 'hb-bots-read-aloud'
export const MAX_SPOKEN_CHARS = 1200

type SpeechRecognitionCtor = new () => {
  lang: string
  continuous: boolean
  interimResults: boolean
  start(): void
  stop(): void
  abort(): void
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onerror: ((e: { error?: string }) => void) | null
  onend: (() => void) | null
}

/** The SpeechRecognition constructor (standard or webkit-prefixed), or null. */
export function speechRecognitionCtor(win: unknown = typeof window !== 'undefined' ? window : undefined): SpeechRecognitionCtor | null {
  const w = win as Record<string, unknown> | undefined
  if (!w) return null
  const C = w.SpeechRecognition || w.webkitSpeechRecognition
  return typeof C === 'function' ? (C as SpeechRecognitionCtor) : null
}

export function speechSynthesisAvailable(win: unknown = typeof window !== 'undefined' ? window : undefined): boolean {
  const w = win as Record<string, unknown> | undefined
  const s = w?.speechSynthesis as { speak?: unknown } | undefined
  return !!s && typeof s.speak === 'function' && typeof w?.SpeechSynthesisUtterance === 'function'
}

/** Add dictated text to the draft with exactly one space between them. */
export function appendTranscript(draft: string, transcript: string): string {
  const said = transcript.replace(/\s+/g, ' ').trim()
  if (!said) return draft
  if (!draft.trim()) return said
  return /\s$/.test(draft) ? `${draft}${said}` : `${draft} ${said}`
}

/** Collect final text from a recognition result event, from resultIndex on. */
export function finalTranscript(e: {
  resultIndex: number
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>
}): string {
  const out: string[] = []
  for (let i = e.resultIndex; i < e.results.length; i++) {
    const r = e.results[i]!
    if (r.isFinal && r[0]) out.push(r[0].transcript)
  }
  return out.join(' ').trim()
}

/** Plain words to read aloud: no code blocks, markdown marks or raw URLs. */
export function speakableText(markdown: string, max = MAX_SPOKEN_CHARS): string {
  let t = String(markdown || '')
  t = t.replace(/```[\s\S]*?(```|$)/g, ' (code omitted) ')
  t = t.replace(/`([^`]*)`/g, '$1')
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  t = t.replace(/https?:\/\/\S+/g, 'a link')
  t = t.replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
  t = t.replace(/[*_~|]+/g, '')
  t = t.replace(/\s+/g, ' ').trim()
  if (t.length > max) t = `${t.slice(0, max).replace(/\s+\S*$/, '')}… (the rest is in the chat)`
  return t
}

export type SpeakCandidate = { id: string; kind: string; text: string; at?: number; streaming?: boolean; botName?: string }

/**
 * Bot replies that finished after read-aloud was turned on and were not
 * spoken yet, oldest first. History loaded later never gets read out.
 */
export function repliesToSpeak(utterances: SpeakCandidate[], spoken: Set<string>, enabledAt: number): SpeakCandidate[] {
  return utterances.filter(
    (u) =>
      (u.kind === 'bot' || u.kind === 'teammate') &&
      !u.streaming &&
      !spoken.has(u.id) &&
      typeof u.at === 'number' &&
      u.at >= enabledAt &&
      !!u.text.trim(),
  )
}

export function readAloudPref(storage: Pick<Storage, 'getItem'> | undefined): boolean {
  try {
    return storage?.getItem(READ_ALOUD_KEY) === '1'
  } catch {
    return false
  }
}

export function saveReadAloudPref(storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined, on: boolean): void {
  try {
    if (on) storage?.setItem(READ_ALOUD_KEY, '1')
    else storage?.removeItem(READ_ALOUD_KEY)
  } catch {
    /* private mode: the toggle still works for this page */
  }
}

export function micErrorText(code: string | undefined): string {
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'Microphone access was blocked — allow it in the browser to dictate.'
  if (code === 'no-speech') return 'Didn’t catch anything — tap the mic and try again.'
  if (code === 'audio-capture') return 'No microphone found.'
  if (code === 'network') return 'Speech recognition needs a connection.'
  return code && code !== 'aborted' ? `Dictation stopped (${code}).` : ''
}
