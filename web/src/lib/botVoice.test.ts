import { describe, expect, test } from 'bun:test'
import {
  appendTranscript,
  finalTranscript,
  micErrorText,
  readAloudPref,
  repliesToSpeak,
  saveReadAloudPref,
  speakableText,
  speechRecognitionCtor,
  speechSynthesisAvailable,
  READ_ALOUD_KEY,
} from './botVoice'

describe('botVoice feature detection', () => {
  test('finds standard or webkit SpeechRecognition, else null', () => {
    class R {}
    expect(speechRecognitionCtor({ SpeechRecognition: R })).toBe(R as never)
    expect(speechRecognitionCtor({ webkitSpeechRecognition: R })).toBe(R as never)
    expect(speechRecognitionCtor({})).toBeNull()
    expect(speechRecognitionCtor(undefined)).toBeNull()
  })
  test('speech synthesis needs both speak() and the utterance constructor', () => {
    expect(speechSynthesisAvailable({ speechSynthesis: { speak() {} }, SpeechSynthesisUtterance: class {} })).toBe(true)
    expect(speechSynthesisAvailable({ speechSynthesis: { speak() {} } })).toBe(false)
    expect(speechSynthesisAvailable({})).toBe(false)
  })
})

describe('dictation', () => {
  test('appends with one space and ignores silence', () => {
    expect(appendTranscript('', ' hello  there ')).toBe('hello there')
    expect(appendTranscript('Fix', 'the build')).toBe('Fix the build')
    expect(appendTranscript('Fix ', 'it')).toBe('Fix it')
    expect(appendTranscript('Fix', '   ')).toBe('Fix')
  })
  test('collects only final results from resultIndex', () => {
    const res = (t: string, isFinal: boolean) => Object.assign([{ transcript: t }], { isFinal })
    expect(finalTranscript({ resultIndex: 1, results: [res('old', true), res('ship it', true), res('maybe', false)] })).toBe('ship it')
  })
  test('plain error messages; aborted is silent', () => {
    expect(micErrorText('not-allowed')).toContain('blocked')
    expect(micErrorText('aborted')).toBe('')
    expect(micErrorText(undefined)).toBe('')
  })
})

describe('read-aloud', () => {
  test('speakable text drops code, links and markdown marks, and clips long replies', () => {
    const t = speakableText('## Done\n- **Fixed** `parser`\n```ts\nconst x = 1\n```\nSee [the PR](https://x.y/1) or https://a.b/c')
    expect(t).toBe('Done Fixed parser (code omitted) See the PR or a link')
    const long = speakableText('word '.repeat(500), 50)
    expect(long.length).toBeLessThan(90)
    expect(long).toContain('the rest is in the chat')
  })
  test('only finished bot replies after it was turned on, each once', () => {
    const us = [
      { id: 'a', kind: 'bot', text: 'old', at: 5 },
      { id: 'b', kind: 'human', text: 'me', at: 20 },
      { id: 'c', kind: 'bot', text: 'typing', at: 21, streaming: true },
      { id: 'd', kind: 'teammate', text: 'new', at: 22 },
      { id: 'e', kind: 'bot', text: '  ', at: 23 },
    ]
    const spoken = new Set<string>()
    expect(repliesToSpeak(us, spoken, 10).map((u) => u.id)).toEqual(['d'])
    spoken.add('d')
    expect(repliesToSpeak(us, spoken, 10)).toEqual([])
  })
  test('preference is stored in localStorage and survives storage errors', () => {
    const m = new Map<string, string>()
    const st = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }
    expect(readAloudPref(st)).toBe(false)
    saveReadAloudPref(st, true)
    expect(m.get(READ_ALOUD_KEY)).toBe('1')
    expect(readAloudPref(st)).toBe(true)
    saveReadAloudPref(st, false)
    expect(readAloudPref(st)).toBe(false)
    const bad = { getItem: () => { throw new Error('x') }, setItem: () => { throw new Error('x') }, removeItem: () => { throw new Error('x') } }
    expect(readAloudPref(bad)).toBe(false)
    expect(() => saveReadAloudPref(bad, true)).not.toThrow()
  })
})
