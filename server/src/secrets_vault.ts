/**
 * AES-256-GCM secrets at rest under .runtime/ (mode 0600).
 * Used for Cursor API key, job webhook callback auth, and optional Cloudflare tokens.
 */
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { log, logError } from "./console_log";
import { ROOT, RUNTIME_DIR, ensureRuntimeDirs } from "./config";

const KEY_PATH = join(RUNTIME_DIR, "secrets_vault.key");
const VAULT_KEY_BYTES = 32;

/** A vault key file that exists but is not exactly 32 bytes. The file is left as it was. */
export class VaultKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultKeyError";
  }
}

let keyPathForTests: string | null = null;

/** Tests point the vault key at a temp file. Production uses secrets_vault.key. */
export function _setVaultKeyPathForTests(path: string | null): void {
  keyPathForTests = path;
}

function vaultKeyPath(): string {
  return keyPathForTests || KEY_PATH;
}

/** Path of the vault key file. Not the key bytes. */
export function vaultKeyFilePath(): string {
  return vaultKeyPath();
}
const CURSOR_KEY_PATH = join(RUNTIME_DIR, "cursor_api_key.enc");
/** Non-secret display placeholder only (first/last 4). Never store the full key here. */
const CURSOR_HINT_PATH = join(RUNTIME_DIR, "cursor_api_key.hint");
const CALLBACK_AUTH_PATH = join(RUNTIME_DIR, "callback_auth.enc");
const CALLBACK_AUTH_HINT_PATH = join(RUNTIME_DIR, "callback_auth.hint");

/** Min length before first/last 4 are safe (shorter secrets would be fully revealed). */
const HINT_MIN_LEN = 12;
const HINT_BULLETS = "••••";
const HINT_OPAQUE = "••••••••";

/**
 * Client-safe placeholder: first 4 + bullets + last 4.
 * Never returns the full secret. Short secrets get opaque bullets only.
 */
export function secretDisplayHint(plain: string): string {
  const s = plain.trim();
  if (!s) return HINT_OPAQUE;
  if (s.length < HINT_MIN_LEN) return HINT_OPAQUE;
  return `${s.slice(0, 4)}${HINT_BULLETS}${s.slice(-4)}`;
}

/** Reject anything that could be a full secret written to the hint file by mistake. */
export function isValidSecretHint(hint: string): boolean {
  const h = hint.trim();
  if (h === HINT_OPAQUE) return true;
  if (h.length > 4 + HINT_BULLETS.length + 4) return false;
  const mid = h.indexOf(HINT_BULLETS);
  if (mid < 1 || mid > 4) return false;
  const suffix = h.slice(mid + HINT_BULLETS.length);
  return suffix.length >= 1 && suffix.length <= 4;
}

function writeHintFile(path: string, plain: string): string {
  const hint = secretDisplayHint(plain);
  writePrivate(path, hint);
  return hint;
}

function readHintFile(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    const hint = readFileSync(path, "utf8").trim();
    return isValidSecretHint(hint) ? hint : null;
  } catch {
    return null;
  }
}

function clearHintFile(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    /* ignore */
  }
}

function refuseVaultKey(message: string): never {
  logError(message, "boot");
  throw new VaultKeyError(message);
}

/**
 * Load the AES-256 vault key. A missing file is created (mode 0600).
 * An existing file is used only when it is exactly 32 bytes. Any other
 * length is logged and refused, and the file is not replaced.
 */
export function ensureVaultKey(): Buffer {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const path = vaultKeyPath();
  if (existsSync(path)) {
    let raw: Buffer;
    try {
      raw = readFileSync(path);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return refuseVaultKey(
        `secrets vault key at ${path} could not be read (${why}); refusing to replace it`,
      );
    }
    if (raw.length !== VAULT_KEY_BYTES) {
      return refuseVaultKey(
        `secrets vault key at ${path} is ${raw.length} bytes, not ${VAULT_KEY_BYTES}; refusing to start and leaving the file unchanged`,
      );
    }
    return Buffer.from(raw);
  }
  const key = randomBytes(VAULT_KEY_BYTES);
  writeFileSync(path, key, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
  return key;
}

/**
 * The vault key if the file is already a 32-byte key. Missing, unreadable,
 * or wrong-length files return null. This does not create or rewrite the file
 * and does not throw.
 */
export function loadVaultKeyOrNull(): Buffer | null {
  const path = vaultKeyPath();
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path);
    if (raw.length !== VAULT_KEY_BYTES) return null;
    return Buffer.from(raw);
  } catch {
    return null;
  }
}

/** Boot check. A bad key throws VaultKeyError after a logged error. */
export function bootSecretsVault(): void {
  ensureVaultKey();
}

function vaultKey(): Buffer {
  return ensureVaultKey();
}

export function encryptSecret(plain: string): string {
  const key = vaultKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  });
}

export function decryptSecret(blob: string): string | null {
  try {
    const o = JSON.parse(blob) as {
      v?: number;
      iv?: string;
      tag?: string;
      ct?: string;
    };
    // Accept legacy blobs that omit `v` (same AES-GCM layout as v1).
    if ((o.v != null && o.v !== 1) || !o.iv || !o.tag || !o.ct) return null;
    const key = vaultKey();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(o.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(o.tag, "base64"));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(o.ct, "base64")),
      decipher.final(),
    ]);
    return pt.toString("utf8");
  } catch {
    return null;
  }
}

function writePrivate(path: string, body: string): void {
  ensureRuntimeDirs();
  writeFileSync(path, body, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

/**
 * Normalize a Cursor API key from paste/vault/env.
 * Strips BOM, zero-width chars, and all Unicode whitespace (trim alone misses
 * U+200B / NBSP mid-string and some paste artifacts that break Bearer auth).
 */
export function sanitizeCursorApiKey(raw: string): string {
  return String(raw || "")
    .replace(/^\uFEFF/, "")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/g, "")
    .trim();
}

function readVaultCursorApiKey(): string {
  if (!existsSync(CURSOR_KEY_PATH)) return "";
  try {
    const blob = readFileSync(CURSOR_KEY_PATH, "utf8");
    return sanitizeCursorApiKey(decryptSecret(blob) || "");
  } catch {
    return "";
  }
}

/** True when a non-empty CURSOR_API_KEY is present in the process environment. */
export function cursorApiKeyEnvSet(): boolean {
  return Boolean(sanitizeCursorApiKey(process.env.CURSOR_API_KEY || ""));
}

export function cursorApiKeyConfigured(): boolean {
  if (readVaultCursorApiKey()) return true;
  return cursorApiKeyEnvSet();
}

/**
 * Prefer the encrypted Settings vault. Env is fallback only (same model as
 * callback auth). A stale systemd EnvironmentFile CURSOR_API_KEY must not
 * shadow a key the operator saved in the UI — that surfaces as
 * "Invalid User API Key" while the credentials hint still shows the vault key.
 */
export function loadCursorApiKey(): string {
  const fromVault = readVaultCursorApiKey();
  if (fromVault) return fromVault;
  return sanitizeCursorApiKey(process.env.CURSOR_API_KEY || "");
}

export type CursorKeySource = "vault" | "env" | "none";

export function cursorApiKeySource(): CursorKeySource {
  if (readVaultCursorApiKey()) return "vault";
  if (cursorApiKeyEnvSet()) return "env";
  return "none";
}

/**
 * Load vault into process.env at boot. Vault wins over a pre-set env value so
 * EnvironmentFile leftovers cannot keep serving a revoked/empty override.
 */
export function hydrateCursorApiKeyFromVault(): void {
  const key = loadCursorApiKey();
  if (key) process.env.CURSOR_API_KEY = key;
  else delete process.env.CURSOR_API_KEY;
}

/**
 * Drop CURSOR_API_KEY lines from HOMEBASE_HOME/.env so the next systemd start
 * does not revive a stale override after the operator saves/clears the vault.
 */
function stripCursorApiKeyFromDotEnv(): void {
  try {
    const envPath = join(ROOT, ".env");
    if (!existsSync(envPath)) return;
    const text = readFileSync(envPath, "utf8");
    const lines = text.split("\n");
    const next = lines.filter((line) => !/^\s*CURSOR_API_KEY\s*=/.test(line));
    if (next.length === lines.length) return;
    writePrivate(envPath, next.join("\n"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EISDIR") {
      log("warn", `could not strip CURSOR_API_KEY from .env (${code})`, { source: "vault" });
      return;
    }
    const detail = err instanceof Error ? err.message : String(err);
    log("warn", `could not strip CURSOR_API_KEY from .env: ${detail}`, { source: "vault" });
    throw err;
  }
}

export type CursorCredentialsMeta = {
  configured: boolean;
  /** Client-safe first/last-4 placeholder; never the full key. */
  hint: string | null;
  /** Where loadCursorApiKey() would read from right now. */
  source: CursorKeySource;
  /** True when a non-empty key is decryptable / loadable (not merely a hint file). */
  keyLoaded: boolean;
  /** True when process env still has CURSOR_API_KEY (may be stale vs vault). */
  envSet: boolean;
};

/**
 * Metadata for Settings UI. Decrypts only when migrating a pre-hint vault entry;
 * never returns the plaintext key.
 */
export function getCursorCredentialsMeta(): CursorCredentialsMeta {
  const keyLoaded = Boolean(loadCursorApiKey());
  const source = cursorApiKeySource();
  const envSet = cursorApiKeyEnvSet();
  const configured = keyLoaded || existsSync(CURSOR_KEY_PATH) || envSet;
  if (!configured) {
    return { configured: false, hint: null, source: "none", keyLoaded: false, envSet: false };
  }

  const stored = readHintFile(CURSOR_HINT_PATH);
  if (stored) {
    return { configured: true, hint: stored, source, keyLoaded, envSet };
  }

  // One-time migration: derive hint server-side, persist, discard plaintext.
  const plain = loadCursorApiKey();
  if (!plain) {
    return { configured: true, hint: null, source, keyLoaded: false, envSet };
  }
  const hint = writeHintFile(CURSOR_HINT_PATH, plain);
  return { configured: true, hint, source, keyLoaded: true, envSet };
}

export function setCursorApiKey(apiKey: string): CursorCredentialsMeta {
  const trimmed = sanitizeCursorApiKey(apiKey);
  if (!trimmed) throw new Error("apiKey required");
  writePrivate(CURSOR_KEY_PATH, encryptSecret(trimmed));
  const hint = writeHintFile(CURSOR_HINT_PATH, trimmed);
  process.env.CURSOR_API_KEY = trimmed;
  stripCursorApiKeyFromDotEnv();
  return {
    configured: true,
    hint,
    source: "vault",
    keyLoaded: true,
    envSet: true,
  };
}

/** Client-safe shape/whitespace diagnostics for a key (never returns plaintext). */
export function cursorApiKeyDiagnostics(raw?: string): {
  keyLoaded: boolean;
  source: CursorKeySource;
  len: number;
  prefix: string | null;
  suffix: string | null;
  rawLen: number | null;
  leadWs: number | null;
  trailWs: number | null;
  hadInvisible: boolean | null;
  looksLikeCursorKey: boolean | null;
} {
  const source = cursorApiKeySource();
  const loaded = loadCursorApiKey();
  if (raw != null) {
    const plain = String(raw);
    const cleaned = sanitizeCursorApiKey(plain);
    const lead = plain.length - plain.trimStart().length;
    const trail = plain.length - plain.trimEnd().length;
    const hadInvisible =
      /[\u200B-\u200D\u2060\uFEFF\u00A0]/.test(plain) || lead > 0 || trail > 0 || plain !== cleaned;
    return {
      keyLoaded: Boolean(cleaned),
      source: "none",
      len: cleaned.length,
      prefix: cleaned ? cleaned.slice(0, 4) : null,
      suffix: cleaned.length >= 4 ? cleaned.slice(-4) : null,
      rawLen: plain.length,
      leadWs: lead,
      trailWs: trail,
      hadInvisible,
      looksLikeCursorKey: /^(grok_|crsr_|key_)/.test(cleaned),
    };
  }
  return {
    keyLoaded: Boolean(loaded),
    source,
    len: loaded.length,
    prefix: loaded ? loaded.slice(0, 4) : null,
    suffix: loaded.length >= 4 ? loaded.slice(-4) : null,
    rawLen: null,
    leadWs: null,
    trailWs: null,
    hadInvisible: null,
    looksLikeCursorKey: loaded ? /^(grok_|crsr_|key_)/.test(loaded) : null,
  };
}

/**
 * Exchange the loaded (or provided) key against Cursor's auth endpoint.
 * Returns only status + message — never the key or access token.
 */
export async function probeCursorApiKeyExchange(raw?: string): Promise<{
  ok: boolean;
  httpStatus: number;
  message: string;
  diagnostics: ReturnType<typeof cursorApiKeyDiagnostics>;
}> {
  const diagnostics = cursorApiKeyDiagnostics(raw);
  const key = raw != null ? sanitizeCursorApiKey(raw) : loadCursorApiKey();
  if (!key) {
    return {
      ok: false,
      httpStatus: 0,
      message: "no Cursor API key loaded",
      diagnostics,
    };
  }
  try {
    const res = await fetch("https://api2.cursor.sh/auth/exchange_user_api_key", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const text = await res.text().catch(() => "");
    let message = text.slice(0, 200);
    try {
      const j = JSON.parse(text) as { message?: string; error?: { message?: string } };
      message = String(j.message || j.error?.message || message || res.statusText);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      log("warn", "Cursor key exchange response was not JSON", { source: "vault" });
    }
    if (!res.ok) {
      return { ok: false, httpStatus: res.status, message, diagnostics };
    }
    let hasToken = false;
    try {
      const j = JSON.parse(text) as { accessToken?: string };
      hasToken = Boolean(j.accessToken && String(j.accessToken).length > 0);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      log("warn", "Cursor key exchange token field was not JSON", { source: "vault" });
      hasToken = false;
    }
    return {
      ok: hasToken,
      httpStatus: res.status,
      message: hasToken ? "exchange ok" : "exchange succeeded but returned no access token",
      diagnostics,
    };
  } catch (e) {
    return {
      ok: false,
      httpStatus: 0,
      message: e instanceof Error ? e.message : String(e),
      diagnostics,
    };
  }
}

export function clearCursorApiKey(): CursorCredentialsMeta {
  try {
    if (existsSync(CURSOR_KEY_PATH)) unlinkSync(CURSOR_KEY_PATH);
  } catch {
    /* ignore */
  }
  clearHintFile(CURSOR_HINT_PATH);
  delete process.env.CURSOR_API_KEY;
  stripCursorApiKeyFromDotEnv();
  return {
    configured: false,
    hint: null,
    source: "none",
    keyLoaded: false,
    envSet: false,
  };
}

export function encryptToFile(path: string, plain: string): void {
  writePrivate(path, encryptSecret(plain));
}

export function decryptFromFile(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return decryptSecret(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}


// --- Job webhook callback auth (Settings vault; env is not used for delivery) ---

let callbackAuthTestOverride: string | null | undefined = undefined;

/** Test-only: short-circuit vault load without writing files. undefined = use vault. */
export function _setCallbackAuthForTests(value: string | null | undefined): void {
  callbackAuthTestOverride = value;
}

export function callbackAuthEnvSet(): boolean {
  return Boolean((process.env.HOMEBASE_CALLBACK_AUTH || "").trim());
}

export function loadCallbackAuthFromVault(): string {
  if (callbackAuthTestOverride !== undefined) {
    return (callbackAuthTestOverride || "").trim();
  }
  if (!existsSync(CALLBACK_AUTH_PATH)) return "";
  try {
    const blob = readFileSync(CALLBACK_AUTH_PATH, "utf8");
    return (decryptSecret(blob) || "").trim();
  } catch {
    return "";
  }
}

export type CallbackAuthMeta = {
  configured: boolean;
  /** Client-safe first/last-4 placeholder; never the full secret. */
  hint: string | null;
  /** True when HOMEBASE_CALLBACK_AUTH is still in the process environment. Boolean only. */
  envSet: boolean;
};

export function getCallbackAuthMeta(): CallbackAuthMeta {
  const envSet = callbackAuthEnvSet();
  const configured = Boolean(loadCallbackAuthFromVault()) || existsSync(CALLBACK_AUTH_PATH);
  if (!configured) return { configured: false, hint: null, envSet };
  const stored = readHintFile(CALLBACK_AUTH_HINT_PATH);
  if (stored) return { configured: true, hint: stored, envSet };
  const plain = loadCallbackAuthFromVault();
  if (!plain) return { configured: true, hint: null, envSet };
  const hint = writeHintFile(CALLBACK_AUTH_HINT_PATH, plain);
  return { configured: true, hint, envSet };
}

export function setCallbackAuth(value: string): CallbackAuthMeta {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("value required");
  writePrivate(CALLBACK_AUTH_PATH, encryptSecret(trimmed));
  const hint = writeHintFile(CALLBACK_AUTH_HINT_PATH, trimmed);
  return { configured: true, hint, envSet: callbackAuthEnvSet() };
}

export function clearCallbackAuth(): CallbackAuthMeta {
  try {
    if (existsSync(CALLBACK_AUTH_PATH)) unlinkSync(CALLBACK_AUTH_PATH);
  } catch {
    /* ignore */
  }
  clearHintFile(CALLBACK_AUTH_HINT_PATH);
  return { configured: false, hint: null, envSet: callbackAuthEnvSet() };
}

/**
 * One-time copy of HOMEBASE_CALLBACK_AUTH into the vault when the vault is empty.
 * Does not remove the env var (Settings / health keep a boolean warning until it is gone).
 * resolveCallbackAuth never reads the env var for delivery.
 */
export function importCallbackAuthFromEnvIfNeeded(): {
  imported: boolean;
  envSet: boolean;
} {
  const fromEnv = (process.env.HOMEBASE_CALLBACK_AUTH || "").trim();
  if (!fromEnv) return { imported: false, envSet: false };
  const existing = (() => {
    if (!existsSync(CALLBACK_AUTH_PATH)) return "";
    try {
      const blob = readFileSync(CALLBACK_AUTH_PATH, "utf8");
      return (decryptSecret(blob) || "").trim();
    } catch {
      return "";
    }
  })();
  if (existing) return { imported: false, envSet: true };
  writePrivate(CALLBACK_AUTH_PATH, encryptSecret(fromEnv));
  writeHintFile(CALLBACK_AUTH_HINT_PATH, fromEnv);
  return { imported: true, envSet: true };
}
