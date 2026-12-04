/**
 * Per-bot secret store (1.26). Values are AES-GCM encrypted with the Home Base
 * secrets vault key and live in .runtime/bot_secrets.json (0600). Only names
 * ever leave this module through the API/UI/tools; values are resolved
 * server-side at run time (connector env/headers).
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
]);

type SecretRow = { blob: string; updatedAt: number };
type Store = { version: 1; bots: Record<string, Record<string, SecretRow>> };

export type BotSecretMeta = { name: string; updatedAt: number };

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
  if (RESERVED.has(name) || name.startsWith("HOMEBASE_")) {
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
    .map(([name, r]) => ({ name, updatedAt: r.updatedAt }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function hasBotSecret(botId: string, name: string): boolean {
  return Boolean(readStore().bots[String(botId || "")]?.[name]);
}

export function setBotSecret(
  botId: string,
  rawName: unknown,
  value: unknown,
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
  rows[name] = { blob: encryptSecret(plain), updatedAt: Date.now() };
  writeStore(store);
  return { name, updatedAt: rows[name]!.updatedAt };
}

export function deleteBotSecret(botId: string, rawName: unknown): { ok: boolean } {
  const id = requireBotId(botId);
  const name = normalizeBotSecretName(rawName);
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

export function _resetBotSecretsForTests(): void {
  writeStore(emptyStore());
}
