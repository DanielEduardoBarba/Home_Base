/** Shared chat types — used by ChatPanel (page + dock). */

export type ChatRole =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool'
  | 'file'
  | 'status'
  | 'system'
  | 'plan'
  | 'todo'
  | 'ask'
  | 'debug'
  | 'task'
  | 'mode_prompt'

export type ChatImage = {
  mimeType: string
  /** Raw base64 (no data: prefix). */
  data: string
  name?: string
  width?: number
  height?: number
}

export type TodoStatus = 'pending' | 'inProgress' | 'completed' | 'cancelled'

export type ChatTodoItem = {
  id?: string
  content: string
  status: TodoStatus
}

export type PlanCardState = 'open' | 'building' | 'cancelled' | 'done'

/** Origin of a bubble. Missing → treat as human (web GUI). */
export type ChatMsgSource = 'web' | 'mcp' | 'system'

export type ChatMsg = {
  id: string
  role: ChatRole
  text?: string
  /** True while this bubble is still receiving streamed tokens. */
  streaming?: boolean
  /** Epoch ms when the bubble was created / last meaningfully updated. */
  at?: number
  /** Thinking duration from the model (ms), when known. */
  durationMs?: number
  images?: ChatImage[]
  /** 1.26 Bots: files saved into the bot workspace for this message (refs only). */
  files?: Array<{ name: string; path: string; size: number; mimeType: string }>
  /**
   * 1.26.2 — Bot→operator share cards (file / link / extensible kinds).
   * File paths are workspace-relative under shares/ or attachments/ only.
   */
  shares?: Array<{
    kind: string
    id: string
    name?: string
    path?: string
    size?: number
    mimeType?: string
    url?: string
    title?: string
    host?: string
    text?: string
    preview?: { kind: string; text?: string }
  }>
  /** Client only: file bytes kept on an unconfirmed bubble so Retry can resend. */
  uploadFiles?: Array<{ name: string; size: number; mimeType: string; data: string }>
  /** Project-relative paths attached via @ picker. */
  contextPaths?: string[]
  /**
   * Who authored this bubble. MCP bots set `mcp` (+ label); human GUI = `web`
   * or omitted (legacy messages without this field render as human).
   */
  source?: ChatMsgSource
  /** MCP token label / bot name, e.g. "devcon1-developer". */
  sourceLabel?: string
  /** Model id when known. */
  model?: string
  /** Cursor job id when this message came from homebase_cursor_job. */
  jobId?: string
  /**
   * Recursive overlay phase. `cross_check` = reviewer→worker follow-up after the
   * first pass (failed checklist items); also stamped on assistant/tool bubbles
   * in that same turn so the UI can highlight "recursed" work.
   */
  recursivePhase?: 'cross_check'
  tool?: {
    name: string
    status: string
    detail?: string
    callId?: string
    sessionId?: string
    /** Absolute or workspace path for edit/read tools. */
    path?: string
    /** Shell command when this tool ran a command. */
    command?: string
    /** Captured shell output (trimmed). */
    output?: string
    /** Pre-edit file snapshot for AI edits. */
    before?: string
    /** Post-edit file snapshot for AI edits. */
    after?: string
  }
  file?: {
    path: string
    action: string
    before?: string
    after?: string
  }
  /** Structured todo checklist (UpdateTodos). */
  todos?: ChatTodoItem[]
  /** Plan card lifecycle. */
  planState?: PlanCardState
  /** Mode-switch proposal. */
  modePrompt?: {
    from?: string
    to: ChatMode
    reason?: string
    status?: 'pending' | 'accepted' | 'denied'
    approvalId?: string
  }
  /** Subagent / task status line. */
  task?: {
    status?: string
    name?: string
  }
}

export function chatImageSrc(img: ChatImage): string {
  return `data:${img.mimeType};base64,${img.data}`
}

/** Cursor IDE–style conversation modes (Ask/Debug approximated via tool policy). */
export type ChatMode = 'agent' | 'ask' | 'plan' | 'debug'

/**
 * Initial Recursive toggle. Explicit stored '1' or '0' wins.
 * A legacy chat mode of "recursive" is an explicit on.
 * Otherwise the app-wide setting; missing / non-true means off.
 */
export function initialRecursiveOn(input: {
  stored?: string | null
  legacyMode?: string | null
  globalDefault?: boolean | null
}): boolean {
  if (input.stored === '1') return true
  if (input.stored === '0') return false
  if (String(input.legacyMode || '').toLowerCase() === 'recursive') return true
  return input.globalDefault === true
}
/** @deprecated Recursive is a toggle overlay, not a chat mode. Kept for legacy wire payloads. */
export type LegacyChatMode = ChatMode | 'recursive'

export type ApprovalPolicy = 'ask' | 'auto'

/** Safe mcp_auth card fields (secret NAMES only — never values). */
export type ApprovalConnectorMeta = {
  botId?: string
  connectorId?: string
  connectorName?: string
  transport?: string
  missingSecrets?: string[]
}

/** 1.27 — a connector send held as a draft: what exactly would go out. */
export type ApprovalDraft = {
  draftId: string
  botId?: string
  botName?: string
  connectorName?: string
  toolName?: string
  fields: Array<{ label: string; value: string }>
  expiresAt?: number
}

export type PendingApproval = {
  id: string
  kind: string
  tool: string
  detail: string
  command?: string
  cwd?: string
  chatId?: string
  createdAt?: number
  /** Epoch ms. Unattended cards carry the server deadline; a past value is no longer pending. */
  expiresAt?: number
  connector?: ApprovalConnectorMeta
  draft?: ApprovalDraft
  /** Set when the server refused approve/dismiss. The card stays up with this text. */
  resolveError?: string
  specFloor?: string
  requestId?: string
}

export type ChatTab = {
  id: string
  title: string
  cwd: string
  messages: ChatMsg[]
  agentId?: string | null
  mode?: ChatMode
  model?: string
  /** True while the server is still running this chat's agent. */
  running?: boolean
  updatedAt: number
  /** Full transcript length on the server, when the payload is only a window. */
  historyTotal?: number
  /** Index of the first message included in the latest server window. */
  historyFrom?: number
}

/** What Work / Shell / Files should show when chat asks to present. */
export type PresentRequest = {
  scene: 'apps' | 'shell' | 'files'
  /** Attach these PTY sessions in Shell. */
  sessionIds?: string[]
  /** Open a new interactive shell. */
  newShell?: boolean
  /** Absolute or project-relative path for Files. */
  path?: string
  /** Home Agent: strip chrome — editor / shell replay only. */
  minimal?: boolean
  /** AI edit snapshots for +/- diff in the editor. */
  before?: string
  after?: string
  action?: string
  /** Shell command + captured output for minimal replay. */
  command?: string
  output?: string
}

export type WorkScene = PresentRequest['scene']
