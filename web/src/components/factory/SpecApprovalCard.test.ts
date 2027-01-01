import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { SpecApprovalReviewLink } from './SpecApprovalReviewLink'

beforeAll(() => {
  GlobalRegistrator.register()
})
afterAll(() => {
  cleanup()
  GlobalRegistrator.unregister()
})

describe('spec approval card', () => {
  test('renders Review spec linking to the review route and no Approve or Reject', () => {
    const view = render(
      createElement(SpecApprovalReviewLink, { floorId: 'fl_spec', requestId: 'oa_test_1' }),
    )
    const link = view.getByTestId('spec-approval-review')
    expect(link.textContent).toBe('Review spec')
    expect(link.getAttribute('href')).toBe('/factory/fl_spec/review/oa_test_1')
    expect(view.queryByText('Approve')).toBeNull()
    expect(view.queryByText('Reject')).toBeNull()
    expect(view.queryByText('Allow')).toBeNull()
    expect(view.queryByText('Deny')).toBeNull()
  })

  test('chat and bot approval cards use Review spec instead of Allow or Deny', () => {
    const chat = readFileSync(join(import.meta.dir, '../ChatPanel.tsx'), 'utf8')
    const bots = readFileSync(join(import.meta.dir, '../bots/BotChatPanel.tsx'), 'utf8')
    for (const source of [chat, bots]) {
      expect(source).toContain("kind === 'factory_spec_approve'")
      expect(source).toContain('SpecApprovalReviewLink')
    }
  })
})
