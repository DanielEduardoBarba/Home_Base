/**
 * 1.27 — OAuth connector write block.
 *
 * OAuth connectors stay direct (the SDK holds their tokens, so Home Base cannot
 * send a draft itself). By default a bot may only use their read-only tools.
 * Send, write, post, and any tool we cannot classify as read-only are blocked
 * unless the operator has explicitly allowed writes on that connector
 * (`allowOauthWrites`). A blocked call tells the bot to offer a draft in chat
 * instead; nothing is sent.
 */
import { listBotConnectors, type BotConnector } from "./bot_connectors";
import { findBotByWorkspacePath } from "./bots";
import { toolTokens } from "./connector_gate";

/** Same wording in the UI, API and MCP. */
export const OAUTH_WRITE_BLOCK_NOTE =
  "OAuth connectors can't use the draft-card send step yet (Home Base does not hold their tokens). " +
  "By default a bot may only use their read-only tools. Send, write, post, and any tool we cannot " +
  "classify as read-only are blocked, and the bot is told to offer a draft in chat instead. " +
  "An operator can explicitly allow writes on that connector; those tools then run directly, with no draft card.";

const READ_FIRST = new Set([
  "get", "list", "read", "search", "find", "fetch", "query", "lookup", "describe", "check", "view",
  "show", "count", "download", "export", "retrieve", "browse", "watch", "peek", "status", "stat",
  "head", "history", "inspect", "scan", "diff",
]);
const WRITE_TOKENS = new Set([
  "send", "post", "publish", "reply", "forward", "tweet", "broadcast", "announce", "sms", "dm",
  "notify", "share", "invite", "respond", "comment", "comments", "postmessage",
  "create", "write", "add", "new", "compose", "submit", "push", "deliver", "update", "edit", "set",
  "delete", "remove", "patch", "put", "upload", "import", "move", "rename", "archive", "cancel",
  "close", "complete", "approve", "merge", "deploy", "grant", "revoke", "invite", "kick", "ban",
  "unban", "assign", "unassign", "insert", "upsert", "replace", "drop", "truncate", "destroy",
  "erase", "wipe", "transfer", "pay", "charge", "purchase", "order", "book", "schedule", "start",
  "stop", "kill", "enable", "disable", "attach", "detach", "follow", "unfollow", "like", "react",
]);

export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
} | null;

/**
 * Is this a write (send / post / mutate) rather than a read?
 * Annotations win: readOnlyHint true is always a read, readOnlyHint false or
 * destructiveHint true is always a write. Otherwise the tool name is used, and
 * when we are not sure it is treated as a write.
 */
export function isWriteLikeTool(name: string, annotations?: ToolAnnotations): boolean {
  if (annotations?.readOnlyHint === true) return false;
  if (annotations?.readOnlyHint === false) return true;
  if (annotations?.destructiveHint === true) return true;
  const tokens = toolTokens(name);
  if (!tokens.length) return true; // unnamed: unsure → write
  if (READ_FIRST.has(tokens[0]!)) return false;
  if (tokens.some((t) => WRITE_TOKENS.has(t))) return true;
  return true; // unsure → write
}

export function isOauthConnector(c: Pick<BotConnector, "oauthClientId"> | null | undefined): boolean {
  return Boolean(c?.oauthClientId);
}

export type HookDecision = {
  permission: "allow" | "deny";
  user_message: string;
  agent_message: string;
};

export type OauthHookInput = {
  event?: string;
  tool?: string;
  command?: string;
  cwd?: string;
  /** The bot the hook was installed for (set by hb-hook-approve from its env). */
  botId?: string;
  payload?: Record<string, unknown>;
};

function isMcpHookEvent(event: string, payload: Record<string, unknown>): boolean {
  const e = event.toLowerCase();
  if (e.includes("mcp") || e.includes("connector")) return true;
  const t = String(payload.hook_event_name || payload.hookEventName || "").toLowerCase();
  if (t.includes("mcp") || t.includes("connector")) return true;
  return Boolean(mcpServerName(payload));
}

/** SDK 1.5.5 beforeMCPExecution: `mcp_server_name` is the real field (Ops H8). */
function mcpServerName(payload: Record<string, unknown>): string {
  for (const k of ["mcp_server_name", "mcpServerName", "server_name", "serverName", "mcp_server", "mcpServer", "server", "connector", "connectorName"]) {
    const v = String(payload[k] ?? "").trim();
    if (v) return v;
  }
  const nested = payload.mcp;
  if (nested && typeof nested === "object") {
    const o = nested as Record<string, unknown>;
    for (const k of ["server", "serverName", "name"]) {
      const v = String(o[k] ?? "").trim();
      if (v) return v;
    }
  }
  return "";
}

/** Compare endpoint URLs loosely: trailing slash, default port, case of the host. */
export function normalizeMcpUrl(url: string): string {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const dropPort =
      (u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443") || !u.port;
    const port = dropPort ? "" : `:${u.port}`;
    const path = u.pathname.replace(/\/+$/, "") || "";
    return `${u.protocol}//${host}${port}${path}${u.search}`;
  } catch {
    return raw.replace(/\/+$/, "").toLowerCase();
  }
}

function mcpEndpoint(payload: Record<string, unknown>): { url: string; command: string } {
  const url = String(
    payload.mcp_server_url || payload.mcpServerUrl || payload.url || "",
  ).trim();
  const command = String(payload.command || "").trim();
  return { url, command };
}

/** Home Base's in-process tools (customTools) — not an OAuth connector. */
export function isHomebaseCustomMcp(server: string): boolean {
  const n = String(server || "").trim().toLowerCase();
  // Exact name only (SDK 1.5.5 const wl="custom-user-tools"); "custom-user-tools-x" is NOT ours.
  return n === "custom-user-tools";
}

export const OAUTH_UNMATCHED_MCP_MESSAGE =
  "Blocked: this MCP call could not be matched to a known connector, so it is treated as a write. " +
  "Do not retry or work around this. If it is a read, say so in chat; if it is a send, offer a draft and wait.";

function annotationsFrom(payload: Record<string, unknown>): ToolAnnotations {
  const raw =
    (payload.annotations as ToolAnnotations) ||
    ((payload.tool && typeof payload.tool === "object"
      ? (payload.tool as Record<string, unknown>).annotations
      : undefined) as ToolAnnotations) ||
    null;
  if (!raw || typeof raw !== "object") return null;
  return {
    ...(typeof raw.readOnlyHint === "boolean" ? { readOnlyHint: raw.readOnlyHint } : {}),
    ...(typeof raw.destructiveHint === "boolean" ? { destructiveHint: raw.destructiveHint } : {}),
  };
}

function findBotForCwd(cwd: string): { id: string; name: string } | null {
  const b = findBotByWorkspacePath(String(cwd || ""));
  return b ? { id: b.id, name: b.name } : null;
}

function connectorFor(botId: string, server: string, tool: string, payload: Record<string, unknown> = {}): BotConnector | null {
  const all = listBotConnectors(botId);
  // H8: match mcp_server_name first (that is what SDK 1.5.5 actually sends).
  const key = String(server || "").trim().toLowerCase();
  if (key) {
    // Exact name/id only. When the SDK names the server, no looser fallback is used:
    // a server called "evil" with a tool "gmail_send" must not borrow the gmail connector.
    return all.find((c) => String(c.name || "").toLowerCase() === key || String(c.id || "").toLowerCase() === key) || null;
  }
  const { url, command: cmd } = mcpEndpoint(payload);
  if (url || cmd) {
    const want = url ? normalizeMcpUrl(url) : "";
    const byEndpoint = all.find((c) => (want && c.url && normalizeMcpUrl(c.url) === want) || (!url && cmd && c.command === cmd));
    if (byEndpoint) return byEndpoint;
  }
  const tokens = toolTokens(tool);
  if (tokens.length) {
    const byPrefix = all.find((c) => tokens[0] === c.name || tool.toLowerCase().startsWith(`${c.name}_`) || tool.toLowerCase().startsWith(`${c.name}-`));
    if (byPrefix) return byPrefix;
  }
  return null;
}

export const OAUTH_WRITE_BLOCKED_AGENT_MESSAGE =
  "Blocked: this is an OAuth connector, and Home Base cannot put its send/write/post tools on a draft card yet " +
  "(it does not hold those tokens). Read-only tools still work. Do not retry or work around this. " +
  "Offer the operator a draft in chat (who, what, and the exact wording) and wait for them to send it, " +
  "or to allow writes on this connector.";

/** Decide an MCP hook call on an OAuth connector. Returns null when this policy does not apply. */
export function decideOauthConnectorHook(input: OauthHookInput): HookDecision | null {
  const payload = (input.payload && typeof input.payload === "object" ? input.payload : {}) as Record<string, unknown>;
  const event = String(input.event || payload.hook_event_name || payload.hookEventName || "");
  if (!isMcpHookEvent(event, payload)) return null;
  const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  const cwd = String(input.cwd || payload.cwd || (typeof roots[0] === "string" ? roots[0] : "") || "");
  let bot = findBotForCwd(cwd);
  if (!bot && input.botId) bot = { id: String(input.botId), name: "" };
  if (!bot) return null;
  const tool = String(input.tool || payload.tool_name || payload.toolName || payload.tool || "").trim();
  const server = mcpServerName(payload);
  if (isHomebaseCustomMcp(server)) return null; // Home Base's own tools — not a connector send
  const conn = connectorFor(bot.id, server, tool, payload);
  if (conn && !isOauthConnector(conn)) return null; // draft-card gate handles non-OAuth sends
  if (!conn || !conn.enabled) {
    // H8: unmatched MCP on a bot run fails closed (no annotations, no cwd in the real payload).
    return {
      permission: "deny",
      user_message: "Blocked: MCP call did not match a known connector",
      agent_message: OAUTH_UNMATCHED_MCP_MESSAGE,
    };
  }
  const annotations = annotationsFrom(payload);
  if (!isWriteLikeTool(tool || server, annotations)) {
    return {
      permission: "allow",
      user_message: "Read-only OAuth connector tool",
      agent_message: "Allowed — read-only tool on an OAuth connector",
    };
  }
  if (conn.allowOauthWrites) {
    return {
      permission: "allow",
      user_message: "OAuth connector writes allowed by the operator",
      agent_message: "Allowed — the operator enabled write tools on this OAuth connector",
    };
  }
  return {
    permission: "deny",
    user_message: `Blocked write on OAuth connector "${conn.name}"`,
    agent_message: OAUTH_WRITE_BLOCKED_AGENT_MESSAGE,
  };
}

/** Test seam: classify + allow-list without a hook payload. */
export function evaluateOauthConnectorTool(opts: {
  connector: Pick<BotConnector, "oauthClientId" | "allowOauthWrites" | "name" | "enabled">;
  tool: string;
  annotations?: ToolAnnotations;
}): HookDecision | null {
  if (!isOauthConnector(opts.connector) || opts.connector.enabled === false) return null;
  if (!isWriteLikeTool(opts.tool, opts.annotations)) {
    return {
      permission: "allow",
      user_message: "Read-only OAuth connector tool",
      agent_message: "Allowed — read-only tool on an OAuth connector",
    };
  }
  if (opts.connector.allowOauthWrites) {
    return {
      permission: "allow",
      user_message: "OAuth connector writes allowed by the operator",
      agent_message: "Allowed — the operator enabled write tools on this OAuth connector",
    };
  }
  return {
    permission: "deny",
    user_message: `Blocked write on OAuth connector "${opts.connector.name}"`,
    agent_message: OAUTH_WRITE_BLOCKED_AGENT_MESSAGE,
  };
}
