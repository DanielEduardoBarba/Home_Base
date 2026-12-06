import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import {
  findPendingParkedAsk,
  getUnattendedCard,
  listPendingUnattendedCards,
  patchUnattendedCard,
  releaseCurrentRun,
  releaseParkedRun,
  runUnattendedActionOnce,
  saveUnattendedCard,
  unattendedHoldMs,
  type UnattendedCard,
} from "./unattended_approvals";
import { consumeApprovalToken } from "./approval_tokens";

const POLICY_PATH = join(RUNTIME_DIR, "approval_policy.json");

/** 1.27: the ask/auto setting lives on disk, so a restart or deploy doesn't silently flip it back to "ask". */
function loadPolicy(): "ask" | "auto" {
  try {
    if (existsSync(POLICY_PATH)) {
      const raw = JSON.parse(readFileSync(POLICY_PATH, "utf8")) as { policy?: unknown };
      if (raw?.policy === "auto") return "auto";
    }
  } catch {
    /* default */
  }
  return "ask";
}

let policy: "ask" | "auto" = loadPolicy();

function savePolicy(p: "ask" | "auto"): void {
  try {
    ensureRuntimeDirs();
    mkdirSync(RUNTIME_DIR, { recursive: true });
    writeFileSync(POLICY_PATH, JSON.stringify({ policy: p, savedAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
  } catch {
    /* in-memory still applies */
  }
}

/** Test hook: re-read the saved policy, as after a restart. */
export function _reloadApprovalPolicyForTests(): "ask" | "auto" {
  policy = loadPolicy();
  return policy;
}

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
  unattended?: boolean;
  expiresAt?: number;
  resolve: (r: {
    permission: string;
    user_message: string;
    agent_message: string;
  }) => void;
  timer: ReturnType<typeof setTimeout>;
};

const pending = new Map<string, Pending>();

export { ensureAdminSecret as ensureHookSecret, verifyAdminSecret as verifySecret } from "./internal_secrets";

export function getPolicy(): "ask" | "auto" {
  return policy;
}

export function setPolicy(p: string): "ask" | "auto" {
  policy = p === "auto" ? "auto" : "ask";
  savePolicy(policy);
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
  unattended?: boolean;
  expiresAt?: number;
}> {
  ensureHydrated();
  return [...pending.values()].map(
    ({ id, kind, tool, detail, command, cwd, agentId, chatId, createdAt, connector, draft, unattended, expiresAt }) => ({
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
      ...(unattended ? { unattended: true, expiresAt } : {}),
    }),
  );
}

export function resolveApproval(id: string, allow: boolean): boolean {
  ensureHydrated();
  const p = pending.get(id);
  const stored = getUnattendedCard(id);
  if (!p && !stored) return false;
  if (stored && stored.status !== "pending") return false;
  if (p) {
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
  }
  if (stored) {
    if (!allow) {
      patchUnattendedCard(id, { status: "declined" });
      return true;
    }
    patchUnattendedCard(id, { status: "allowed" });
    void runUnattendedActionOnce(id).catch(() => undefined);
  }
  return true;
}


/** Parked (24h on-disk) and still-pending live cards, for the operator MCP read tool. */
export function listParkedAndPendingApprovals(): Array<{
  id: string;
  bot: string | null;
  botId?: string;
  command: string;
  tool: string;
  detail: string;
  state: string;
  createdAt: number;
  expiresAt: number | null;
  chatId?: string;
  projectId?: string;
}> {
  const { scrubSecretShapes } = require("./bot_chat_read") as typeof import("./bot_chat_read");
  const { getBot } = require("./bots") as typeof import("./bots");
  const scrub = (v: unknown) => scrubSecretShapes(String(v || ""));
  const out: Array<{
    id: string;
    bot: string | null;
    botId?: string;
    command: string;
    tool: string;
    detail: string;
    state: string;
    createdAt: number;
    expiresAt: number | null;
    chatId?: string;
    projectId?: string;
  }> = [];
  const seen = new Set<string>();
  const add = (c: {
    id: string;
    botId?: string;
    command?: string;
    tool?: string;
    detail?: string;
    status?: string;
    createdAt: number;
    expiresAt?: number;
    chatId?: string;
    projectId?: string;
  }) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    const botId = c.botId;
    const bot = botId ? getBot(botId) : undefined;
    out.push({
      id: c.id,
      bot: bot?.name ?? (botId || null),
      ...(botId ? { botId } : {}),
      command: scrub(c.command || ""),
      tool: scrub(c.tool || "tool"),
      detail: scrub(c.detail || ""),
      state: c.status || "pending",
      createdAt: c.createdAt,
      expiresAt: c.expiresAt ?? null,
      ...(c.chatId ? { chatId: c.chatId } : {}),
      ...(c.projectId ? { projectId: c.projectId } : {}),
    });
  };
  for (const c of listPendingUnattendedCards()) add(c);
  for (const c of listPending()) add({ ...c, status: "pending" });
  return out;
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
  /** 1.27: a routine / trigger / worker / MCP start — 24h card, no process held. */
  unattended?: boolean;
  /** 1.27 Lows: the command touches .cursor/ or .claude/ — never auto-allowed (a human decides). */
  protectedConfig?: boolean;
  projectId?: string;
  chatId?: string;
  botId?: string;
  workerId?: string;
  sourceLabel?: string;
}): Promise<{ permission: string; user_message: string; agent_message: string }> {
  // Mode switches + browser login assists must always get an explicit human OK.
  const forceAsk =
    opts.kind === "mode_switch" || opts.kind === "browser_assist";

  // 1.27 (H4): a one-time token minted when the operator approved this exact action.
  if (!forceAsk && (opts.kind === "shell" || opts.kind === "tool")) {
    const hit = consumeApprovalToken({
      kind: opts.kind,
      tool: opts.tool,
      command: opts.command,
      detail: opts.detail,
      botId: opts.botId,
    });
    if (hit) {
      try {
        const { noteApprovedCallMade } = await import("./unattended_approvals");
        noteApprovedCallMade(hit.cardId);
      } catch {
        /* the allow stands; the card settles when the run does */
      }
      return {
        permission: "allow",
        user_message: "Approved by the operator (one time)",
        agent_message: "Allowed once — the operator approved this exact action",
      };
    }
  }

  if (policy === "auto" && !forceAsk && !opts.protectedConfig) {
    return {
      permission: "allow",
      user_message: "Auto-run tools enabled",
      agent_message: "Auto-run tools enabled",
    };
  }

  if (opts.unattended && !forceAsk) {
    return await parkUnattendedApproval(opts);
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
  // 1.27.1: a bot ask with nobody watching parks a 24h on-disk card (same as the
  // no-UI "ask" path). The old in-process ~560s wait looked like a hang: no disk
  // card, and session_output cannot see Cursor chats.
  // 1.27 Lows: the no-listener fail-open never applies to an empty/unreadable request
  // (nothing to show a human) or to a command touching .cursor/.claude.
  const emptyRequest = !String(opts.command || "").trim() && !String(opts.detail || "").trim() && (!opts.tool || opts.tool === "tool");
  if (listeners === 0 && !forceAsk && (emptyRequest || opts.protectedConfig)) {
    return {
      permission: "deny",
      user_message: emptyRequest ? "Blocked: empty or unreadable approval request" : "Blocked: changes to .cursor/.claude need a human (no Chat open)",
      agent_message: "Denied by Home Base; do not retry silently.",
    };
  }
  if (listeners === 0 && !forceAsk) {
    // 1.27 (B): under the "ask" policy nothing is allowed while no UI is connected. Hold a
    // card exactly like an unattended run: 24 h, saved to disk, survives a restart, the
    // operator is notified. If the card cannot be queued, deny.
    try {
      if (parkFailureForTests) {
        const e = parkFailureForTests;
        parkFailureForTests = null;
        throw e;
      }
      return await parkUnattendedApproval(opts);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      const what = String(opts.command || opts.detail || opts.tool || "an action").slice(0, 200);
      try {
        const { pushNotification } = await import("./notifications");
        pushNotification(
          "A bot's approval could not be queued",
          `${what} was denied because the approval card could not be saved (${why}). That is final.`,
          { level: "error", category: "approval", meta: { tool: opts.tool } },
        );
      } catch {
        /* still deny */
      }
      return {
        permission: "deny",
        user_message: "Blocked: no Chat is open and the approval could not be queued",
        agent_message:
          "Denied by Home Base: nobody is watching and the approval card could not be saved" +
          ` (${why}). Do not retry silently.`,
      };
    }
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

let parkFailureForTests: Error | null = null;
/** Tests only: make the next no-listener park fail (the ask must then be denied). */
export function _failNextParkForTests(e: Error | null): void {
  parkFailureForTests = e;
}

let unattendedWaitOverride: number | null = null;
export function _setUnattendedWaitForTests(ms: number | null): void {
  unattendedWaitOverride = ms;
}
/** How long an unattended bot ask waits for the operator (the hook script gives up at ~590s). */
export function unattendedWaitMs(): number {
  if (unattendedWaitOverride != null) return unattendedWaitOverride;
  const n = Math.floor(Number(process.env.HOMEBASE_UNATTENDED_APPROVAL_WAIT_MS));
  return Number.isFinite(n) && n > 0 ? Math.min(580_000, Math.max(1_000, n)) : 560_000;
}

/**
 * 1.27 — a bot (routine, trigger, worker, MCP-driven or chat run) needs an
 * approval while nobody has Home Base open. Never denied silently: a pending
 * card is queued (it shows the moment the operator opens Home Base), the
 * operator is notified, and the run waits. Answer, decline or expiry is final.
 */
async function queueUnattendedApproval(opts: {
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
}): Promise<{ permission: string; user_message: string; agent_message: string }> {
  const id = randomBytes(8).toString("hex");
  const createdAt = Date.now() / 1000;
  const waitMs = unattendedWaitMs();
  const what = String(opts.command || opts.detail || opts.tool || "an action").slice(0, 200);
  const notify = async (title: string, body: string, level: string) => {
    try {
      const { pushNotification } = await import("./notifications");
      pushNotification(title, body, { level, category: "approval", meta: { approvalId: id, tool: opts.tool } });
    } catch {
      /* ignore */
    }
  };
  const { broadcastAllCursor } = await import("./cursor");
  broadcastAllCursor({
    type: "approval",
    id,
    kind: opts.kind || "tool",
    tool: opts.tool || "tool",
    detail: opts.detail || "",
    command: opts.command,
    cwd: opts.cwd,
    agentId: opts.agentId,
    createdAt,
    unattended: true,
  });
  void notify("A bot is waiting for your approval", `${what} — open Home Base to approve or decline. It waits ${Math.round(waitMs / 60_000)} min, then expires (final).`, "warn");
  return await new Promise((resolve) => {
    const timer = setTimeout(async () => {
      if (!pending.delete(id)) return;
      broadcastAllCursor({ type: "approval-resolved", id, timedOut: true });
      await notify("A bot's approval expired", `${what} was not answered in time and was denied. That is final; the bot was told.`, "error");
      resolve({
        permission: "deny",
        user_message: "Approval expired while nobody was watching — denied",
        agent_message:
          "Denied: the operator did not answer in time, so this expired. That is final: do not retry it. " +
          "Tell the operator what you needed and let them decide.",
      });
    }, waitMs);
    pending.set(id, {
      id,
      kind: String(opts.kind || "tool"),
      tool: String(opts.tool || "tool"),
      detail: String(opts.detail || ""),
      command: opts.command,
      cwd: opts.cwd,
      agentId: opts.agentId,
      createdAt,
      resolve: (r) =>
        resolve(
          r.permission === "allow"
            ? r
            : {
                ...r,
                agent_message: "Denied by the operator. That is final: do not retry it or work around it. Tell them what you could not do.",
              },
        ),
      timer,
    });
  });
}


/**
 * 1.27 — unattended (routine, trigger, worker, MCP start): write the card and
 * the exact action to disk, keep it pending 24 hours (survives a restart),
 * release the current run so it does not hold a worker slot, and return at
 * once. Approving resumes or reruns that action once; decline or expiry is final.
 */
async function parkUnattendedApproval(opts: {
  kind: string;
  tool: string;
  detail: string;
  command?: string;
  cwd?: string;
  agentId?: string;
  chatId?: string;
  projectId?: string;
  botId?: string;
  workerId?: string;
  sourceLabel?: string;
}): Promise<{ permission: string; user_message: string; agent_message: string }> {
  let botId = opts.botId;
  if (!botId && opts.cwd) {
    try {
      const { findBotByWorkspacePath } = await import("./bots");
      botId = findBotByWorkspacePath(opts.cwd)?.id;
    } catch {
      /* ignore */
    }
  }
  const existing = findPendingParkedAsk({
    botId,
    command: opts.command,
    tool: opts.tool,
    detail: opts.detail,
  });
  if (existing) {
    // Same bot, same normalized command or tool call, card still waiting: reuse it.
    // No new card, no second notification, and do not touch the existing card
    // (no workerId patch, no cancel of its chat). Release only this caller's run.
    void releaseCurrentRun({ projectId: opts.projectId, chatId: opts.chatId });
    return {
      permission: "deny",
      user_message: "Waiting for the operator (up to 24 hours) — the run was released so it does not hold a slot",
      agent_message:
        "This action is waiting for the operator for up to 24 hours (the card survives a Home Base restart). " +
        "Do not retry it or work around it. If they approve, Home Base will resume and run that exact action once; " +
        "if they decline or it expires, that is final. Tell them what you needed.",
    };
  }
  const card = saveUnattendedCard({
    kind: opts.kind,
    tool: opts.tool,
    detail: opts.detail,
    command: opts.command,
    cwd: opts.cwd,
    agentId: opts.agentId,
    chatId: opts.chatId,
    projectId: opts.projectId,
    botId,
    workerId: opts.workerId,
    sourceLabel: opts.sourceLabel,
  });
  attachPersistedCard(card);
  try {
    const { broadcastAllCursor } = await import("./cursor");
    broadcastAllCursor({
      type: "approval",
      id: card.id,
      kind: card.kind,
      tool: card.tool,
      detail: card.detail,
      command: card.command,
      cwd: card.cwd,
      agentId: card.agentId,
      chatId: card.chatId,
      createdAt: card.createdAt,
      unattended: true,
      expiresAt: card.expiresAt,
    });
  } catch {
    /* ignore */
  }
  try {
    const { pushNotification } = await import("./notifications");
    const what = String(opts.command || opts.detail || opts.tool || "an action").slice(0, 200);
    pushNotification(
      "A bot is waiting for your approval",
      `${what} — open Home Base to approve or decline. This stays pending for 24 hours and survives a restart. Approving runs it once; declining or expiry is final.`,
      { level: "warn", category: "approval", meta: { approvalId: card.id, tool: opts.tool } },
    );
  } catch {
    /* ignore */
  }
  void releaseParkedRun(card);
  return {
    permission: "deny",
    user_message: "Waiting for the operator (up to 24 hours) — the run was released so it does not hold a slot",
    agent_message:
      "This action is waiting for the operator for up to 24 hours (the card survives a Home Base restart). " +
      "Do not retry it or work around it. If they approve, Home Base will resume and run that exact action once; " +
      "if they decline or it expires, that is final. Tell them what you needed.",
  };
}

function attachPersistedCard(card: UnattendedCard): void {
  if (pending.has(card.id) || card.status !== "pending") return;
  const remain = Math.max(1, card.expiresAt - Date.now());
  const timer = setTimeout(() => {
    if (!pending.delete(card.id)) return;
    const latest = getUnattendedCard(card.id);
    if (latest && latest.status === "pending") patchUnattendedCard(card.id, { status: "expired" });
    void import("./cursor")
      .then(({ broadcastAllCursor }) => broadcastAllCursor({ type: "approval-resolved", id: card.id, timedOut: true }))
      .catch(() => undefined);
    void import("./notifications")
      .then(({ pushNotification }) =>
        pushNotification(
          "A bot's approval expired",
          `${String(card.command || card.detail || card.tool).slice(0, 200)} was not answered in 24 hours and was denied. That is final.`,
          { level: "error", category: "approval", meta: { approvalId: card.id, tool: card.tool } },
        ),
      )
      .catch(() => undefined);
  }, remain);
  (timer as { unref?: () => void }).unref?.();
  pending.set(card.id, {
    id: card.id,
    kind: card.kind,
    tool: card.tool,
    detail: card.detail,
    command: card.command,
    cwd: card.cwd,
    agentId: card.agentId,
    chatId: card.chatId,
    createdAt: card.createdAt,
    unattended: true,
    expiresAt: card.expiresAt,
    resolve: () => undefined, // no in-process waiter; approve/decline only mutates the store and runs the action
    timer,
  });
}

let hydrated = false;
function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  hydrateUnattendedApprovals();
}

/** Re-read pending 24h cards from disk (as after a restart) and put them back in the in-memory list. */
export function hydrateUnattendedApprovals(): void {
  hydrated = true;
  for (const [id, p] of [...pending.entries()]) {
    if (p.unattended) {
      clearTimeout(p.timer);
      pending.delete(id);
    }
  }
  for (const card of listPendingUnattendedCards()) attachPersistedCard(card);
}

/** Test seam: drop in-memory pending state and rehydrate from the store, like a process restart. */
export function _reloadUnattendedApprovalsForTests(): void {
  for (const [id, p] of [...pending.entries()]) {
    clearTimeout(p.timer);
    pending.delete(id);
  }
  hydrated = false;
  hydrateUnattendedApprovals();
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
