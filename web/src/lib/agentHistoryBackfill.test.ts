import { describe, expect, test } from 'bun:test'
import { agentHistoryView } from './agentHistoryBackfill'

const openChat = {
  workspaceReady: true,
  hasActive: true,
  total: 162,
  loaded: 50,
  from: 112,
  error: null as string | null,
}

describe('Agent chat history view', () => {
  test('opening a chat does not show the earlier-messages bar', () => {
    expect(agentHistoryView(openChat)).toEqual({ showBar: false, showError: false })
  })

  test('the bar shows only while a requested older page is loading', () => {
    expect(agentHistoryView({ ...openChat, loadingOlder: true })).toEqual({
      showBar: true,
      showError: false,
    })
    expect(agentHistoryView({ ...openChat, loaded: 162, from: 0 })).toEqual({
      showBar: false,
      showError: false,
    })
  })

  test('an error hides the bar and keeps Retry visible', () => {
    expect(
      agentHistoryView({
        ...openChat,
        error: "Couldn't load earlier messages",
        loadingOlder: true,
      }),
    ).toEqual({ showBar: false, showError: true })
  })

  test('the bar stays hidden until the workspace is ready', () => {
    expect(
      agentHistoryView({
        ...openChat,
        workspaceReady: false,
        loadingOlder: true,
      }),
    ).toEqual({ showBar: false, showError: false })
  })
})
