import type {
  BotChatParticipant,
  BotChatUtterance,
  BotStep,
  BotWireMsg,
} from './botChatTypes'
import { isBotAnswerRole } from './botChatStore'

/** Match `**Name:**` headers from the older single-model group format. */
const BOT_HEADER_RE = /^\*\*(.+?):?\*\*\s*/gm

/** Teammate / follow-up deliveries start with one bracketed routing line. */
const ROUTING_LINE_RE = /^\[[^\]\n]*\]\n?/

function matchParticipant(
  name: string,
  participants: BotChatParticipant[],
): BotChatParticipant | undefined {
  const needle = name.trim().toLowerCase()
  if (!needle) return undefined
  return (
    participants.find((p) => p.name.trim().toLowerCase() === needle) ||
    participants.find((p) => needle.startsWith(p.name.trim().toLowerCase())) ||
    participants.find((p) => p.name.trim().toLowerCase().startsWith(needle))
  )
}

/** A bot that has nothing to add answers with a bare `[[pass]]`. */
function isPassText(text: string): boolean {
  const t = String(text || '').trim()
  return !!t && t.length <= 24 && /^[\s*_`"'.]*\[\[?\s*pass\s*\]?\]?[\s*_`"'.]*$/i.test(t)
}

function snippet(text: string, max = 120): string {
  const t = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/**
 * Split a legacy group reply (one model voicing several bots with
 * `**Name:**` headers) into one card per speaker. New team rooms never need
 * this — every bot writes its own message — but older history still renders.
 */
export function splitGroupBotUtterances(
  msg: BotWireMsg,
  participants: BotChatParticipant[],
  carry?: BotChatParticipant,
): BotChatUtterance[] {
  const text = String(msg.text || '')
  if (!text.trim()) return []
  const speaker = (who: BotChatParticipant | undefined) =>
    who ? { botName: who.name, botId: who.id, color: who.color } : {}

  const headers: { name: string; index: number; end: number }[] = []
  BOT_HEADER_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = BOT_HEADER_RE.exec(text)) !== null) {
    headers.push({
      name: String(m[1] || '').trim(),
      index: m.index,
      end: m.index + m[0].length,
    })
  }

  if (!headers.length) {
    return [
      {
        id: msg.id,
        kind: 'bot',
        text: text.trimEnd(),
        at: msg.at,
        streaming: msg.streaming,
        replyTargetId: msg.id,
        ...speaker(carry),
      },
    ]
  }

  const out: BotChatUtterance[] = []
  if (headers[0]!.index > 0) {
    const lead = text.slice(0, headers[0]!.index).trim()
    if (lead) {
      out.push({
        id: `${msg.id}:lead`,
        kind: 'bot',
        text: lead,
        at: msg.at,
        streaming: false,
        replyTargetId: msg.id,
        ...speaker(carry),
      })
    }
  }

  for (let i = 0; i < headers.length; i++) {
    const h = headers[i]!
    const next = headers[i + 1]
    const body = text.slice(h.end, next ? next.index : text.length).trim()
    if (!body && !msg.streaming) continue
    const who = matchParticipant(h.name, participants)
    out.push({
      id: `${msg.id}:${i}:${who?.id || h.name}`,
      kind: 'bot',
      text: body,
      at: msg.at,
      streaming: !!msg.streaming && i === headers.length - 1,
      botName: who?.name || h.name,
      botId: who?.id,
      color: who?.color,
      replyTargetId: msg.id,
    })
  }
  return out
}

export type ProjectBotChatOpts = {
  participants?: BotChatParticipant[]
  group?: boolean
  /** The server says a run is live on this chat right now. */
  running?: boolean
}

/**
 * Turn the Bots wire into what a person reads: operator bubbles, one message
 * per bot turn with its activity trail folded in, teammate hand-offs, and the
 * occasional system line. Raw tool chatter never becomes its own card.
 *
 * One-to-one chats: everything a bot does between two operator messages
 * (narration, tool steps, more narration, the answer) folds into a single
 * message whose text is the latest thing it said. A double-check pass that
 * confirms the answer is folded into that same message ("double-checked");
 * one that had to fix something speaks for itself.
 * Team rooms: each bot already owns its message; they are shown as-is.
 */
export function projectBotChatMessages(
  messages: BotWireMsg[],
  opts?: ProjectBotChatOpts,
): BotChatUtterance[] {
  const participants = opts?.participants || []
  const group = !!opts?.group
  const running = !!opts?.running
  const solo = participants[0]
  const out: BotChatUtterance[] = []
  const byId = new Map<string, BotWireMsg>()
  for (const m of messages) if (m?.id) byId.set(m.id, m)

  let legacySpeaker: BotChatParticipant | undefined
  /** One-to-one: the bot message currently being folded into. */
  let turn: BotChatUtterance | null = null
  let turnReason: string | undefined
  /** Index in `out` where the newest turn's bot output begins. */
  let turnStart = 0
  /** One-to-one: an open double-check pass and the answer it is checking. */
  let verify: { row: BotWireMsg; target?: BotChatUtterance; from: number } | null = null
  /** The live double-check is shown on the answer it checks, not as a new card. */
  let liveFolded = false

  const whoWrote = (m: BotWireMsg): string => {
    if (m.role === 'user') return m.fromBot?.name || 'You'
    return m.bot?.name || solo?.name || 'Bot'
  }
  const replyRef = (id?: string): BotChatUtterance['replyTo'] => {
    if (!id) return undefined
    const target = byId.get(id)
    if (!target) return undefined
    return { id, who: whoWrote(target), text: snippet(String(target.text || '')) }
  }
  const colorFor = (botId?: string) =>
    botId ? participants.find((p) => p.id === botId)?.color : undefined

  const openTurn = (m: BotWireMsg): BotChatUtterance => {
    if (turn) return turn
    turn = {
      id: `turn:${m.id}`,
      kind: 'bot',
      text: '',
      at: m.at,
      startedAt: m.at,
      botName: solo?.name,
      botId: solo?.id,
      color: solo?.color,
      steps: [],
      status: 'done',
      reason: turnReason,
      replyTargetId: m.id,
    }
    out.push(turn)
    return turn
  }
  /** What the bot said before doing more work is narration, not the answer. */
  const demoteText = (t: BotChatUtterance, key: string) => {
    const said = t.text.trim()
    if (!said) return
    t.steps!.push({ id: `said:${key}`, kind: 'note', label: snippet(said, 200), status: 'done' })
    t.text = ''
  }

  /**
   * Settle the open double-check: a check that confirmed the answer becomes a
   * mark on that answer (plus its steps in the trail); anything else — a fix,
   * a stopped or failed check, old history without an outcome — stays visible
   * as its own message so nothing is ever shown as verified that was not.
   */
  const closeVerify = (last: boolean) => {
    const v = verify
    verify = null
    if (!v) return
    let at = -1
    for (let i = v.from; i < out.length; i++) {
      if (out[i]!.kind === 'bot') {
        at = i
        break
      }
    }
    const check = at >= 0 ? out[at]! : undefined
    const drop = () => {
      if (at >= 0) out.splice(at, 1)
      turn = null
    }
    const said = check?.text.trim() || ''
    if (check && !check.streaming && isPassText(said)) {
      drop()
      return
    }
    const target = v.target
    if (!target) return
    const outcome = v.row.turn?.status
    const steps = check?.steps || []
    const edited = steps.some((s) => s.kind === 'edit')

    if (last && running && !outcome) {
      // Still checking. A check that starts changing things is a correction in
      // the making — let it speak; otherwise show it on the answer itself.
      if (edited) return
      drop()
      target.steps = [...(target.steps || []), ...steps]
      target.status = 'working'
      target.phase = 'double-checking'
      target.streaming = false
      liveFolded = true
      return
    }
    if (outcome === 'done' && v.row.turn?.verified) {
      drop()
      target.steps = [
        ...(target.steps || []),
        ...steps,
        ...(said
          ? [{ id: `checked:${v.row.id}`, kind: 'note' as const, label: snippet(said, 200), status: 'done' as const }]
          : []),
      ]
      target.verified = true
      return
    }
    // Said nothing (stopped early): keep what it did, claim nothing.
    if (check && !said) {
      drop()
      target.steps = [...(target.steps || []), ...steps]
    }
  }

  for (const msg of messages) {
    if (!msg) continue

    if (msg.role === 'step') {
      if (group || !msg.step) continue
      const t = openTurn(msg)
      demoteText(t, msg.id)
      t.steps!.push(msg.step)
      t.streaming = false
      continue
    }

    if (msg.role === 'user') {
      closeVerify(false)
      turn = null
      turnReason = undefined
      // The double-check pass is the bot talking to itself — never shown as a prompt.
      if (msg.note === 'verify') {
        let target: BotChatUtterance | undefined
        if (!group) {
          for (let i = out.length - 1; i >= turnStart; i--) {
            if (out[i]!.kind === 'bot') {
              target = out[i]
              break
            }
          }
        }
        verify = { row: msg, target, from: out.length }
        turnReason = 'verify'
        turnStart = out.length
        continue
      }
      const raw = String(msg.text || '')
      if (msg.note === 'followup') {
        turnReason = 'followup'
        out.push({
          id: msg.id,
          kind: 'note',
          noteKind: 'info',
          text: `Scheduled follow-up: ${snippet(raw.replace(ROUTING_LINE_RE, ''), 240)}`,
          at: msg.at,
        })
        turnStart = out.length
        continue
      }
      if (msg.fromBot) {
        const text = raw.replace(ROUTING_LINE_RE, '').trim()
        out.push({
          id: msg.id,
          kind: 'teammate',
          text,
          at: msg.at,
          botId: msg.fromBot.id,
          botName: msg.fromBot.name,
          color: colorFor(msg.fromBot.id),
          reason: msg.note === 'dm-reply' ? 'reply' : 'handoff',
          replyTargetId: msg.id,
        })
        turnStart = out.length
        continue
      }
      const text = raw.trim()
      const files = msg.files?.length
        ? msg.files
        : msg.uploadFiles?.length
          ? msg.uploadFiles.map((f) => ({ name: f.name, size: f.size, mimeType: f.mimeType }))
          : undefined
      if (!text && !msg.images?.length && !files?.length) continue
      turnStart = out.length + 1
      out.push({
        id: msg.id,
        kind: 'human',
        text: text || (msg.images?.length ? '(image)' : files?.length ? '(file)' : ''),
        ...(files?.length ? { files } : {}),
        at: msg.at,
        sourceLabel: msg.source === 'mcp' ? msg.sourceLabel || 'MCP' : msg.sourceLabel || undefined,
        images: msg.images?.length ? msg.images : undefined,
        delivery: msg.failed ? 'failed' : msg.pending ? 'sending' : 'sent',
        replyTo: replyRef(msg.replyTo),
        replyTargetId: msg.id,
      })
      continue
    }

    if (msg.role === 'system') {
      turn = null
      // Engine notes ("Paused here…") are worth showing; other system rows are not.
      if (!msg.note || !String(msg.text || '').trim()) continue
      out.push({
        id: msg.id,
        kind: 'note',
        noteKind: msg.note === 'error' ? 'error' : 'info',
        text: String(msg.text),
        at: msg.at,
      })
      continue
    }

    if (!isBotAnswerRole(msg.role)) continue

    // Team room: this bot owns this message.
    if (msg.bot) {
      turn = null
      const who = participants.find((p) => p.id === msg.bot!.id)
      const live = running && msg.turn?.status === 'working'
      out.push({
        id: msg.id,
        kind: 'bot',
        text: String(msg.text || ''),
        at: msg.at,
        botId: msg.bot.id,
        botName: who?.name || msg.bot.name,
        color: who?.color,
        steps: msg.steps || [],
        // A card still marked working while nothing runs was cut off (restart).
        status: msg.turn?.status === 'working' && !live ? 'interrupted' : msg.turn?.status || 'done',
        phase: live ? msg.turn?.phase : undefined,
        streaming: live,
        reason: msg.turn?.reason,
        verified: msg.turn?.verified || undefined,
        startedAt: msg.turn?.startedAt,
        endedAt: msg.turn?.endedAt,
        noteKind: msg.note === 'error' ? 'error' : undefined,
        replyTargetId: msg.id,
        ...(msg.shares?.length ? { shares: msg.shares } : {}),
      })
      continue
    }

    if (group && participants.length >= 2) {
      turn = null
      const parts = splitGroupBotUtterances(msg, participants, legacySpeaker)
      out.push(...parts)
      for (let i = parts.length - 1; i >= 0; i--) {
        const who = participants.find((p) => p.id === parts[i]!.botId)
        if (who) {
          legacySpeaker = who
          break
        }
      }
      continue
    }

    // One-to-one: fold into the bot's message for this turn.
    const text = String(msg.text || '')
    const hasShares = !!msg.shares?.length
    if (!text.trim() && !msg.streaming && !hasShares) continue
    const t = openTurn(msg)
    demoteText(t, msg.id)
    t.text = text
    t.streaming = !!msg.streaming
    t.endedAt = msg.at
    t.replyTargetId = msg.id
    if (hasShares) t.shares = msg.shares
  }
  closeVerify(true)

  // One-to-one: while the server says a run is going, the current turn is live.
  // If the bot has not produced anything yet, show it thinking so the operator
  // always sees that their message was picked up.
  if (!group && running && solo && !liveFolded) {
    let live: BotChatUtterance | undefined
    for (let i = out.length - 1; i >= turnStart; i--) {
      if (out[i]!.kind === 'bot') {
        live = out[i]
        break
      }
    }
    if (!live) {
      live = {
        id: 'live-turn',
        kind: 'bot',
        text: '',
        botName: solo.name,
        botId: solo.id,
        color: solo.color,
        steps: [],
        reason: turnReason,
      }
      out.push(live)
    }
    const steps: BotStep[] = live.steps || []
    const writing = !!live.streaming && !!live.text.trim()
    live.status = 'working'
    live.phase = writing
      ? 'writing'
      : live.reason === 'verify'
        ? 'double-checking'
        : steps.some((s) => s.status === 'running')
          ? 'working'
          : 'thinking'
    live.streaming = true
  }

  return out
}
