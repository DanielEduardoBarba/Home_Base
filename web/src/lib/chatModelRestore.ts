/** Remember the model a chat last used, even when Home Agent remounts ChatPanel. */

export type ChatModelSource = {
  model?: string
  messages?: Array<{ role?: string; model?: string }>
}

/** Tab model wins; otherwise the latest user bubble that recorded a model. */
export function lastChatModel(tab: ChatModelSource | null | undefined): string {
  const tabModel = String(tab?.model || '').trim()
  if (tabModel) return tabModel
  const messages = tab?.messages || []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.role !== 'user') continue
    const model = String(msg.model || '').trim()
    if (model) return model
  }
  return ''
}

/**
 * Restore once per chat open. A later workspace payload may still fill in
 * tab.model after the HTTP chat list (which can omit it) has already arrived.
 */
export function chatPrefsRestoreState(
  restoredKey: string,
  chatId: string,
  model: string,
): { skip: boolean; nextKey: string } {
  if (!chatId) return { skip: true, nextKey: restoredKey }
  if (restoredKey === `${chatId}:full`) return { skip: true, nextKey: restoredKey }
  if (restoredKey === `${chatId}:partial` && !model) {
    return { skip: true, nextKey: restoredKey }
  }
  return { skip: false, nextKey: model ? `${chatId}:full` : `${chatId}:partial` }
}
