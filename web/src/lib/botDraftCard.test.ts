import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { BotDraftCard } from '../components/bots/BotDraftCard'
import {
  DRAFT_APPROVE_LABEL,
  DRAFT_DECLINE_LABEL,
  DRAFT_NOTE,
  draftExpiryLabel,
  draftTitle,
  isDraftApproval,
  parseApprovalDraft,
} from './botDraftCard'
import type { PendingApproval } from './chatTypes'

const ap: PendingApproval = {
  id: 'a1',
  kind: 'connector_send',
  tool: 'mail:send_email',
  detail: 'x',
  draft: {
    draftId: 'cd_1',
    botName: 'Mailer',
    connectorName: 'mail',
    toolName: 'send_email',
    fields: [
      { label: 'To', value: 'client@example.com' },
      { label: 'Subject', value: 'Quote' },
      { label: 'Message', value: 'Here <b>it</b> is.' },
    ],
    expiresAt: 1_000_000 + 12 * 60_000,
  },
}

describe('connector draft card', () => {
  test('recognises draft approvals and parses server JSON defensively', () => {
    expect(isDraftApproval(ap)).toBe(true)
    expect(isDraftApproval({ ...ap, draft: undefined })).toBe(false)
    expect(isDraftApproval({ ...ap, kind: 'shell' })).toBe(false)
    expect(parseApprovalDraft(null)).toBeUndefined()
    const d = parseApprovalDraft({ draftId: 'x', fields: [{ label: 'To', value: 5 }, { value: 'no label' }, 'junk'] })!
    expect(d.fields).toEqual([{ label: 'To', value: '5' }])
  })

  test('title, expiry text', () => {
    expect(draftTitle(ap.draft!)).toBe('Mailer wants to send via mail')
    expect(draftTitle({ draftId: 'x', fields: [] })).toBe('A bot wants to send')
    expect(draftExpiryLabel(ap.draft!, 1_000_000)).toBe('expires in 12 min')
    expect(draftExpiryLabel(ap.draft!, 1_000_000 + 12 * 60_000 + 1)).toBe('expired')
    expect(draftExpiryLabel({ draftId: 'x', fields: [] })).toBe('')
  })

  test('renders exactly the draft, escaped, with Approve & send / Decline and the final-decision note', () => {
    const html = renderToStaticMarkup(createElement(BotDraftCard, { approval: ap, onResolve: () => {}, now: 1_000_000 }))
    expect(html).toContain('client@example.com')
    expect(html).toContain('Quote')
    expect(html).toContain('Here &lt;b&gt;it&lt;/b&gt; is.')
    expect(html).not.toContain('<b>it</b>')
    expect(html).toContain(DRAFT_APPROVE_LABEL.replace('&', '&amp;'))
    expect(html).toContain(DRAFT_DECLINE_LABEL)
    expect(html).toContain(DRAFT_NOTE.slice(0, 30))
    expect(html).toContain('expires in 12 min')
    expect(renderToStaticMarkup(createElement(BotDraftCard, { approval: { ...ap, draft: undefined }, onResolve: () => {} }))).toBe('')
  })

  test('390px: fields stack, long text wraps and scrolls, buttons fill the row with tap-size height', () => {
    const css = readFileSync(join(import.meta.dir, '../app/globals.css'), 'utf8')
    const block = css.slice(css.indexOf('.hb-botchat-card--draft {'))
    expect(block).toContain('min-width: 0')
    expect(block).toMatch(/\.hb-botchat-draft-field dd \{[^}]*overflow-wrap: anywhere/)
    expect(block).toMatch(/\.hb-botchat-draft-field dd \{[^}]*max-height/)
    const mq = block.slice(block.indexOf('@media (max-width: 480px)'))
    expect(mq).toMatch(/\.hb-botchat-card-actions \{\s*flex-direction: column/)
    expect(mq).toMatch(/min-height: 2\.75rem/)
  })

  test('the chat panel shows draft cards separately from the generic ask card', () => {
    const panel = readFileSync(join(import.meta.dir, '../components/bots/BotChatPanel.tsx'), 'utf8')
    expect(panel).toContain("a.kind === 'connector_send' && a.draft")
    expect(panel).toContain('<BotDraftCard')
  })
})
