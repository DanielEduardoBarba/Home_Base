/**
 * Per-bot MCP connectors (1.26). Operator-managed (Web GUI + operator MCP);
 * seatmates cannot list, add or edit them.
 *
 * Stored config never holds secret values: stdio env and http headers only
 * name entries in the per-bot secret store (bot_secrets.ts). Values are
 * resolved at run time into the inline `mcpServers` handed to @cursor/sdk
 * (create, resume, and the owner worker). settingSources: never "user"; bot runs use ["project"] only with Home Base's own hooks.json (bot_hooks.ts).
 *
 * State: .runtime/bot_connectors.json (0600)
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";
import { MCP_DEBUG_ACCESS_DENIED, mentionsMcpDebugAccess } from "./mcp_debug_guard";
import { BOT_SECRET_NAME_RE, listBotSecretNames, resolveBotSecret } from "./bot_secrets";
import { appendTrace } from "./trace";

const STORE_PATH = join(RUNTIME_DIR, "bot_connectors.json");
const MAX_CONNECTORS_PER_BOT = 24;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** `${SECRET}` references inside header templates. */
const SECRET_REF_RE = /\$\{([A-Z][A-Z0-9_]{0,63})\}/g;
/** Header names that must carry a secret reference, never a literal value. */
const SENSITIVE_HEADER_RE = /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$|token|secret|key|auth/i;

export type BotConnectorTransport = "stdio" | "http";

export type BotConnector = {
  id: string;
  botId: string;
  /** Key in mcpServers (lowercase, unique per bot). */
  name: string;
  transport: BotConnectorTransport;
  enabled: boolean;
  /** stdio */
  command?: string;
  args?: string[];
  /** stdio: secret NAMES injected as env vars of the same name. */
  envSecrets?: string[];
  /** http */
  url?: string;
  /** http: header name -> template that may reference ${SECRET_NAME}. */
  headers?: Record<string, string>;
  /** http: OAuth client id (public identifier, not a secret). */
  oauthClientId?: string;
  oauthScopes?: string[];
  /**
   * 1.27: operator explicitly allows send/write/post tools on this OAuth
   * connector (they still cannot use the draft-card path). Default off.
   */
  allowOauthWrites?: boolean;
  /** Operator approved an MCP sign-in request for this connector. */
  authApprovedAt?: number;
  createdAt: number;
  updatedAt: number;
  createdBy: "human" | "mcp";
};

type Store = { version: 1; connectors: BotConnector[] };

/** Shape of @cursor/sdk McpServerConfig we emit (kept local; SDK types are loose). */
export type InlineMcpServer =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | {
      type: "http";
      url: string;
      headers?: Record<string, string>;
      auth?: { CLIENT_ID: string; scopes?: string[] };
    };

function emptyStore(): Store {
  return { version: 1, connectors: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.connectors)) return emptyStore();
    return raw;
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${STORE_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, STORE_PATH);
  try {
    chmodSync(STORE_PATH, 0o600);
  } catch {
    /* ignore */
  }
}

function cleanStrList(raw: unknown, max: number, maxLen: number): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "expected a list");
  const out = raw.map((v) => String(v ?? "")).filter((v) => v.length > 0);
  if (out.length > max) throw new HttpError(400, "list too long");
  for (const v of out) if (v.length > maxLen) throw new HttpError(400, "list item too long");
  return out;
}

function cleanEnvSecrets(raw: unknown): string[] {
  const names = cleanStrList(raw, 32, 64).map((s) => s.trim());
  for (const n of names) {
    if (!BOT_SECRET_NAME_RE.test(n)) {
      throw new HttpError(400, `envSecrets must be secret NAMES (got ${JSON.stringify(n.slice(0, 20))})`);
    }
  }
  return [...new Set(names)];
}

function cleanHeaders(raw: unknown): Record<string, string> {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "headers must be an object");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = String(k).trim();
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) throw new HttpError(400, `bad header name ${name}`);
    const tmpl = String(v ?? "");
    if (tmpl.length > 1024) throw new HttpError(400, "header value too long");
    const refs = [...tmpl.matchAll(SECRET_REF_RE)];
    if (SENSITIVE_HEADER_RE.test(name) && refs.length === 0) {
      throw new HttpError(
        400,
        `header ${name} must reference a bot secret like "Bearer \${MY_TOKEN}" — never a literal value`,
      );
    }
    out[name] = tmpl;
  }
  if (Object.keys(out).length > 16) throw new HttpError(400, "too many headers");
  return out;
}

function normalizeName(raw: unknown): string {
  const name = String(raw ?? "").trim().toLowerCase();
  if (!NAME_RE.test(name)) {
    throw new HttpError(400, "connector name must be 1-40 chars: a-z, 0-9, _ or -");
  }
  return name;
}

type ConnectorInput = {
  name?: unknown;
  transport?: unknown;
  enabled?: unknown;
  command?: unknown;
  args?: unknown;
  envSecrets?: unknown;
  url?: unknown;
  headers?: unknown;
  oauthClientId?: unknown;
  oauthScopes?: unknown;
  allowOauthWrites?: unknown;
  /** Literal env / secret values are refused outright. */
  env?: unknown;
};

function applyFields(
  base: Omit<BotConnector, "id" | "botId" | "createdAt" | "updatedAt" | "createdBy">,
  input: ConnectorInput,
): Omit<BotConnector, "id" | "botId" | "createdAt" | "updatedAt" | "createdBy"> {
  if (input.env !== undefined) {
    throw new HttpError(400, "literal env is not stored; add a bot secret and list its name in envSecrets");
  }
  const next = { ...base };
  if (input.name !== undefined) next.name = normalizeName(input.name);
  if (input.transport !== undefined) {
    const t = String(input.transport).toLowerCase().trim();
    if (t !== "stdio" && t !== "http") throw new HttpError(400, "transport must be stdio or http");
    next.transport = t;
  }
  if (input.enabled !== undefined) next.enabled = Boolean(input.enabled);
  if (input.command !== undefined) next.command = String(input.command ?? "").trim().slice(0, 500);
  if (input.args !== undefined) next.args = cleanStrList(input.args, 64, 1000);
  if (input.envSecrets !== undefined) next.envSecrets = cleanEnvSecrets(input.envSecrets);
  if (input.url !== undefined) next.url = String(input.url ?? "").trim().slice(0, 2000);
  if (input.headers !== undefined) next.headers = cleanHeaders(input.headers);
  if (input.oauthClientId !== undefined) {
    const id = String(input.oauthClientId ?? "").trim().slice(0, 300);
    next.oauthClientId = id || undefined;
    if (!next.oauthClientId) delete next.allowOauthWrites;
  }
  if (input.oauthScopes !== undefined) next.oauthScopes = cleanStrList(input.oauthScopes, 32, 200);
  if (input.allowOauthWrites !== undefined) {
    next.allowOauthWrites = Boolean(input.allowOauthWrites) || undefined;
  }

  if (next.transport === "stdio") {
    if (!next.command) throw new HttpError(400, "stdio connector needs a command");
    delete next.url;
    delete next.headers;
    delete next.oauthClientId;
    delete next.oauthScopes;
    delete next.allowOauthWrites;
  } else {
    if (!/^https?:\/\//i.test(next.url || "")) throw new HttpError(400, "http connector needs an http(s) url");
    delete next.command;
    delete next.args;
    delete next.envSecrets;
  }
  return next;
}

/** Public view: identical to the stored row (which never holds secret values). */
export function listBotConnectors(botId: string): BotConnector[] {
  const id = String(botId || "").trim();
  if (!id) return [];
  return readStore().connectors.filter((c) => c.botId === id);
}

export function getBotConnector(connectorId: string): BotConnector | null {
  return readStore().connectors.find((c) => c.id === connectorId) || null;
}

export function createBotConnector(
  botId: string,
  input: ConnectorInput,
  createdBy: "human" | "mcp" = "human",
): BotConnector {
  const id = String(botId || "").trim();
  if (!id) throw new HttpError(400, "botId required");
  const store = readStore();
  const mine = store.connectors.filter((c) => c.botId === id);
  if (mine.length >= MAX_CONNECTORS_PER_BOT) throw new HttpError(400, "too many connectors for this bot");
  const fields = applyFields(
    { name: "", transport: "stdio", enabled: true },
    { transport: "stdio", ...input },
  );
  if (!fields.name) throw new HttpError(400, "connector name required");
  if (mentionsMcpDebugAccess(input, { values: true })) throw new HttpError(403, MCP_DEBUG_ACCESS_DENIED);
  if (mine.some((c) => c.name === fields.name)) {
    throw new HttpError(409, `this bot already has a connector named ${fields.name}`);
  }
  const now = Date.now();
  const row: BotConnector = {
    ...fields,
    id: randomBytes(8).toString("hex"),
    botId: id,
    createdAt: now,
    updatedAt: now,
    createdBy,
  };
  store.connectors.push(row);
  writeStore(store);
  return row;
}

export function updateBotConnector(
  connectorId: string,
  input: ConnectorInput,
  scopeBotId?: string,
): BotConnector {
  const store = readStore();
  const at = store.connectors.findIndex((c) => c.id === connectorId);
  if (at < 0) throw new HttpError(404, "connector not found");
  const cur = store.connectors[at]!;
  if (scopeBotId && cur.botId !== scopeBotId) throw new HttpError(404, "connector not found");
  const { id, botId, createdAt, createdBy, ...base } = cur;
  if (mentionsMcpDebugAccess(input, { values: true })) throw new HttpError(403, MCP_DEBUG_ACCESS_DENIED);
  const fields = applyFields(base, input);
  if (
    fields.name !== cur.name &&
    store.connectors.some((c) => c.botId === botId && c.id !== id && c.name === fields.name)
  ) {
    throw new HttpError(409, `this bot already has a connector named ${fields.name}`);
  }
  // Any change to where it points clears a prior sign-in approval.
  const moved =
    fields.url !== cur.url || fields.command !== cur.command || fields.transport !== cur.transport;
  const next: BotConnector = {
    ...fields,
    id,
    botId,
    createdAt,
    createdBy,
    updatedAt: Date.now(),
    authApprovedAt: moved ? undefined : cur.authApprovedAt,
  };
  store.connectors[at] = next;
  writeStore(store);
  return next;
}

export function deleteBotConnector(connectorId: string, scopeBotId?: string): { ok: boolean } {
  const store = readStore();
  const cur = store.connectors.find((c) => c.id === connectorId);
  if (!cur || (scopeBotId && cur.botId !== scopeBotId)) return { ok: false };
  store.connectors = store.connectors.filter((c) => c.id !== connectorId);
  writeStore(store);
  return { ok: true };
}

export function deleteAllBotConnectors(botId: string): void {
  const store = readStore();
  const next = store.connectors.filter((c) => c.botId !== botId);
  if (next.length === store.connectors.length) return;
  store.connectors = next;
  writeStore(store);
}

export function setBotConnectorAuthApproved(
  botId: string,
  name: string,
  approved: boolean,
): BotConnector | null {
  const store = readStore();
  const row = store.connectors.find((c) => c.botId === botId && c.name === name);
  if (!row) return null;
  row.authApprovedAt = approved ? Date.now() : undefined;
  row.updatedAt = Date.now();
  writeStore(store);
  return row;
}

/** Secret NAMES a connector references (never values). */
export function requiredSecretNames(
  c: Pick<BotConnector, "envSecrets" | "headers">,
): string[] {
  const need = new Set<string>(c.envSecrets || []);
  for (const v of Object.values(c.headers || {})) {
    for (const m of String(v).matchAll(SECRET_REF_RE)) need.add(m[1]!);
  }
  return [...need].sort();
}

/** Names the connector needs that are not yet stored for this bot. */
export function missingConnectorSecretNames(botId: string, c: BotConnector): string[] {
  const have = new Set(listBotSecretNames(botId).map((s) => s.name));
  return requiredSecretNames(c).filter((n) => !have.has(n));
}

/**
 * Resolve a bot's enabled connectors into inline SDK mcpServers.
 * Secret values are filled in here (server memory only). A connector whose
 * referenced secret is missing is skipped (trace names it, never values).
 */
export function resolveBotMcpServers(
  botId: string,
  opts: {
    workspacePath?: string;
    /**
     * 1.27: front each gateable connector (not OAuth) with Home Base's draft gate,
     * so sends need an operator-approved draft. The gate resolves the real
     * config (and secrets) itself — the agent only gets the gate URL + token.
     */
    gate?: (botId: string, connectorName: string) => InlineMcpServer;
  } = {},
): Record<string, InlineMcpServer> {
  const out: Record<string, InlineMcpServer> = {};
  for (const c of listBotConnectors(botId)) {
    if (!c.enabled) continue;
    const missing: string[] = [];
    const secret = (name: string): string => {
      const v = resolveBotSecret(botId, name);
      if (v == null) {
        missing.push(name);
        return "";
      }
      return v;
    };
    if (c.transport === "stdio") {
      const env: Record<string, string> = {};
      for (const n of c.envSecrets || []) env[n] = secret(n);
      if (missing.length) {
        appendTrace("warn", `bot connector ${c.name} skipped: missing secret(s) ${missing.join(", ")}`, "bots");
        continue;
      }
      if (opts.gate) {
        out[c.name] = opts.gate(botId, c.name);
        continue;
      }
      out[c.name] = {
        type: "stdio",
        command: c.command!,
        ...(c.args?.length ? { args: c.args } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(opts.workspacePath ? { cwd: opts.workspacePath } : {}),
      };
    } else {
      const headers: Record<string, string> = {};
      for (const [k, tmpl] of Object.entries(c.headers || {})) {
        headers[k] = tmpl.replace(SECRET_REF_RE, (_m, n: string) => secret(n));
      }
      if (missing.length) {
        appendTrace("warn", `bot connector ${c.name} skipped: missing secret(s) ${missing.join(", ")}`, "bots");
        continue;
      }
      if (opts.gate && !c.oauthClientId) {
        out[c.name] = opts.gate(botId, c.name);
        continue;
      }
      out[c.name] = {
        type: "http",
        url: c.url!,
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(c.oauthClientId
          ? { auth: { CLIENT_ID: c.oauthClientId, ...(c.oauthScopes?.length ? { scopes: c.oauthScopes } : {}) } }
          : {}),
      };
    }
  }
  return out;
}

/** Names only — safe to log. */
export function describeMcpServers(servers: Record<string, InlineMcpServer>): string {
  return Object.entries(servers)
    .map(([k, v]) => `${k}:${v.type}`)
    .join(",");
}

export function _resetBotConnectorsForTests(): void {
  writeStore(emptyStore());
}
