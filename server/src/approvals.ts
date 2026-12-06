import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";

const SECRET_PATH = join(RUNTIME_DIR, "hook_secret");

let policy: "ask" | "auto" = "ask";

/** Safe connector sign-in card fields (names only — never secret values). */
export type ApprovalConnectorMeta = {
  botId?: string;
  connectorId?: string;
  connectorName?: string;
  transport?: string;
  missingSecrets?: string[];
};

/** 1.27 — an outgoing-send draft shown on a card (what will go out, exactly). */
export type ApprovalDraftMeta = {
  draftId: string;
  botId?: string;
  botName?: string;
  connectorName?: string;
  toolName?: string;
  /** Labelled values of the draft (To / Subject / Message …), clipped. */
  fields: Array<{ label: string; value: string }>;
  /** Epoch ms after which the draft expires (final, never retried). */
  expiresAt?: number;
};

type Pending = {
  id: string;
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  chatId?: string;
  createdAt: number;
  /** mcp_auth card metadata (secret names only). */
  connector?: ApprovalConnectorMeta;
  draft?: ApprovalDraftMeta;
  resolve: (r: {
    permission: string;
    user_message: string;
    agent_message: string;
  }) => void;
  timer: ReturnType<typeof setTimeout>;
};

const pending = new Map<string, Pending>();

export function ensureHookSecret(): string {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  if (existsSync(SECRET_PATH)) {
    const val = readFileSync(SECRET_PATH, "utf8").trim();
    if (val) return val;
  }
  const val = randomBytes(24).toString("hex");
  writeFileSync(SECRET_PATH, val, { mode: 0o600 });
  chmodSync(SECRET_PATH, 0o600);
  return val;
}

export function verifySecret(provided: string): boolean {
  const expected = ensureHookSecret();
  return Boolean(provided) && provided === expected;
}

export function getPolicy(): "ask" | "auto" {
  return policy;
}

export function setPolicy(p: string): "ask" | "auto" {
  policy = p === "auto" ? "auto" : "ask";
  return policy;
}

export function listPending(): Array<{
  id: string;
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  chatId?: string;
  createdAt: number;
  connector?: ApprovalConnectorMeta;
  draft?: ApprovalDraftMeta;
}> {
  return [...pending.values()].map(
    ({ id, kind, tool, detail, command, cwd, agentId, chatId, createdAt, connector, draft }) => ({
      id,
      kind,
      tool,
      detail,
      command,
      cwd,
      agentId,
      chatId,
      createdAt,
      ...(connector ? { connector } : {}),
      ...(draft ? { draft } : {}),
    }),
  );
}

export function resolveApproval(id: string, allow: boolean): boolean {
  const p = pending.get(id);
  if (!p) return false;
  clearTimeout(p.timer);
  pending.delete(id);
  p.resolve(
    allow
      ? {
          permission: "allow",
          user_message: "Allowed in Home Base Chat",
          agent_message: "Allowed",
        }
      : {
          permission: "deny",
          user_message: "Denied in Home Base Chat",
          agent_message: "Denied by user",
        },
  );
  return true;
}

/** Ask Chat UI when listeners exist; auto-allow when policy is auto or nobody is watching. */
export async function requestApproval(opts: {
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  /**
   * 1.27 — bot runs fail CLOSED: with nobody watching, the ask is denied
   * instead of auto-allowed (Agent chat keeps the old fail-open behaviour).
   */
  failClosedWithoutListener?: boolean;
}): Promise<{ permission: string; user_message: string; agent_message: string }> {
  // Mode switches + browser login assists must always get an explicit human OK.
  const forceAsk =
    opts.kind === "mode_switch" || opts.kind === "browser_assist";

  if (policy === "auto" && !forceAsk) {
    return {
      permission: "allow",
      user_message: "Auto-run tools enabled",
      agent_message: "Auto-run tools enabled",
    };
  }

  // Lazy import avoids circular init with cursor.ts
  const { cursorSubscriberCount, broadcastAllCursor } = await import("./cursor");
  let browserViewers = 0;
  if (opts.kind === "browser_assist") {
    try {
      const { browserViewerCount } = await import("./browser_session");
      browserViewers = browserViewerCount();
    } catch {
      /* ignore */
    }
  }
  const listeners = cursorSubscriberCount() + browserViewers;
  if (listeners === 0 && opts.failClosedWithoutListener) {
    return {
      permission: "deny",
      user_message: "Nobody is watching Home Base — denied (bot actions fail closed)",
      agent_message:
        "Denied: the operator is not watching, and bot actions that need approval fail closed. " +
        "Say what you need approved and ask again when the operator is back.",
    };
  }
  if (listeners === 0 && !forceAsk) {
    return {
      permission: "allow",
      user_message: "No Chat listener — allowed (ask policy fail-open)",
      agent_message: "Allowed without UI listener",
    };
  }
  if (listeners === 0 && forceAsk) {
    return {
      permission: "deny",
      user_message:
        opts.kind === "browser_assist"
          ? "No Chat listener — cannot wait for login/assist"
          : "No Chat listener — cannot confirm mode switch",
      agent_message:
        opts.kind === "browser_assist"
          ? "Denied — open Chat Browser dock to Done/Cancel"
          : "Denied — open Chat to Switch/Stay",
    };
  }

  const id = randomBytes(8).toString("hex");
  const createdAt = Date.now() / 1000;
  const payload = {
    type: "approval",
    id,
    kind: opts.kind || "tool",
    tool: opts.tool || "tool",
    detail: opts.detail || "",
    command: opts.command,
    cwd: opts.cwd,
    agentId: opts.agentId,
    createdAt,
  };
  broadcastAllCursor(payload);

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      broadcastAllCursor({ type: "approval-resolved", id, timedOut: true });
      resolve({
        permission: "deny",
        user_message: "Approval timed out",
        agent_message: "Denied — approval timed out",
      });
    }, 560_000);
    pending.set(id, {
      id,
      kind: String(opts.kind || "tool"),
      tool: String(opts.tool || "tool"),
      detail: String(opts.detail || ""),
      command: opts.command,
      cwd: opts.cwd,
      agentId: opts.agentId,
      createdAt,
      resolve,
      timer,
    });
  });
}

/**
 * Non-blocking operator approval (1.26 MCP sign-in cards). Unlike
 * requestApproval this never auto-allows (no "auto" policy, no fail-open when
 * nobody is watching): it only records a pending card and calls `onResolve`
 * when the operator answers. Times out to deny.
 */
export function registerOperatorApproval(
  opts: {
    kind: string;
    tool: string;
    detail: string;
    chatId?: string;
    agentId?: string;
    /** mcp_auth: connector id/name/transport + missing secret NAMES only. */
    connector?: ApprovalConnectorMeta;
    /** connector_send: the draft being approved (shown on the card). */
    draft?: ApprovalDraftMeta;
  },
  /** `reason` is "timeout" when the card expired (final, same as a decline). */
  onResolve: (allow: boolean, reason?: "timeout") => void,
  timeoutMs = 30 * 60_000,
): string {
  const id = randomBytes(8).toString("hex");
  const createdAt = Date.now() / 1000;
  const connector = sanitizeConnectorMeta(opts.connector);
  const draft = sanitizeDraftMeta(opts.draft, Date.now() + timeoutMs);
  const timer = setTimeout(() => {
    if (!pending.has(id)) return;
    pending.delete(id);
    void import("./cursor")
      .then(({ broadcastAllCursor }) =>
        broadcastAllCursor({ type: "approval-resolved", id, timedOut: true }),
      )
      .catch(() => undefined);
    onResolve(false, "timeout");
  }, timeoutMs);
  pending.set(id, {
    id,
    kind: opts.kind,
    tool: opts.tool,
    detail: opts.detail,
    agentId: opts.agentId,
    chatId: opts.chatId,
    createdAt,
    ...(connector ? { connector } : {}),
    ...(draft ? { draft } : {}),
    resolve: (r) => onResolve(r.permission === "allow"),
    timer,
  });
  void import("./cursor")
    .then(({ broadcastAllCursor }) =>
      broadcastAllCursor({
        type: "approval",
        id,
        kind: opts.kind,
        tool: opts.tool,
        detail: opts.detail,
        chatId: opts.chatId,
        agentId: opts.agentId,
        createdAt,
        ...(connector ? { connector } : {}),
        ...(draft ? { draft } : {}),
      }),
    )
    .catch(() => undefined);
  return id;
}

/** Drop anything that is not a safe name/id string list. */
function sanitizeConnectorMeta(raw: ApprovalConnectorMeta | undefined): ApprovalConnectorMeta | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const missingSecrets = Array.isArray(raw.missingSecrets)
    ? [...new Set(raw.missingSecrets.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean))]
    : undefined;
  const out: ApprovalConnectorMeta = {
    ...(raw.botId ? { botId: String(raw.botId).slice(0, 64) } : {}),
    ...(raw.connectorId ? { connectorId: String(raw.connectorId).slice(0, 64) } : {}),
    ...(raw.connectorName ? { connectorName: String(raw.connectorName).slice(0, 64) } : {}),
    ...(raw.transport ? { transport: String(raw.transport).slice(0, 16) } : {}),
    ...(missingSecrets?.length ? { missingSecrets } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

const DRAFT_VALUE_MAX = 4000;
function sanitizeDraftMeta(raw: ApprovalDraftMeta | undefined, expiresAt: number): ApprovalDraftMeta | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const fields = (Array.isArray(raw.fields) ? raw.fields : [])
    .slice(0, 14)
    .map((f) => ({
      label: String(f?.label ?? "").slice(0, 40),
      value: String(f?.value ?? "").slice(0, DRAFT_VALUE_MAX),
    }))
    .filter((f) => f.label);
  return {
    draftId: String(raw.draftId || "").slice(0, 40),
    ...(raw.botId ? { botId: String(raw.botId).slice(0, 64) } : {}),
    ...(raw.botName ? { botName: String(raw.botName).slice(0, 80) } : {}),
    ...(raw.connectorName ? { connectorName: String(raw.connectorName).slice(0, 64) } : {}),
    ...(raw.toolName ? { toolName: String(raw.toolName).slice(0, 96) } : {}),
    fields,
    expiresAt,
  };
}
