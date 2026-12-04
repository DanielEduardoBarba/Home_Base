import { useCallback, useEffect, useRef, useState } from 'react'
import {
  finalTranscript,
  micErrorText,
  readAloudPref,
  repliesToSpeak,
  saveReadAloudPref,
  speakableText,
  speechRecognitionCtor,
  speechSynthesisAvailable,
  type SpeakCandidate,
} from '../lib/botVoice'

/** 1.26 (20): mic dictation into the chat draft + optional read-aloud of replies. */
export function useBotVoice(opts: { onTranscript: (text: string) => void; utterances: SpeakCandidate[] }) {
  const [micSupported, setMicSupported] = useState(false)
  const [ttsSupported, setTtsSupported] = useState(false)
  const [listening, setListening] = useState(false)
  const [micError, setMicError] = useState('')
  const [readAloud, setReadAloud] = useState(false)
  const recRef = useRef<ReturnType<typeof makeRec> | null>(null)
  const spokenRef = useRef<Set<string>>(new Set())
  const enabledAtRef = useRef(0)
  const onTranscriptRef = useRef(opts.onTranscript)
  onTranscriptRef.current = opts.onTranscript

  useEffect(() => {
    setMicSupported(!!speechRecognitionCtor())
    const tts = speechSynthesisAvailable()
    setTtsSupported(tts)
    if (tts && readAloudPref(window.localStorage)) {
      enabledAtRef.current = Date.now()
      setReadAloud(true)
    }
    return () => {
      recRef.current?.abort()
      if (speechSynthesisAvailable()) window.speechSynthesis.cancel()
    }
  }, [])

  const toggleMic = useCallback(() => {
    if (listening) {
      recRef.current?.stop()
      return
    }
    const rec = makeRec()
    if (!rec) return
    setMicError('')
    rec.onresult = (e) => {
      const text = finalTranscript(e)
      if (text) onTranscriptRef.current(text)
    }
    rec.onerror = (e) => setMicError(micErrorText(e.error))
    rec.onend = () => {
      setListening(false)
      recRef.current = null
    }
    recRef.current = rec
    try {
      rec.start()
      setListening(true)
    } catch {
      setMicError('Dictation could not start.')
    }
  }, [listening])

  const toggleReadAloud = useCallback(() => {
    setReadAloud((on) => {
      const next = !on
      saveReadAloudPref(window.localStorage, next)
      if (next) enabledAtRef.current = Date.now()
      else if (speechSynthesisAvailable()) window.speechSynthesis.cancel()
      return next
    })
  }, [])

  useEffect(() => {
    if (!readAloud || !ttsSupported) return
    for (const u of repliesToSpeak(opts.utterances, spokenRef.current, enabledAtRef.current)) {
      spokenRef.current.add(u.id)
      const text = speakableText(u.text)
      if (!text) continue
      const say = new window.SpeechSynthesisUtterance(u.botName ? `${u.botName}: ${text}` : text)
      window.speechSynthesis.speak(say)
    }
  }, [opts.utterances, readAloud, ttsSupported])

  return { micSupported, ttsSupported, listening, micError, toggleMic, readAloud, toggleReadAloud }
}

function makeRec() {
  const C = speechRecognitionCtor()
  if (!C) return null
  const rec = new C()
  rec.lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US'
  rec.continuous = false
  rec.interimResults = false
  return rec
}
