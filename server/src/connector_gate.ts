/**
 * 1.27 — draft step for connector sends.
 *
 * A bot's connectors (MCP servers) are not handed to the agent directly. Home
 * Base fronts each one with a gate: an MCP endpoint on this server that lists
 * the upstream tools unchanged and forwards every call, EXCEPT calls that send
 * something to the outside world (email, Slack/chat, SMS, posts, replies …).
 * Those are never forwarded. Instead a draft card is shown to the operator:
 *
 *   - Approve → Home Base sends exactly that draft (the stored arguments),
 *     once. The bot is told the outcome.
 *   - Decline, or the card expiring → final. The same send is refused if the
 *     bot tries it again (and rewording is called out to the operator).
 *   - Nobody watching Home Base → fails closed: nothing sent, no card.
 *
 * Not gateable: OAuth connectors (the SDK holds their tokens, so Home Base
 * cannot call them itself). Those stay direct and are reported as such.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { RUNTIME_DIR, bindHost, bindPort, ensureRuntimeDirs } from "./config";
import { registerOperatorApproval, type ApprovalDraftMeta } from "./approvals";
import { ensureGateSecret } from "./internal_secrets";
import { appendTrace } from "./trace";

const STORE_PATH = join(RUNTIME_DIR, "connector_drafts.json");
const BOOT_ID = randomBytes(6).toString("hex");
const KEEP_MS = 7 * 86_400_000;
const KEEP_MAX = 200;
export const DRAFT_TTL_MS = 30 * 60_000;
/** The same send, already sent: refuse a repeat inside this window. */
export const RESEND_GUARD_MS = 10 * 60_000;
const FINAL_MS = 24 * 3_600_000;

export const GATE_HEADER = "x-hb-gate";

export function gateEnabled(): boolean {
  return process.env.HOMEBASE_CONNECTOR_GATE !== "0";
}

// ---- which tools send ------------------------------------------------------

const READ_FIRST = new Set([
  "get", "list", "read", "search", "find", "fetch", "query", "lookup", "describe", "check", "view",
  "show", "count", "download", "export", "retrieve", "browse", "watch", "draft", "drafts", "peek", "status",
]);
const STRONG = new Set([
  "send", "post", "publish", "reply", "forward", "tweet", "broadcast", "announce", "sms", "dm",
  "notify", "share", "invite", "respond", "comment", "comments", "postmessage",
]);
const WRITE_VERBS = new Set(["create", "write", "add", "new", "compose", "submit", "push", "deliver"]);
const MESSAGE_NOUNS = new Set(["message", "messages", "msg", "email", "mail", "text", "chat", "whatsapp", "slack", "telegram"]);

export function toolTokens(name: string): string[] {
  return String(name || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** True when a connector tool sends something outside (so it needs a draft card). */
export function isSendLikeTool(name: string, annotations?: { readOnlyHint?: boolean } | null): boolean {
  const extra = (process.env.HOMEBASE_CONNECTOR_GATE_EXTRA || "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(name)) return true;
  if (annotations?.readOnlyHint === true) return false;
  const tokens = toolTokens(name);
  if (!tokens.length) return false;
  if (READ_FIRST.has(tokens[0]!)) return false;
  if (tokens.some((t) => STRONG.has(t))) return true;
  const hasWrite = tokens.some((t) => WRITE_VERBS.has(t));
  const hasNoun = tokens.some((t) => MESSAGE_NOUNS.has(t));
  const isDraft = tokens.includes("draft") || tokens.includes("drafts");
  return hasWrite && hasNoun && !isDraft;
}

// ---- gate token + URL ------------------------------------------------------

export function gateToken(botId: string, connector: string): string {
  return createHmac("sha256", ensureGateSecret()).update(`gate:${botId}:${connector}`).digest("hex");
}

export function verifyGateToken(botId: string, connector: string, provided: string): boolean {
  const a = Buffer.from(gateToken(botId, connector));
  const b = Buffer.from(String(provided || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when `provided` is a connector-gate token for any current bot connector (a "bot token"). */
export function isAnyGateToken(provided: string): boolean {
  const raw = String(provided || "").trim();
  if (!/^[0-9a-f]{64}$/i.test(raw)) return false;
  try {
    const { listBotRoster } = require("./bots") as { listBotRoster: (opts?: { includeHidden?: boolean }) => { bots: Array<{ id: string }> } };
    const { listBotConnectors } = require("./bot_connectors") as { listBotConnectors: (botId: string) => Array<{ name: string }> };
    for (const b of listBotRoster({ includeHidden: true }).bots) {
      for (const c of listBotConnectors(b.id)) {
        if (c?.name && verifyGateToken(b.id, c.name, raw)) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function gateBaseUrl(): string {
  const h = bindHost();
  const host = !h || h === "0.0.0.0" || h === "::" ? "127.0.0.1" : h;
  return `http://${host}:${bindPort()}`;
}

/** What replaces a connector in the SDK's mcpServers. */
export function gatedServerConfig(botId: string, connector: string, baseUrl = gateBaseUrl()) {
  return {
    type: "http" as const,
    url: `${baseUrl}/api/internal/connector-gate/${encodeURIComponent(botId)}/${encodeURIComponent(connector)}`,
    headers: { [GATE_HEADER]: gateToken(botId, connector) },
  };
}

// ---- drafts store ----------------------------------------------------------

export type DraftStatus = "pending" | "sending" | "sent" | "failed" | "declined" | "expired";

export type ConnectorDraft = {
  id: string;
  boot: string;
  botId: string;
  botName?: string;
  connector: string;
  tool: string;
  args: Record<string, unknown>;
  hash: string;
  fields: Array<{ label: string; value: string }>;
  status: DraftStatus;
  createdAt: number;
  decidedAt?: number;
  result?: string;
  error?: string;
};

type Store = { version: 1; drafts: ConnectorDraft[] };

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return { version: 1, drafts: [] };
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (raw?.version === 1 && Array.isArray(raw.drafts)) {
      // A pending draft from another process lifetime can't be approved any more.
      for (const d of raw.drafts) {
        if (d.status === "pending" && d.boot !== BOOT_ID) {
          d.status = "expired";
          d.decidedAt = d.decidedAt || Date.now();
        }
        if (d.status === "sending" && d.boot !== BOOT_ID) {
          d.status = "failed";
          d.error = "interrupted by a Home Base restart — check the destination before sending again";
        }
      }
      return raw;
    }
  } catch {
    /* fallthrough */
  }
  return { version: 1, drafts: [] };
}

function writeStore(s: Store): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const cutoff = Date.now() - KEEP_MS;
  s.drafts = s.drafts.filter((d) => d.createdAt >= cutoff || d.status === "pending").slice(-KEEP_MAX);
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

function patchDraft(id: string, patch: Partial<ConnectorDraft>): ConnectorDraft | null {
  const s = readStore();
  const d = s.drafts.find((x) => x.id === id);
  if (!d) return null;
  Object.assign(d, patch);
  writeStore(s);
  return d;
}

export function listConnectorDrafts(botId?: string): ConnectorDraft[] {
  const all = readStore().drafts;
  return (botId ? all.filter((d) => d.botId === botId) : all).sort((a, b) => b.createdAt - a.createdAt);
}

export function getConnectorDraft(id: string, scopeBotId?: string): ConnectorDraft | null {
  const d = readStore().drafts.find((x) => x.id === id) || null;
  return d && scopeBotId && d.botId !== scopeBotId ? null : d;
}

/** Public shape: arguments and results are the bot's own text — clipped, never secrets (scrubbed on write). */
export function toPublicDraft(d: ConnectorDraft): Omit<ConnectorDraft, "args" | "boot"> {
  const { args: _a, boot: _b, ...rest } = d;
  return rest;
}

export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

export function draftHash(botId: string, connector: string, tool: string, args: unknown): string {
  return createHash("sha256").update(`${botId}\n${connector}\n${tool}\n${canonicalJson(args ?? {})}`).digest("hex");
}

// ---- what the card shows ---------------------------------------------------

const FIELD_ORDER: Array<[RegExp, string]> = [
  [/^(to|recipient|recipients|to_email|email|phone|number|channel|channel_id|channel_name|chat_id|user|user_id|thread|thread_ts|in_reply_to)$/i, "To"],
  [/^(cc|bcc)$/i, "Cc"],
  [/^(subject|title|name)$/i, "Subject"],
  [/^(body|text|message|content|html|markdown|comment|status|caption)$/i, "Message"],
];

function showValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) return v.join(", ");
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export function draftFields(args: Record<string, unknown>): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = [];
  const used = new Set<string>();
  for (const [re, base] of FIELD_ORDER) {
    for (const [k, v] of Object.entries(args || {})) {
      if (used.has(k) || !re.test(k) || v == null || v === "") continue;
      used.add(k);
      const dupe = out.some((f) => f.label === base);
      out.push({ label: dupe ? `${base} (${k})` : base, value: showValue(v) });
    }
  }
  for (const [k, v] of Object.entries(args || {})) {
    if (used.has(k) || v == null || v === "") continue;
    if (out.length >= 12) break;
    out.push({ label: k, value: showValue(v) });
  }
  return out.map((f) => ({ label: f.label.slice(0, 40), value: f.value.slice(0, 4000) }));
}

function cardDetail(botName: string, connector: string, tool: string, fields: Array<{ label: string; value: string }>): string {
  const lines = fields.map((f) => `${f.label}: ${f.value.length > 300 ? `${f.value.slice(0, 300)}…` : f.value}`);
  return [`${botName || "A bot"} wants to send something through "${connector}" (${tool}). Nothing has been sent.`, ...lines].join("\n");
}

// ---- watchers (fail closed when nobody is looking) -------------------------

let watcherCountOverride: (() => number) | null = null;
export function _setGateWatcherCountForTests(fn: (() => number) | null): void {
  watcherCountOverride = fn;
}
async function watcherCount(): Promise<number> {
  if (watcherCountOverride) return watcherCountOverride();
  const { cursorSubscriberCount } = await import("./cursor");
  return cursorSubscriberCount();
}

// ---- upstream connection ---------------------------------------------------

type UpstreamEntry = {
  client: Client;
  sig: string;
  tools: Map<string, { readOnlyHint?: boolean }>;
  idle: ReturnType<typeof setTimeout> | null;
};
const upstreams = new Map<string, UpstreamEntry>();
const IDLE_CLOSE_MS = 5 * 60_000;

export type UpstreamOverride = (botId: string, connector: string) => Promise<{
  client: Pick<Client, "listTools" | "callTool">;
}>;
let upstreamOverride: UpstreamOverride | null = null;
export function _setGateUpstreamForTests(fn: UpstreamOverride | null): void {
  upstreamOverride = fn;
}

function touch(key: string, e: UpstreamEntry): void {
  if (e.idle) clearTimeout(e.idle);
  e.idle = setTimeout(() => void closeUpstream(key), IDLE_CLOSE_MS);
  (e.idle as { unref?: () => void }).unref?.();
}

async function closeUpstream(key: string): Promise<void> {
  const e = upstreams.get(key);
  if (!e) return;
  upstreams.delete(key);
  if (e.idle) clearTimeout(e.idle);
  try {
    await e.client.close();
  } catch {
    /* ignore */
  }
}

export async function closeGateUpstreams(botId?: string): Promise<void> {
  for (const key of [...upstreams.keys()]) {
    if (!botId || key.startsWith(`${botId}:`)) await closeUpstream(key);
  }
}

async function connectUpstream(botId: string, connector: string): Promise<UpstreamEntry> {
  const bots = await import("./bots");
  const { resolveBotMcpServers } = await import("./bot_connectors");
  const bot = bots.getBot(botId);
  if (!bot) throw new Error("bot not found");
  const cfg = resolveBotMcpServers(botId, { workspacePath: bot.workspacePath })[connector];
  if (!cfg) throw new Error(`connector "${connector}" is not available (disabled, missing a secret, or removed)`);
  const sig = createHash("sha256").update(canonicalJson(cfg)).digest("hex");
  const key = `${botId}:${connector}`;
  const hit = upstreams.get(key);
  if (hit && hit.sig === sig) {
    touch(key, hit);
    return hit;
  }
  if (hit) await closeUpstream(key);
  const client = new Client({ name: "homebase-connector-gate", version: "1" }, { capabilities: {} });
  if (cfg.type === "stdio") {
    const { wrapArgvForProject, loginEnvForProject } = await import("./project_owner");
    const ws = bot.workspacePath || process.cwd();
    const argv = [cfg.command, ...(cfg.args || [])];
    const wrapped = wrapArgvForProject(argv, ws);
    const asOwner = wrapped.join("\0") !== argv.join("\0");
    await client.connect(
      new StdioClientTransport({
        command: wrapped[0]!,
        args: wrapped.slice(1),
        env: { ...(asOwner ? loginEnvForProject(ws) : {}), ...(cfg.env || {}) },
        cwd: cfg.cwd || ws,
        stderr: "ignore",
      }),
    );
  } else {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(cfg.url), {
        requestInit: { headers: { ...(cfg.headers || {}) } },
      }),
    );
  }
  const entry: UpstreamEntry = { client, sig, tools: new Map(), idle: null };
  upstreams.set(key, entry);
  touch(key, entry);
  return entry;
}

type ToolInfo = { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } & Record<string, unknown> } & Record<string, unknown>;

async function upstreamTools(botId: string, connector: string): Promise<ToolInfo[]> {
  if (upstreamOverride) {
    const { client } = await upstreamOverride(botId, connector);
    return ((await client.listTools()).tools || []) as unknown as ToolInfo[];
  }
  const e = await connectUpstream(botId, connector);
  const tools: ToolInfo[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i++) {
    const page = await e.client.listTools(cursor ? { cursor } : undefined);
    tools.push(...(page.tools as unknown as ToolInfo[]));
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  e.tools.clear();
  for (const t of tools) e.tools.set(t.name, { readOnlyHint: t.annotations?.readOnlyHint });
  return tools;
}

async function upstreamCall(botId: string, connector: string, name: string, args: Record<string, unknown>) {
  if (upstreamOverride) {
    const { client } = await upstreamOverride(botId, connector);
    return client.callTool({ name, arguments: args });
  }
  const e = await connectUpstream(botId, connector);
  return e.client.callTool({ name, arguments: args });
}

async function annotationsFor(botId: string, connector: string, name: string): Promise<{ readOnlyHint?: boolean } | undefined> {
  if (!upstreamOverride) {
    const e = upstreams.get(`${botId}:${connector}`);
    if (e?.tools.has(name)) return e.tools.get(name);
  }
  try {
    const t = (await upstreamTools(botId, connector)).find((x) => x.name === name);
    return t?.annotations;
  } catch {
    return undefined;
  }
}

// ---- the draft flow --------------------------------------------------------

export type GateOutcome = { text: string; isError: boolean; draftId?: string };

const refusal = (text: string): GateOutcome => ({ text, isError: true });

function resultText(res: unknown): string {
  const r = res as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
  const text = (r?.content || [])
    .map((c) => (c?.type === "text" ? String(c.text || "") : `[${c?.type || "content"}]`))
    .join("\n")
    .trim();
  return text;
}

let notifyOverride: ((d: ConnectorDraft, line: string) => void | Promise<void>) | null = null;
let ttlOverride: number | null = null;
export function _setGateTestHooks(h: { notify?: typeof notifyOverride; ttlMs?: number | null }): void {
  if ("notify" in h) notifyOverride = h.notify ?? null;
  if ("ttlMs" in h) ttlOverride = h.ttlMs ?? null;
}

async function notifyBot(d: ConnectorDraft, line: string): Promise<void> {
  if (notifyOverride) {
    await notifyOverride(d, line);
    return;
  }
  try {
    const bots = await import("./bots");
    if (!bots.getBot(d.botId)) return;
    await bots.botChatSend({
      botId: d.botId,
      prompt: `${line}\n(Draft ${d.id}: ${d.connector} · ${d.tool}.)`,
      sourceLabel: "Connector draft",
    });
  } catch (e) {
    appendTrace("warn", `connector draft ${d.id} bot notice failed: ${e instanceof Error ? e.message : e}`, "bots");
  }
}

async function scrub(botId: string, text: string): Promise<string> {
  try {
    const { scrubBotSecretValues } = await import("./bot_secrets");
    return scrubBotSecretValues(botId, text);
  } catch {
    return text;
  }
}

/** Run an approved draft: exactly once, with exactly the stored arguments. */
async function sendApprovedDraft(id: string): Promise<void> {
  const s = readStore();
  const d = s.drafts.find((x) => x.id === id);
  // Only a draft that is still pending can start sending (once).
  if (!d || d.status !== "pending") return;
  d.status = "sending";
  d.decidedAt = Date.now();
  writeStore(s);
  try {
    const res = await upstreamCall(d.botId, d.connector, d.tool, d.args);
    const text = (await scrub(d.botId, resultText(res))).slice(0, 1000);
    if ((res as { isError?: boolean }).isError) {
      patchDraft(id, { status: "failed", error: text || "the connector reported an error" });
      await notifyBot(d, `The operator approved your draft, but the send failed: ${text || "the connector reported an error"}. Tell them; don't resend without asking.`);
    } else {
      patchDraft(id, { status: "sent", result: text || "sent" });
      await notifyBot(d, `The operator approved your draft and it was sent.${text ? ` Connector said: ${text}` : ""}`);
    }
  } catch (e) {
    const msg = (await scrub(d.botId, e instanceof Error ? e.message : String(e))).slice(0, 300);
    patchDraft(id, { status: "failed", error: msg });
    await notifyBot(d, `The operator approved your draft, but the send failed: ${msg}. Tell them; don't resend without asking.`);
  }
}

/** A bot called a send-like connector tool. Never forwards; makes (or refuses) a draft. */
export async function submitConnectorDraft(
  ctx: { botId: string; connector: string },
  tool: string,
  args: Record<string, unknown>,
): Promise<GateOutcome> {
  const { botId, connector } = ctx;
  const hash = draftHash(botId, connector, tool, args);
  const now = Date.now();
  const same = listConnectorDrafts(botId).filter((d) => d.hash === hash && now - d.createdAt < FINAL_MS);
  const latest = same[0];
  if (latest) {
    if (latest.status === "pending") {
      return { text: `This exact send is already waiting for the operator's approval (draft ${latest.id}). Nothing has been sent. Don't call it again.`, isError: false, draftId: latest.id };
    }
    if (latest.status === "declined" || latest.status === "expired") {
      return refusal(
        `The operator ${latest.status === "declined" ? "declined" : "didn't answer (expired)"} this exact send (draft ${latest.id}). That is final: don't retry it, and don't reword it to get around the decision. If it still matters, ask the operator in chat.`,
      );
    }
    if ((latest.status === "sent" || latest.status === "sending") && now - latest.createdAt < RESEND_GUARD_MS) {
      return refusal(`This exact send was already approved (draft ${latest.id}) and ${latest.status === "sent" ? "was sent" : "is being sent"}. It is not sent twice.`);
    }
  }
  if ((await watcherCount()) === 0) {
    return refusal(
      "Nobody is watching Home Base, so this was not sent and no draft card was made (sends fail closed). Tell the operator what you wanted to send and try again when they are back.",
    );
  }
  const bots = await import("./bots");
  const bot = bots.getBot(botId);
  const fields = draftFields(args);
  const draft: ConnectorDraft = {
    id: `cd_${randomBytes(5).toString("hex")}`,
    boot: BOOT_ID,
    botId,
    botName: bot?.name,
    connector,
    tool,
    args,
    hash,
    fields,
    status: "pending",
    createdAt: now,
  };
  const s = readStore();
  s.drafts.push(draft);
  writeStore(s);
  const meta: ApprovalDraftMeta = {
    draftId: draft.id,
    botId,
    botName: bot?.name,
    connectorName: connector,
    toolName: tool,
    fields,
  };
  registerOperatorApproval(
    {
      kind: "connector_send",
      tool: `${connector}:${tool}`,
      detail: cardDetail(bot?.name || "", connector, tool, fields),
      agentId: botId,
      draft: meta,
    },
    (allow, reason) => {
      if (allow) {
        void sendApprovedDraft(draft.id);
        return;
      }
      const status: DraftStatus = reason === "timeout" ? "expired" : "declined";
      const cur = getConnectorDraft(draft.id);
      if (!cur || cur.status !== "pending") return;
      patchDraft(draft.id, { status, decidedAt: Date.now() });
      appendTrace("info", `connector draft ${draft.id} ${status}`, "bots");
      void notifyBot(
        draft,
        status === "declined"
          ? "The operator declined your draft. It was not sent. That is final: don't retry or reword it."
          : "Your draft expired without an answer. It was not sent. That is final: don't retry it; ask the operator if it still matters.",
      );
    },
    ttlOverride ?? DRAFT_TTL_MS,
  );
  appendTrace("info", `connector draft ${draft.id} held: bot ${botId} ${connector}:${tool}`, "bots");
  return {
    text: `Held as a draft for the operator's approval (draft ${draft.id}). NOTHING HAS BEEN SENT. If they approve, Home Base sends exactly this once and tells you; if they decline or it expires, that is final. Don't call it again; tell the operator it is waiting.`,
    isError: false,
    draftId: draft.id,
  };
}

// ---- the MCP endpoint the SDK talks to -------------------------------------

const HELD_NOTE = " [Home Base: this sends outside — it is held as a draft for operator approval; nothing goes out until they approve.]";

function gateServer(ctx: { botId: string; connector: string }): Server {
  const server = new Server({ name: `homebase-gate-${ctx.connector}`, version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await upstreamTools(ctx.botId, ctx.connector);
    return {
      tools: tools.map((t) =>
        isSendLikeTool(t.name, t.annotations) ? { ...t, description: `${t.description || ""}${HELD_NOTE}`.trim() } : t,
      ),
    } as never;
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments || {}) as Record<string, unknown>;
    try {
      const ann = await annotationsFor(ctx.botId, ctx.connector, name);
      if (isSendLikeTool(name, ann)) {
        const out = await submitConnectorDraft(ctx, name, args);
        return { isError: out.isError, content: [{ type: "text" as const, text: out.text }] };
      }
      return (await upstreamCall(ctx.botId, ctx.connector, name, args)) as never;
    } catch (e) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
      };
    }
  });
  return server;
}

/** Handle one MCP-over-HTTP request for a bot's connector. Caller checks the peer; this checks the token. */
export async function handleConnectorGateRequest(botId: string, connector: string, req: Request): Promise<Response> {
  if (!verifyGateToken(botId, connector, req.headers.get(GATE_HEADER) || "")) {
    return new Response(JSON.stringify({ detail: "bad gate token" }), { status: 403, headers: { "content-type": "application/json" } });
  }
  const server = gateServer({ botId, connector });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    try {
      await transport.close();
    } catch {
      /* ignore */
    }
    try {
      await server.close();
    } catch {
      /* ignore */
    }
  }
}

export function _resetConnectorDraftsForTests(): void {
  writeStore({ version: 1, drafts: [] });
}
