'use client'

import {
  forwardRef,
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { applyMention, mentionOptions, mentionQueryAt } from '../../lib/botMentions'
import type { BotChatParticipant } from '../../lib/botChatTypes'
import { BotPresenceBlob } from './BotPresenceBlob'

export type BotChatComposerHandle = {
  getText: () => string
  setText: (text: string) => void
  focus: () => void
}

type Props = {
  seed: string
  seedKey: string
  group: boolean
  participants: BotChatParticipant[]
  byId: Map<string, BotChatParticipant>
  replyOpen: boolean
  placeholder: string
  ariaLabel: string
  onDraft: (text: string) => void
  onHasText: (has: boolean) => void
  onPersist: () => void
  onSend: () => void
  onCancelReply: () => void
  onPasteFiles: (files: File[]) => void
  isAttachment: (name: string) => boolean
  mentionsHost: HTMLElement | null
}

export const BotChatComposer = memo(
  forwardRef<BotChatComposerHandle, Props>(function BotChatComposer(
  {
    seed,
    seedKey,
    group,
    participants,
    byId,
    replyOpen,
    placeholder,
    ariaLabel,
    onDraft,
    onHasText,
    onPersist,
    onSend,
    onCancelReply,
    onPasteFiles,
    isAttachment,
    mentionsHost,
  },
  ref,
) {
  const [text, setText] = useState(seed)
  const [caret, setCaret] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionDismissed, setMentionDismissed] = useState('')
  const textRef = useRef(text)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const sizedLengthRef = useRef(0)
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
    setCaret(seed.length)
    setMentionDismissed('')
    hadText.current = !!seed.trim()
  }, [seed, seedKey])

  useImperativeHandle(ref, () => ({
    getText: () => textRef.current,
    setText: (next: string) => {
      textRef.current = next
      setText(next)
      noteText(next)
    },
    focus: () => inputRef.current?.focus(),
  }))

  const mention = useMemo(() => {
    if (!group || participants.length < 2) return null
    const q = mentionQueryAt(text, caret)
    if (!q) return null
    const options = mentionOptions(q.query, participants, { everyone: true })
    if (!options.length) return null
    return { ...q, options }
  }, [group, participants, text, caret])
  const mentionOpen = !!mention && mentionDismissed !== `${mention.start}:${mention.query}`
  const mentionsId = useId()
  const activeMention = mentionOpen ? `${mentionsId}-${mentionIndex}` : undefined

  useEffect(() => {
    setMentionIndex(0)
  }, [mention?.query, mention?.start])

  useLayoutEffect(() => {
    if (activeMention) document.getElementById(activeMention)?.scrollIntoView({ block: 'nearest' })
  }, [activeMention])

  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el) return
    const shrank = text.length <= sizedLengthRef.current
    sizedLengthRef.current = text.length
    if (shrank) el.style.height = 'auto'
    else if (el.scrollHeight <= el.clientHeight) return
    const next = Math.min(Math.max(el.scrollHeight, 45), 168)
    el.style.height = `${next}px`
  }, [text])

  const pickMention = (insert: string) => {
    if (!mention) return
    const next = applyMention(text, caret, mention.start, insert)
    textRef.current = next.text
    setText(next.text)
    setCaret(next.caret)
    noteText(next.text)
    window.requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
    })
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionOpen && mention) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const n = mention.options.length
        setMentionIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickMention(mention.options[Math.min(mentionIndex, mention.options.length - 1)]!.insert)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setMentionDismissed(`${mention.start}:${mention.query}`)
        return
      }
    }
    if (e.key === 'Escape' && replyOpen) {
      e.preventDefault()
      onCancelReply()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      onSend()
    }
  }

  const mentionList =
    mentionOpen && mention ? (
        <ul id={mentionsId} className="hb-botchat-mentions" role="listbox" aria-label="Mention a bot">
          {mention.options.map((o, i) => (
            <li key={o.key} id={`${mentionsId}-${i}`} role="option" aria-selected={i === mentionIndex}>
              <button
                type="button"
                tabIndex={-1}
                className={i === mentionIndex ? 'is-active' : undefined}
                onMouseDown={(e) => {
                  e.preventDefault()
                  pickMention(o.insert)
                }}
              >
                {o.botId ? (
                  <BotPresenceBlob
                    id={o.botId}
                    color={o.color || '#64748b'}
                    form={byId.get(o.botId)?.form}
                    size={20}
                  />
                ) : (
                  <span className="hb-botchat-mentions-all" aria-hidden>
                    @
                  </span>
                )}
                <span>{o.label}</span>
                {o.hint ? <em>{o.hint}</em> : null}
              </button>
            </li>
          ))}
        </ul>
    ) : null

  return (
    <>
      {mentionsHost && mentionList ? createPortal(mentionList, mentionsHost) : null}
      <textarea
        ref={inputRef}
        className="hb-botchat-input"
        rows={1}
        value={text}
        aria-label={ariaLabel}
        aria-autocomplete={group ? 'list' : undefined}
        aria-controls={mentionOpen ? mentionsId : undefined}
        aria-activedescendant={activeMention}
        placeholder={placeholder}
        onChange={(e) => {
          const next = e.target.value
          textRef.current = next
          setText(next)
          setCaret(e.target.selectionStart ?? next.length)
          setMentionDismissed('')
          noteText(next)
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
        onKeyDown={onKeyDown}
        onBlur={onPersist}
        onPaste={(e: ClipboardEvent<HTMLTextAreaElement>) => {
          const files = Array.from(e.clipboardData?.files || []).filter(
            (f) => f.type.startsWith('image/') || (!group && isAttachment(f.name)),
          )
          if (files.length) {
            e.preventDefault()
            onPasteFiles(files)
          }
        }}
      />
    </>
  )
  }),
)
