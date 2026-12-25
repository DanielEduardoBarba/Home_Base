'use client'

import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react'

export type ChatComposerHandle = {
  getText: () => string
  setText: (text: string) => void
  focus: () => void
  textarea: () => HTMLTextAreaElement | null
}

type Props = {
  seed: string
  seedKey: string
  sudo: boolean
  placeholder: string
  className: string
  onDraft: (text: string) => void
  onHasText: (has: boolean) => void
  onPersist: () => void
  onMention: (value: string, caret: number) => void
  onEditingCleared: () => void
  editingLast: boolean
  mentionOpen: boolean
  onEnter: () => void
  onPasteImages: (files: File[]) => void
}

export const ChatComposerField = memo(
  forwardRef<ChatComposerHandle, Props>(function ChatComposerField(
    {
      seed,
      seedKey,
      sudo,
      placeholder,
      className,
      onDraft,
      onHasText,
      onPersist,
      onMention,
      onEditingCleared,
      editingLast,
      mentionOpen,
      onEnter,
      onPasteImages,
    },
    ref,
  ) {
    const [text, setText] = useState(seed)
    const textRef = useRef(text)
    const areaRef = useRef<HTMLTextAreaElement>(null)
    const seenSeed = useRef(`${seedKey}\0${seed}`)
    const hadText = useRef(!!seed.trim())
    textRef.current = text

    const noteText = (next: string) => {
      onDraft(next)
      const has = !!next.trim()
      if (hadText.current === has) return
      hadText.current = has
      onHasText(has)
    }

    useEffect(() => {
      const key = `${seedKey}\0${seed}`
      if (key === seenSeed.current) return
      seenSeed.current = key
      textRef.current = seed
      setText(seed)
      hadText.current = !!seed.trim()
    }, [seed, seedKey])

    useImperativeHandle(ref, () => ({
      getText: () => textRef.current,
      setText: (next: string) => {
        textRef.current = next
        setText(next)
        noteText(next)
      },
      focus: () => areaRef.current?.focus(),
      textarea: () => areaRef.current,
    }))

    const change = (value: string, caret: number) => {
      textRef.current = value
      setText(value)
      noteText(value)
      if (editingLast && !value.trim()) onEditingCleared()
      if (!sudo && (mentionOpen || value.includes('@'))) onMention(value, caret)
    }

    if (sudo) {
      return (
        <input
          type="password"
          value={text}
          onChange={(e) => change(e.target.value, e.target.value.length)}
          placeholder={placeholder}
          className={className}
          enterKeyHint="send"
          autoComplete="current-password"
          autoFocus
          onFocus={() => {
            window.scrollTo(0, 0)
            requestAnimationFrame(() => window.scrollTo(0, 0))
          }}
          onBlur={onPersist}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              onEnter()
            }
          }}
        />
      )
    }

    return (
      <textarea
        ref={areaRef}
        aria-label="Message"
        value={text}
        onChange={(e) => change(e.target.value, e.target.selectionStart ?? e.target.value.length)}
        onSelect={(e) => {
          const t = e.currentTarget
          if (mentionOpen || t.value.includes('@')) {
            onMention(t.value, t.selectionStart ?? t.value.length)
          }
        }}
        rows={1}
        placeholder={placeholder}
        className={className}
        enterKeyHint="send"
        autoComplete="off"
        onFocus={() => {
          window.scrollTo(0, 0)
          requestAnimationFrame(() => window.scrollTo(0, 0))
        }}
        onBlur={onPersist}
        onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
          const files = [...e.clipboardData.items]
            .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
            .map((it) => it.getAsFile())
            .filter((f): f is File => !!f)
          if (files.length) {
            e.preventDefault()
            onPasteImages(files)
          }
        }}
        onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
          if (
            mentionOpen &&
            (e.key === 'Enter' || e.key === 'Tab' || e.key === 'ArrowUp' || e.key === 'ArrowDown')
          ) {
            return
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            onEnter()
          }
        }}
      />
    )
  }),
)
