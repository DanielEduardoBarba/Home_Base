import { describe, expect, test } from 'bun:test'
import type { BotStep, BotWireMsg } from './botChatTypes'
import { projectBotChatMessages, splitGroupBotUtterances } from './projectBotChatMessages'

const bots = [
  { id: '1', name: 'Atlas', color: '#2F6FED' },
  { id: '2', name: 'Nova', color: '#0D9488' },
]

function msg(partial: Partial<BotWireMsg> & { id: string; role: BotWireMsg['role'] }): BotWireMsg {
  return { at: 1, ...partial }
}

function step(id: string, label: string, status: BotStep['status'] = 'done'): BotWireMsg {
  return msg({ id, role: 'step', text: '', step: { id, kind: 'shell', label, status } })
}

describe('projectBotChatMessages — one-to-one chats', () => {
  test('keeps human + assistant, hides tool/thinking/file/todo/mode_prompt', () => {
    const projected = projectBotChatMessages([
      msg({ id: 'u1', role: 'user', text: 'hi' }),
      msg({ id: 'th', role: 'thinking', text: 'hmm', streaming: true }),
      msg({ id: 't1', role: 'tool', text: '', tool: { name: 'Shell', status: 'done' } }),
      msg({ id: 'f1', role: 'file', file: { path: 'a.ts', action: 'edit' } }),
      msg({ id: 'td', role: 'todo', todos: [{ content: 'x', status: 'pending' }] }),
      msg({ id: 'mp', role: 'mode_prompt', modePrompt: { to: 'ask', status: 'pending' } }),
      msg({ id: 'a1', role: 'assistant', text: 'hello back' }),
    ])
    expect(projected.map((p) => p.kind)).toEqual(['human', 'bot'])
    expect(projected[0]!.text).toBe('hi')
    expect(projected[1]!.text).toBe('hello back')
  })

  test('a whole turn folds into one bot message: steps + narration + the answer', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'u1', role: 'user', text: 'fix the build' }),
        msg({ id: 'a1', role: 'assistant', text: 'Let me look at the logs.' }),
        step('s1', 'cat build.log'),
        step('s2', 'bun test', 'error'),
        msg({ id: 'a2', role: 'assistant', text: 'Found it — patching.' }),
        step('s3', 'bun test'),
        msg({ id: 'a3', role: 'assistant', text: 'Fixed: the build is green.' }),
      ],
      { participants: [bots[0]!] },
    )
    expect(projected.map((p) => p.kind)).toEqual(['human', 'bot'])
    const bot = projected[1]!
    // The answer is the last thing it said; earlier narration becomes steps.
    expect(bot.text).toBe('Fixed: the build is green.')
    expect(bot.botName).toBe('Atlas')
    expect(bot.steps!.map((s) => `${s.kind}:${s.label}:${s.status}`)).toEqual([
      'note:Let me look at the logs.:done',
      'shell:cat build.log:done',
      'shell:bun test:error',
      'note:Found it — patching.:done',
      'shell:bun test:done',
    ])
    expect(bot.status).toBe('done')
    // Stable key across the whole turn, so the card never remounts mid-stream.
    expect(bot.id).toBe('turn:a1')
    // Replies point at a real server message.
    expect(bot.replyTargetId).toBe('a3')
  })

  test('each operator message starts a new bot message', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'u1', role: 'user', text: 'one' }),
        msg({ id: 'a1', role: 'assistant', text: 'first' }),
        msg({ id: 'u2', role: 'user', text: 'two' }),
        step('s1', 'ls'),
        msg({ id: 'a2', role: 'assistant', text: 'second' }),
      ],
      { participants: [bots[0]!] },
    )
    expect(projected.map((p) => `${p.kind}:${p.text}`)).toEqual([
      'human:one',
      'bot:first',
      'human:two',
      'bot:second',
    ])
    expect(projected[1]!.steps).toEqual([])
    expect(projected[3]!.steps).toHaveLength(1)
  })

  test('while running with no output yet, the bot shows as thinking', () => {
    const projected = projectBotChatMessages([msg({ id: 'u1', role: 'user', text: 'hi' })], {
      participants: [bots[0]!],
      running: true,
    })
    expect(projected).toHaveLength(2)
    expect(projected[1]).toMatchObject({
      kind: 'bot',
      botId: '1',
      status: 'working',
      phase: 'thinking',
      streaming: true,
      text: '',
    })
    // …and nothing is shown as live once the run is over.
    const idle = projectBotChatMessages([msg({ id: 'u1', role: 'user', text: 'hi' })], {
      participants: [bots[0]!],
    })
    expect(idle).toHaveLength(1)
  })

  test('live phases: working on a step, then writing the answer', () => {
    const base = [msg({ id: 'u1', role: 'user', text: 'go' }), step('s1', 'bun test', 'running')]
    const working = projectBotChatMessages(base, { participants: [bots[0]!], running: true })
    expect(working[1]).toMatchObject({ status: 'working', phase: 'working' })

    const writing = projectBotChatMessages(
      [...base, msg({ id: 'a1', role: 'assistant', text: 'All gre', streaming: true })],
      { participants: [bots[0]!], running: true },
    )
    expect(writing).toHaveLength(2)
    expect(writing[1]).toMatchObject({ status: 'working', phase: 'writing', text: 'All gre' })
  })

  test('only the newest turn can be live', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'u1', role: 'user', text: 'one' }),
        msg({ id: 'a1', role: 'assistant', text: 'first' }),
        msg({ id: 'u2', role: 'user', text: 'two' }),
      ],
      { participants: [bots[0]!], running: true },
    )
    expect(projected[1]!.status).toBe('done')
    expect(projected[3]).toMatchObject({ id: 'live-turn', status: 'working' })
  })

  describe('the double-check pass', () => {
    const verifyRow = (turn?: BotWireMsg['turn']) =>
      msg({
        id: 'v1',
        role: 'user',
        text: '[Double-check pass — not a new request]\nBefore anyone relies…',
        note: 'verify',
        source: 'system',
        ...(turn ? { turn } : {}),
      })
    const answered = [
      msg({ id: 'u1', role: 'user', text: 'patch it' }),
      step('s1', 'bun test'),
      msg({ id: 'a1', role: 'assistant', text: 'Patched.' }),
    ]
    const editStep = msg({
      id: 's9',
      role: 'step',
      text: '',
      step: { id: 's9', kind: 'edit', label: 'Edit src/parser.ts', status: 'done' },
    })
    const solo = { participants: [bots[0]!] }

    test('while it runs, the answer itself shows "double-checking" — no second card', () => {
      const checking = projectBotChatMessages(
        [...answered, verifyRow(), step('s2', 'bun test --rerun', 'running')],
        { ...solo, running: true },
      )
      expect(checking.map((p) => p.kind)).toEqual(['human', 'bot'])
      expect(checking[1]).toMatchObject({
        id: 'turn:s1',
        text: 'Patched.',
        status: 'working',
        phase: 'double-checking',
        streaming: false,
      })
      expect(checking[1]!.steps!.map((s) => s.label)).toEqual(['bun test', 'bun test --rerun'])
      expect(checking[1]!.verified).toBeUndefined()
      expect(JSON.stringify(checking)).not.toContain('not a new request')

      // Same before the check has produced anything at all.
      const starting = projectBotChatMessages([...answered, verifyRow()], { ...solo, running: true })
      expect(starting).toHaveLength(2)
      expect(starting[1]).toMatchObject({ text: 'Patched.', phase: 'double-checking' })
    })

    test('a check that held up becomes a mark on the answer, with its steps in the trail', () => {
      const done = projectBotChatMessages(
        [
          ...answered,
          verifyRow({ status: 'done', reason: 'verify', verified: true }),
          step('s2', 'bun test --rerun'),
          msg({ id: 'a2', role: 'assistant', text: 'Double-checked: suite is green.' }),
        ],
        solo,
      )
      expect(done.map((p) => `${p.kind}:${p.text}`)).toEqual(['human:patch it', 'bot:Patched.'])
      expect(done[1]).toMatchObject({ id: 'turn:s1', status: 'done', verified: true })
      expect(done[1]!.steps!.map((s) => `${s.kind}:${s.label}`)).toEqual([
        'shell:bun test',
        'shell:bun test --rerun',
        'note:Double-checked: suite is green.',
      ])
    })

    test('a check that had to fix something speaks for itself and marks nothing verified', () => {
      const rows = [
        ...answered,
        verifyRow({ status: 'done', reason: 'verify' }),
        editStep,
        msg({ id: 'a2', role: 'assistant', text: 'Empty input was still broken — fixed.' }),
      ]
      const done = projectBotChatMessages(rows, solo)
      expect(done.map((p) => p.text)).toEqual([
        'patch it',
        'Patched.',
        'Empty input was still broken — fixed.',
      ])
      expect(done[1]!.verified).toBeUndefined()
      expect(done[2]).toMatchObject({ reason: 'verify', status: 'done' })
      expect(done[2]!.steps!.map((s) => s.kind)).toEqual(['edit'])

      // Live: once the check starts editing it gets its own card straight away.
      const live = projectBotChatMessages([...answered, verifyRow(), editStep], { ...solo, running: true })
      expect(live.map((p) => p.kind)).toEqual(['human', 'bot', 'bot'])
      expect(live[1]).toMatchObject({ text: 'Patched.', status: 'done' })
      expect(live[2]).toMatchObject({ status: 'working', phase: 'double-checking', reason: 'verify' })
    })

    test('a stopped, failed, or unrecorded check is never shown as verified', () => {
      const partial = msg({ id: 'a2', role: 'assistant', text: 'Double-checked: the su' })
      for (const turn of [
        { status: 'interrupted' as const, reason: 'verify' },
        { status: 'error' as const, reason: 'verify' },
        undefined, // older history, before outcomes were recorded
      ]) {
        const out = projectBotChatMessages([...answered, verifyRow(turn), partial], solo)
        expect(out.map((p) => p.text)).toEqual(['patch it', 'Patched.', 'Double-checked: the su'])
        expect(out.some((p) => p.verified)).toBe(false)
      }
      // Stopped before it said anything: its steps are kept, nothing is claimed.
      const silent = projectBotChatMessages(
        [...answered, verifyRow({ status: 'interrupted', reason: 'verify' }), step('s2', 'bun test --rerun', 'stopped')],
        solo,
      )
      expect(silent.map((p) => p.kind)).toEqual(['human', 'bot'])
      expect(silent[1]!.verified).toBeUndefined()
      expect(silent[1]!.steps!.map((s) => s.label)).toEqual(['bun test', 'bun test --rerun'])
    })

    test('"nothing to verify" ([[pass]]) leaves the answer untouched', () => {
      const out = projectBotChatMessages(
        [
          ...answered,
          verifyRow({ status: 'done', reason: 'verify' }),
          msg({ id: 'a2', role: 'assistant', text: '[[pass]]' }),
        ],
        solo,
      )
      expect(out.map((p) => p.text)).toEqual(['patch it', 'Patched.'])
      expect(out[1]!.verified).toBeUndefined()
    })

    test('the next operator message starts a fresh turn after a folded check', () => {
      const out = projectBotChatMessages(
        [
          ...answered,
          verifyRow({ status: 'done', reason: 'verify', verified: true }),
          msg({ id: 'a2', role: 'assistant', text: 'Double-checked: suite is green.' }),
          msg({ id: 'u2', role: 'user', text: 'thanks, now ship it' }),
          msg({ id: 'a3', role: 'assistant', text: 'Shipped.' }),
        ],
        { ...solo, running: true },
      )
      expect(out.map((p) => `${p.kind}:${p.text}`)).toEqual([
        'human:patch it',
        'bot:Patched.',
        'human:thanks, now ship it',
        'bot:Shipped.',
      ])
      expect(out[1]).toMatchObject({ verified: true, status: 'done' })
      expect(out[3]!.status).toBe('working')
    })

    test('a check whose answer has scrolled out of the window still shows what it said', () => {
      const out = projectBotChatMessages(
        [
          verifyRow({ status: 'done', reason: 'verify', verified: true }),
          msg({ id: 'a2', role: 'assistant', text: 'Double-checked: suite is green.' }),
        ],
        solo,
      )
      expect(out.map((p) => p.text)).toEqual(['Double-checked: suite is green.'])
      expect(out[0]!.reason).toBe('verify')
    })
  })

  test('a teammate handoff shows as that teammate, without the routing line', () => {
    const projected = projectBotChatMessages(
      [
        msg({
          id: 'd1',
          role: 'user',
          text: '[From your teammate Nova. Your reply is delivered back to them.]\nCan you review PR 12?',
          fromBot: { id: '2', name: 'Nova' },
          note: 'dm',
          source: 'system',
        }),
        msg({ id: 'a1', role: 'assistant', text: 'Reviewed — two nits.' }),
      ],
      { participants: bots },
    )
    expect(projected[0]).toMatchObject({
      kind: 'teammate',
      botId: '2',
      botName: 'Nova',
      color: '#0D9488',
      text: 'Can you review PR 12?',
    })
    expect(projected[1]).toMatchObject({ kind: 'bot', text: 'Reviewed — two nits.' })
  })

  test('scheduled follow-ups and engine notes read as system lines', () => {
    const projected = projectBotChatMessages(
      [
        msg({
          id: 'f1',
          role: 'user',
          text: '[A follow-up you scheduled is due.]\ncheck the deploy',
          note: 'followup',
          source: 'system',
        }),
        msg({ id: 'a1', role: 'assistant', text: 'Deploy is healthy.' }),
        msg({ id: 'n1', role: 'system', text: 'Paused here: turn limit.', note: 'info' }),
        msg({ id: 'n2', role: 'system', text: 'internal bookkeeping' }),
      ],
      { participants: [bots[0]!] },
    )
    expect(projected.map((p) => `${p.kind}:${p.text}`)).toEqual([
      'note:Scheduled follow-up: check the deploy',
      'bot:Deploy is healthy.',
      'note:Paused here: turn limit.',
    ])
  })

  test('operator bubbles carry delivery state and what they reply to', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'a0', role: 'assistant', text: 'Earlier answer about the cache layer' }),
        msg({ id: 'u1', role: 'user', text: 'sent', replyTo: 'a0' }),
        msg({ id: 'pending-c2', role: 'user', text: 'sending…', pending: true, clientId: 'c2' }),
        msg({
          id: 'pending-c3',
          role: 'user',
          text: 'lost',
          pending: true,
          failed: true,
          clientId: 'c3',
        }),
      ],
      { participants: [bots[0]!] },
    )
    const humans = projected.filter((p) => p.kind === 'human')
    expect(humans.map((h) => h.delivery)).toEqual(['sent', 'sending', 'failed'])
    expect(humans[0]!.replyTo).toEqual({
      id: 'a0',
      who: 'Atlas',
      text: 'Earlier answer about the cache layer',
    })
  })
})

describe('projectBotChatMessages — team rooms', () => {
  test('every bot owns its message, with its own steps and status', () => {
    const projected = projectBotChatMessages(
      [
        msg({ id: 'u', role: 'user', text: '@Nova fix it', mentions: ['2'] }),
        msg({
          id: 'a',
          role: 'assistant',
          text: 'Fixed.',
          bot: { id: '2', name: 'Nova' },
          steps: [{ id: 's1', kind: 'shell', label: 'bun test', status: 'done' }],
          turn: { status: 'done', reason: 'operator', startedAt: 10, endedAt: 50 },
        }),
        msg({
          id: 'b',
          role: 'assistant',
          text: 'Approved.',
          bot: { id: '1', name: 'Atlas' },
          turn: { status: 'done', reason: 'review' },
        }),
      ],
      { participants: bots, group: true },
    )
    expect(projected.map((p) => `${p.kind}:${p.botName || ''}:${p.text}`)).toEqual([
      'human::@Nova fix it',
      'bot:Nova:Fixed.',
      'bot:Atlas:Approved.',
    ])
    expect(projected[1]).toMatchObject({
      botId: '2',
      color: '#0D9488',
      status: 'done',
      reason: 'operator',
      startedAt: 10,
      endedAt: 50,
    })
    expect(projected[1]!.steps).toHaveLength(1)
    expect(projected[2]!.reason).toBe('review')
  })

  test('a room answer shows its double-check on the same card, then as verified', () => {
    const card = (turn: BotWireMsg['turn']) =>
      msg({ id: 'a', role: 'assistant', text: 'Fixed.', bot: { id: '2', name: 'Nova' }, turn })
    const opts = { participants: bots, group: true }
    const checking = projectBotChatMessages(
      [card({ status: 'working', reason: 'operator', phase: 'double-checking' })],
      { ...opts, running: true },
    )
    expect(checking).toHaveLength(1)
    expect(checking[0]).toMatchObject({ text: 'Fixed.', status: 'working', phase: 'double-checking' })
    expect(checking[0]!.verified).toBeUndefined()

    const done = projectBotChatMessages([card({ status: 'done', reason: 'operator', verified: true })], opts)
    expect(done[0]).toMatchObject({ text: 'Fixed.', status: 'done', verified: true })
    // A teammate woken because the work it waited on landed is labelled as such.
    const pickup = projectBotChatMessages([card({ status: 'done', reason: 'handover' })], opts)
    expect(pickup[0]!.reason).toBe('handover')
  })

  test('several bots can be live at once, each with its own phase', () => {
    const room = [
      msg({ id: 'u', role: 'user', text: '@everyone standup' }),
      msg({
        id: 'a',
        role: 'assistant',
        text: '',
        streaming: true,
        bot: { id: '1', name: 'Atlas' },
        turn: { status: 'working', phase: 'thinking' },
      }),
      msg({
        id: 'b',
        role: 'assistant',
        text: 'Running the sui',
        streaming: true,
        bot: { id: '2', name: 'Nova' },
        turn: { status: 'working', phase: 'writing' },
      }),
    ]
    const live = projectBotChatMessages(room, { participants: bots, group: true, running: true })
    expect(live.slice(1).map((p) => `${p.botName}:${p.status}:${p.phase}`)).toEqual([
      'Atlas:working:thinking',
      'Nova:working:writing',
    ])
    // No invented "thinking" card in rooms — the engine opens real ones.
    expect(live).toHaveLength(3)

    // A card left on "working" with nothing running was cut off by a restart.
    const stale = projectBotChatMessages(room, { participants: bots, group: true, running: false })
    expect(stale.slice(1).map((p) => p.status)).toEqual(['interrupted', 'interrupted'])
    expect(stale.slice(1).every((p) => !p.streaming)).toBe(true)
  })

  test('a failed turn is flagged, and a reply quotes the bot it answers', () => {
    const projected = projectBotChatMessages(
      [
        msg({
          id: 'a',
          role: 'assistant',
          text: 'I hit a problem and could not finish: boom',
          bot: { id: '2', name: 'Nova' },
          note: 'error',
          turn: { status: 'error' },
        }),
        msg({ id: 'u', role: 'user', text: 'try again', replyTo: 'a' }),
      ],
      { participants: bots, group: true },
    )
    expect(projected[0]).toMatchObject({ status: 'error', noteKind: 'error' })
    expect(projected[1]!.replyTo).toMatchObject({ id: 'a', who: 'Nova' })
  })

  test('older single-model history still splits **Name:** blocks per bot', () => {
    const parts = splitGroupBotUtterances(
      msg({ id: 'g1', role: 'assistant', text: '**Atlas:** ship it\n\n**Nova:** LGTM' }),
      bots,
    )
    expect(parts).toHaveLength(2)
    expect(parts[0]).toMatchObject({ botName: 'Atlas', text: 'ship it', color: '#2F6FED' })
    expect(parts[1]).toMatchObject({ botName: 'Nova', text: 'LGTM' })

    const projected = projectBotChatMessages(
      [
        msg({ id: 'u', role: 'user', text: 'go' }),
        msg({ id: 'a', role: 'assistant', text: '**Atlas:** one\n**Nova:** two' }),
        msg({ id: 'b', role: 'assistant', text: 'Tracing the build failure.' }),
      ],
      { participants: bots, group: true },
    )
    expect(projected.map((p) => `${p.botId}:${p.text}`)).toEqual([
      'undefined:go',
      '1:one',
      '2:two',
      // Progress without a header stays with the last speaker.
      '2:Tracing the build failure.',
    ])
  })
})
