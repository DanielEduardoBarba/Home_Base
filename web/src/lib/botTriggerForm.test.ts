import { describe, expect, test } from 'bun:test'
import { EMPTY_TRIGGER_DRAFT, splitList, triggerDraftToBody, triggerSummary, webhookUrl } from './botTriggerForm'

describe('bot trigger form', () => {
  test('webhook draft -> body with lower-cased events, branches, cooldown in ms', () => {
    expect(
      triggerDraftToBody({ ...EMPTY_TRIGGER_DRAFT, name: 'Deploys', wakePrompt: ' Check it ', events: 'Push, PULL_REQUEST', branches: 'main dev', cooldownSec: '30' }),
    ).toEqual({ name: 'Deploys', kind: 'webhook', wakePrompt: 'Check it', cooldownMs: 30_000, events: ['push', 'pull_request'], branches: ['main', 'dev'] })
  })
  test('git and email drafts; IMAP password is a secret NAME only', () => {
    const git = triggerDraftToBody({ ...EMPTY_TRIGGER_DRAFT, kind: 'git', remote: ' https://github.com/o/r.git ', pollMin: '10', wakePrompt: 'x' })
    expect(git).toMatchObject({ kind: 'git', remote: 'https://github.com/o/r.git', ref: 'refs/heads/main', pollMs: 600_000 })
    const mail = triggerDraftToBody({ ...EMPTY_TRIGGER_DRAFT, kind: 'email', imapHost: 'imap.x.com', imapUser: 'me@x.com', imapPasswordSecret: 'mail_pass', wakePrompt: 'x' })
    expect(mail).toMatchObject({ kind: 'email', imapPort: 993, imapTls: true, imapPasswordSecret: 'MAIL_PASS', mailbox: 'INBOX' })
    expect(JSON.stringify(mail)).not.toContain('"imapPassword"')
  })
  test('helpers', () => {
    expect(splitList('a, a b')).toEqual(['a', 'b'])
    expect(webhookUrl('https://hb.example.com/', '/hooks/bots/t1')).toBe('https://hb.example.com/hooks/bots/t1')
    expect(webhookUrl('https://hb.example.com', undefined)).toBe('')
    expect(triggerSummary({ kind: 'webhook' })).toBe('any signed POST')
    expect(triggerSummary({ kind: 'email', imapUser: 'me', imapHost: 'h' })).toBe('me @ h')
  })
})
