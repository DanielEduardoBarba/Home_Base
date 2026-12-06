/** Same wording as the server's OAUTH_WRITE_BLOCK_NOTE. */
export const OAUTH_WRITE_BLOCK_NOTE =
  "OAuth connectors can't use the draft-card send step yet (Home Base does not hold their tokens). By default a bot may only use their read-only tools. Send, write, post, and any tool we cannot classify as read-only are blocked, and the bot is told to offer a draft in chat instead. An operator can explicitly allow writes on that connector; those tools then run directly, with no draft card."
