/**
 * Per-bot secret store (1.26). Values are AES-GCM encrypted with the Home Base
 * secrets vault key and live in .runtime/bot_secrets.json (0600). Only names
 * ever leave this module through the API/UI/tools; values are resolved
 * server-side at run time (connector env/headers, bot run env injection).
 *
 * Operator-only writes (Web GUI + operator MCP). Seatmates never see this.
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
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { HttpError } from "./auth";
import { decryptSecret, encryptSecret } from "./secrets_vault";
import { registerExtraValueRedactor } from "./redact";

const STORE_PATH = join(RUNTIME_DIR, "bot_secrets.json");
const MAX_SECRETS_PER_BOT = 64;
const MAX_SECRET_LEN = 16_384;

/** Env-var style names: FOO, GITHUB_TOKEN, X_API_KEY_2. */
export const BOT_SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Names a bot secret may never take (would shadow the run environment). */
const RESERVED = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "TZ",
  "PWD",
  "CURSOR_API_KEY",
  "HOMEBASE_MCP_TOKEN",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "NODE_OPTIONS",
  "TMPDIR",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "SSH_AUTH_SOCK",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "NODE_PATH",
  "NODE_EXTRA_CA_CERTS",
  "PAGER",
  "EDITOR",
  "VISUAL",
  "SSH_ASKPASS",
  "SUDO_ASKPASS",
  "ZDOTDIR",
  "CURL_HOME",
  "WGETRC",
  "INPUTRC",
  "HISTFILE",
  "IFS",
  "PS4",
  "LESSOPEN",
  "LESSCLOSE",
  "GCONV_PATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
]);

/** Prefixes that configure tools the bot's shell runs (git, xdg, npm, bash fns…). */
const RESERVED_PREFIXES = ["HOMEBASE_", "LD_", "DYLD_", "GIT_", "XDG_", "BASH_FUNC_", "NPM_CONFIG_", "SSH_", "CURSOR_"];
/** Harmless git identity vars stay allowed despite the GIT_ prefix rule. */
const GIT_ALLOW = new Set(["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]);

/**
 * True when a name would change how programs in the bot's run behave (code
 * loading, config, pagers/editors, proxies, CA bundles) rather than just carry
 * a credential. Also catches *PATH / *LIB / *OPT(S) / *OPTIONS families.
 */
export function isReservedBotSecretName(name: string): boolean {
  if (RESERVED.has(name)) return true;
  if (GIT_ALLOW.has(name)) return false;
  if (RESERVED_PREFIXES.some((p) => name.startsWith(p))) return true;
  return /(^|_)PATH$|PATH$|LIB$|OPTS?$|OPTIONS$|_HOME$|PROXY$/.test(name);
}

type SecretRow = { blob: string; updatedAt: number; inject?: boolean };
type Store = { version: 1; bots: Record<string, Record<string, SecretRow>> };

export type BotSecretMeta = { name: string; updatedAt: number; inject: boolean };

function emptyStore(): Store {
  return { version: 1, bots: {} };
}

function readStore(): Store {
  ensureRuntimeDirs();
  if (!existsSync(STORE_PATH)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(STORE_PATH, "utf8")) as Store;
    if (!raw || raw.version !== 1 || typeof raw.bots !== "object" || !raw.bots) {
      return emptyStore();
    }
    return raw;
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  injectedCache = null;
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

export function normalizeBotSecretName(raw: unknown): string {
  const name = String(raw ?? "").trim();
  if (!BOT_SECRET_NAME_RE.test(name)) {
    throw new HttpError(400, "secret name must look like an env var (A-Z, 0-9, _)");
  }
  if (isReservedBotSecretName(name)) {
    throw new HttpError(400, `secret name ${name} is reserved`);
  }
  return name;
}

function requireBotId(botId: string): string {
  const id = String(botId || "").trim();
  if (!id) throw new HttpError(400, "botId required");
  return id;
}

/** Names only — never values. */
export function listBotSecretNames(botId: string): BotSecretMeta[] {
  const rows = readStore().bots[requireBotId(botId)] || {};
  return Object.entries(rows)
    .map(([name, r]) => ({ name, updatedAt: r.updatedAt, inject: r.inject === true }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function hasBotSecret(botId: string, name: string): boolean {
  return Boolean(readStore().bots[String(botId || "")]?.[name]);
}

export function setBotSecret(
  botId: string,
  rawName: unknown,
  value: unknown,
  opts: { inject?: boolean } = {},
): BotSecretMeta {
  const id = requireBotId(botId);
  const name = normalizeBotSecretName(rawName);
  const plain = String(value ?? "");
  if (!plain) throw new HttpError(400, "secret value required");
  if (plain.length > MAX_SECRET_LEN) throw new HttpError(400, "secret value too long");
  const store = readStore();
  const rows = (store.bots[id] ||= {});
  if (!rows[name] && Object.keys(rows).length >= MAX_SECRETS_PER_BOT) {
    throw new HttpError(400, "too many secrets for this bot");
  }
  const prev = rows[name];
  const willInject = opts.inject ?? prev?.inject ?? false;
  if (willInject && plain.length < MIN_INJECT_LEN) {
    throw new HttpError(400, `secrets injected into a run must be at least ${MIN_INJECT_LEN} characters`);
  }
  rows[name] = {
    blob: encryptSecret(plain),
    updatedAt: Date.now(),
    inject: opts.inject ?? prev?.inject ?? false,
  };
  writeStore(store);
  return { name, updatedAt: rows[name]!.updatedAt, inject: rows[name]!.inject === true };
}

/** Toggle whether a secret is injected into the bot's own run environment. */
export function setBotSecretInject(botId: string, rawName: unknown, inject: boolean): BotSecretMeta {
  const id = requireBotId(botId);
  const name = normalizeBotSecretName(rawName);
  const store = readStore();
  const row = store.bots[id]?.[name];
  if (!row) throw new HttpError(404, "secret not found");
  if (inject && (decryptSecret(row.blob) || "").length < MIN_INJECT_LEN) {
    throw new HttpError(400, `secrets injected into a run must be at least ${MIN_INJECT_LEN} characters`);
  }
  row.inject = Boolean(inject);
  row.updatedAt = Date.now();
  writeStore(store);
  return { name, updatedAt: row.updatedAt, inject: row.inject };
}

export function deleteBotSecret(botId: string, rawName: unknown): { ok: boolean } {
  const id = requireBotId(botId);
  // Lenient: a secret stored before a name became reserved must stay deletable.
  const name = String(rawName ?? "").trim();
  if (!BOT_SECRET_NAME_RE.test(name)) throw new HttpError(400, "invalid secret name");
  const store = readStore();
  const rows = store.bots[id];
  if (!rows?.[name]) return { ok: false };
  delete rows[name];
  if (!Object.keys(rows).length) delete store.bots[id];
  writeStore(store);
  return { ok: true };
}

/** Drop every secret for a bot (bot delete). */
export function deleteAllBotSecrets(botId: string): void {
  const store = readStore();
  if (!store.bots[botId]) return;
  delete store.bots[botId];
  writeStore(store);
}

/** Server-side only: decrypted value, or null when missing/undecryptable. */
export function resolveBotSecret(botId: string, name: string): string | null {
  const row = readStore().bots[String(botId || "")]?.[name];
  if (!row) return null;
  return decryptSecret(row.blob);
}

/** Server-side only: decrypted env for secrets the operator marked inject=true. */
export function botInjectedSecretEnv(botId: string): Record<string, string> {
  const rows = readStore().bots[String(botId || "")] || {};
  const env: Record<string, string> = {};
  for (const [name, row] of Object.entries(rows)) {
    if (row.inject !== true) continue;
    // Defense in depth: names reserved after they were stored are never injected.
    if (isReservedBotSecretName(name)) continue;
    const v = decryptSecret(row.blob);
    if (v != null && v.length >= MIN_INJECT_LEN) env[name] = v;
  }
  return env;
}

export function _resetBotSecretsForTests(): void {
  writeStore(emptyStore());
}


// ---------------------------------------------------------------------------
// Injected-value scrubbing (logs + transcripts). Only values the operator
// marked inject=true can reach a run's environment, so those are the ones a
// bot could echo back; connector-only secrets never enter the agent's env.
// ---------------------------------------------------------------------------

/**
 * Injected values of at least this length are scrubbed; shorter values are
 * refused for injection (MIN_INJECT_LEN), so every injected value is scrubbed.
 */
export const MIN_SCRUB_LEN = 4;
export const MIN_INJECT_LEN = MIN_SCRUB_LEN;

type InjectedEntry = { botId: string; name: string; value: string };
let injectedCache: InjectedEntry[] | null = null;

function injectedEntries(): InjectedEntry[] {
  if (injectedCache) return injectedCache;
  const out: InjectedEntry[] = [];
  for (const [botId, rows] of Object.entries(readStore().bots)) {
    for (const [name, row] of Object.entries(rows || {})) {
      if (row.inject !== true) continue;
      const v = decryptSecret(row.blob);
      if (v && v.length >= MIN_SCRUB_LEN) out.push({ botId, name, value: v });
    }
  }
  // Longest first so a value containing another is replaced whole.
  out.sort((a, b) => b.value.length - a.value.length);
  injectedCache = out;
  return out;
}

function scrubWith(text: string, entries: InjectedEntry[]): string {
  let s = text;
  for (const e of entries) {
    if (!s.includes(e.value)) continue;
    s = s.split(e.value).join(`[bot secret ${e.name}]`);
  }
  return s;
}

/** Replace any of this bot's injected secret values in `text`. */
export function scrubBotSecretValues(botId: string, text: string): string {
  if (!text) return text;
  const entries = injectedEntries().filter((e) => e.botId === botId);
  return entries.length ? scrubWith(text, entries) : text;
}

/** Replace any bot's injected secret value (used by the global log redactor). */
export function scrubAllInjectedSecretValues(text: string): string {
  if (!text) return text;
  const entries = injectedEntries();
  return entries.length ? scrubWith(text, entries) : text;
}

export function botHasInjectedSecrets(botId: string): boolean {
  return injectedEntries().some((e) => e.botId === botId);
}

/**
 * In-place scrub of every string inside a transcript object (tab messages,
 * tool args/results). Returns true when anything changed.
 */
export function scrubBotSecretsDeep(botId: string, value: unknown): boolean {
  const entries = injectedEntries().filter((e) => e.botId === botId);
  if (!entries.length) return false;
  let changed = false;
  const seen = new Set<object>();
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object" || seen.has(node as object)) return;
    seen.add(node as object);
    const rec = node as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      const v = rec[k];
      if (typeof v === "string") {
        const next = scrubWith(v, entries);
        if (next !== v) {
          rec[k] = next;
          changed = true;
        }
      } else if (v && typeof v === "object") walk(v);
    }
  };
  walk(value);
  return changed;
}

registerExtraValueRedactor(scrubAllInjectedSecretValues);


// ---------------------------------------------------------------------------
// Live-stream scrubbing (1.26): text arrives in chunks, so a secret can be split
// across deltas. The scrubber holds back any trailing text that could still
// become a secret and only emits text that can no longer be one.
// ---------------------------------------------------------------------------

export type SecretEntry = { name: string; value: string };

/** Every bot's injected entries (fallback when the bot id isn't known yet). */
export function allInjectedSecretEntries(): SecretEntry[] {
  return injectedEntries().map((e) => ({ name: e.name, value: e.value }));
}

export function botSecretEntries(botId: string): SecretEntry[] {
  return injectedEntries()
    .filter((e) => e.botId === botId)
    .map((e) => ({ name: e.name, value: e.value }));
}

function scrubEntries(text: string, entries: SecretEntry[]): string {
  let s = text;
  for (const e of entries) {
    if (s.includes(e.value)) s = s.split(e.value).join(`[bot secret ${e.name}]`);
  }
  return s;
}

/** Length of the longest suffix of `text` that is a proper prefix of a value. */
export function secretHoldback(text: string, entries: SecretEntry[]): number {
  let best = 0;
  for (const e of entries) {
    const max = Math.min(e.value.length - 1, text.length);
    for (let n = max; n > best; n--) {
      if (text.endsWith(e.value.slice(0, n))) {
        best = n;
        break;
      }
    }
  }
  return best;
}

/** Scrub a full text and drop a trailing partial secret (for snapshots). */
export function scrubSnapshot(text: string, entries: SecretEntry[]): string {
  const s = scrubEntries(text, entries);
  return s.slice(0, s.length - secretHoldback(s, entries));
}

export class SecretStreamScrubber {
  private raw = "";
  private emitted = 0;
  constructor(private readonly entries: SecretEntry[]) {}
  /** Feed one raw chunk; returns the scrubbed text that is now safe to send. */
  push(chunk: string): string {
    this.raw += chunk;
    const s = scrubEntries(this.raw, this.entries);
    const safe = s.length - secretHoldback(s, this.entries);
    if (safe <= this.emitted) return "";
    const out = s.slice(this.emitted, safe);
    this.emitted = safe;
    return out;
  }
  /** Stream ended: release whatever was held back (no secret can complete now). */
  flush(): string {
    const s = scrubEntries(this.raw, this.entries);
    const out = s.slice(this.emitted);
    this.emitted = s.length;
    return out;
  }
  /** Full scrubbed text so far (what the client should show). */
  text(): string {
    return scrubEntries(this.raw, this.entries);
  }
}

/** Deep-scrubbed copy of an outbound payload (the original is not touched). */
export function scrubBotPayload<T>(botId: string, payload: T): T {
  return scrubPayloadWith(botSecretEntries(botId), payload);
}

export function scrubPayloadWith<T>(entries: SecretEntry[], payload: T): T {
  if (!entries.length || payload == null) return payload;
  if (typeof payload === "string") return scrubEntries(payload, entries) as T;
  if (typeof payload !== "object") return payload;
  const raw = JSON.stringify(payload);
  if (!entries.some((e) => raw.includes(JSON.stringify(e.value).slice(1, -1)))) return payload;
  const copy = JSON.parse(raw) as T;
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      const v = rec[k];
      if (typeof v === "string") rec[k] = scrubEntries(v, entries);
      else if (v && typeof v === "object") walk(v);
    }
  };
  walk(copy);
  return copy;
}
