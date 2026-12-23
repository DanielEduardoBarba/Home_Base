/**
 * Read the Cursor IDE login access token from the seat user's state.vscdb.
 *
 * Older Cursor builds stored a plaintext JWT in `cursorAuth/accessToken`.
 * Current builds wrap it as `cursor-safe-storage:v1:` + Electron safeStorage
 * (Chromium OSCrypt) ciphertext. On Linux that uses the libsecret entry
 * `application=Cursor` / schema `chrome_libsecret_os_crypt_password_v2`
 * (label "Chromium Safe Storage"), or the basic_text "peanuts" password for v10.
 *
 * Access tokens expire; current Cursor builds also store a DPoP-bound
 * `session_rt_*` refresh token + encrypted dpopKey. Home Base refreshes in
 * memory (never writes tokens back to state.vscdb or returns them to clients).
 */
import { createDecipheriv, pbkdf2Sync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { detectSeatUser, wrapArgvForUser, type SeatUser } from "./shell_env";
import { appendTrace } from "./trace";

const SAFE_PREFIX = "cursor-safe-storage:v1:";
const SALT = Buffer.from("saltysalt");
const IV = Buffer.alloc(16, 0x20);
const LINUX_ITERATIONS = 1;
const LINUX_BASIC_PASSWORD = "peanuts";
const OSCRYPT_SCHEMA = "chrome_libsecret_os_crypt_password_v2";
const CACHE_MS = 60_000;
/** Refresh this many seconds before JWT exp. */
const EXPIRY_SKEW_S = 60;
const OAUTH_TOKEN_URL = "https://api2.cursor.sh/oauth/token";
const OAUTH_CLIENT_ID = "client";

let tokenCache: { fingerprint: string; token: string; at: number } | null = null;
let refreshInFlight: Promise<CursorIdeSessionStatus> | null = null;

/** Chromium OSCrypt AES-128-CBC decrypt (v10/v11 body including version prefix). */
export function decryptOsCryptAes(blob: Buffer, masterPassword: string): string | null {
  if (blob.length < 4) return null;
  const version = blob.subarray(0, 3).toString("latin1");
  if (version !== "v10" && version !== "v11") return null;
  try {
    const key = pbkdf2Sync(masterPassword, SALT, LINUX_ITERATIONS, 16, "sha1");
    const decipher = createDecipheriv("aes-128-cbc", key, IV);
    const plain = Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()]);
    return plain.toString("utf8");
  } catch {
    return null;
  }
}

/** Decode `cursor-safe-storage:v1:<base64>` → OSCrypt blob, or null. */
export function parseSafeStorageEnvelope(raw: string): Buffer | null {
  const value = raw.trim();
  if (!value.startsWith(SAFE_PREFIX)) return null;
  try {
    const blob = Buffer.from(value.slice(SAFE_PREFIX.length), "base64");
    return blob.length >= 4 ? blob : null;
  } catch {
    return null;
  }
}

export function isJwtAccessToken(value: string): boolean {
  return value.split(".").length >= 3 && !value.startsWith(SAFE_PREFIX);
}

/** JWT `exp` as epoch seconds, or null if unreadable. */
export function jwtExpSeconds(token: string): number | null {
  try {
    const part = token.split(".")[1] || "";
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    const exp = Number(payload.exp);
    return Number.isFinite(exp) ? exp : null;
  } catch {
    return null;
  }
}

/** True when the access JWT is missing exp or past skew. */
export function isAccessTokenExpired(token: string, nowMs = Date.now()): boolean {
  const exp = jwtExpSeconds(token);
  if (exp == null) return true;
  return exp <= Math.floor(nowMs / 1000) + EXPIRY_SKEW_S;
}

/**
 * Cursor sometimes stores OSCrypt blobs as Electron's JSON Buffer encoding
 * (`{"type":"Buffer","data":[…]}`) instead of a safeStorage envelope string.
 */
export function parseElectronBufferJson(raw: string): Buffer | null {
  const text = raw.trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as { type?: unknown; data?: unknown };
    if (parsed.type !== "Buffer" || !Array.isArray(parsed.data)) return null;
    const bytes = parsed.data.map((n) => Number(n));
    if (bytes.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const buf = Buffer.from(bytes);
    return buf.length >= 4 ? buf : null;
  } catch {
    return null;
  }
}

function stateDbPaths(seat: SeatUser): string[] {
  const homes = new Set<string>();
  if (seat.home) homes.add(seat.home);
  if (process.env.HOME) homes.add(process.env.HOME);
  homes.add(homedir());
  return [...homes].map((home) =>
    join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
  );
}

function readItemTableValue(seat: SeatUser, key: string): string | null {
  for (const path of stateDbPaths(seat)) {
    if (!existsSync(path)) continue;
    try {
      const db = new Database(path, { readonly: true });
      const row = db.query("SELECT value FROM ItemTable WHERE key = ?").get(key) as {
        value?: string;
      } | null;
      db.close();
      const token = String(row?.value || "").trim();
      if (token) return token;
    } catch {
      /* locked or unreadable */
    }
  }
  return null;
}

function readRawAccessToken(seat: SeatUser): string | null {
  return readItemTableValue(seat, "cursorAuth/accessToken");
}

/** Why the keyring gave no usable password. */
export type KeyringProblem = "no_tool" | "no_entry" | "locked" | "no_answer" | "failed" | "wrong_key";

type KeyringResult = { password: string } | { problem: KeyringProblem; detail?: string };

/** What the KEYRING_LOOKUP_SCRIPT run means. `detail` is error text only, never the password. */
export function classifyKeyringLookup(r: {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error;
}): KeyringResult {
  const password = (r.stdout || "").replace(/\n$/, "");
  if (r.status === 0 && password) return { password };
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") return { problem: "no_answer" };
  if (r.status === 2) return { problem: "no_tool" };
  if (r.status === 3) return { problem: "no_entry" };
  if (r.status === 4) return { problem: "locked" };
  const detail = (r.stderr || r.error?.message || `exit ${r.status}`).trim().split("\n")[0]!.slice(0, 200);
  return { problem: /is ?locked|locked (object|collection)|prompt.*dismiss/i.test(detail) ? "locked" : "failed", detail };
}

const REFRESH = "then refresh Usage.";

/** What Usage tells the operator for each problem. */
export function keyringProblemMessage(problem: KeyringProblem): string {
  switch (problem) {
    case "locked":
      return `The login keyring is locked, so Home Base can't read the Cursor login. Unlock it on this laptop (opening Cursor does), ${REFRESH}`;
    case "no_answer":
      return `The login keyring didn't answer. If it is asking for a password on the laptop screen, enter it there, ${REFRESH}`;
    case "no_entry":
      return `The login keyring has no Cursor key. Open Cursor on this laptop, sign in again if it asks, ${REFRESH}`;
    case "no_tool":
      return `Home Base can't read the login keyring because a system package is missing. Install python3-gi and gir1.2-secret-1, ${REFRESH}`;
    case "wrong_key":
      return `The key in the login keyring doesn't open the saved Cursor login. Sign out of Cursor and back in, ${REFRESH}`;
    case "failed":
      return `Home Base couldn't read the login keyring. Check that you are signed in to the laptop's desktop, ${REFRESH} The reason is in the Home Base trace log.`;
  }
}

/** When the two app names fail differently, report the one that explains most. */
const PROBLEM_RANK: KeyringProblem[] = ["no_entry", "no_tool", "failed", "no_answer", "locked"];

/**
 * PyGObject lookup for the OSCrypt password. It must not ask for
 * LOAD_COLLECTIONS: that reads every item in the keyring, and one entry that is
 * listed but no longer exists then fails the whole lookup.
 */
export const KEYRING_LOOKUP_SCRIPT = [
  "import os, sys",
  "app = os.environ.get('HB_CURSOR_APP', '')",
  "schema = os.environ.get('HB_CURSOR_SCHEMA', '')",
  "try:",
  "  import gi",
  "  gi.require_version('Secret', '1')",
  "  from gi.repository import Secret",
  "except Exception:",
  "  raise SystemExit(2)",
  "try:",
  "  service = Secret.Service.get_sync(",
  "    Secret.ServiceFlags.OPEN_SESSION)",
  "  items = Secret.Service.search_sync(",
  "    service,",
  "    Secret.Schema.new(schema, Secret.SchemaFlags.NONE, {",
  "      'application': Secret.SchemaAttributeType.STRING,",
  "    }),",
  "    {'application': app},",
  "    Secret.SearchFlags.UNLOCK | Secret.SearchFlags.LOAD_SECRETS,",
  "  )",
  "  if not items: raise SystemExit(3)",
  "  secret = items[0].get_secret()",
  "  if secret is None: raise SystemExit(4)",
  "  text = secret.get_text()",
  "  if not text: raise SystemExit(3)",
  "  sys.stdout.write(text)",
  "except Exception as e:",
  "  sys.stderr.write(f'{type(e).__name__}: {e}')",
  "  raise SystemExit(5)",
].join("\n");

/**
 * Read Cursor's OSCrypt master password from the seat user's Secret Service.
 * Prefer secret-tool; fall back to PyGObject (gi.repository.Secret).
 */
function readLinuxOsCryptPassword(seat: SeatUser): KeyringResult {
  const runtime = `/run/user/${seat.uid}`;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: seat.home,
    USER: seat.name,
    LOGNAME: seat.name,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS:
      process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus`,
  };

  const apps = ["Cursor", "cursor"];

  const secretTool = Bun.which("secret-tool");
  if (secretTool) {
    for (const application of apps) {
      const argv = wrapArgvForUser(seat, [
        secretTool,
        "lookup",
        "xdg:schema",
        OSCRYPT_SCHEMA,
        "application",
        application,
      ]);
      const r = spawnSync(argv[0]!, argv.slice(1), {
        encoding: "utf8",
        env,
        timeout: 5_000,
      });
      const pw = (r.stdout || "").replace(/\n$/, "");
      if (r.status === 0 && pw) return { password: pw };
    }
  }

  // PyGObject is commonly present on GNOME seats even when secret-tool is not.
  const python = Bun.which("python3") || Bun.which("python");
  if (!python) return { problem: "no_tool" };

  let worst: { problem: KeyringProblem; detail?: string } = { problem: "no_entry" };
  for (const application of apps) {
    const argv = wrapArgvForUser(seat, [python, "-c", KEYRING_LOOKUP_SCRIPT]);
    const r = spawnSync(argv[0]!, argv.slice(1), {
      encoding: "utf8",
      env: {
        ...env,
        HB_CURSOR_APP: application,
        HB_CURSOR_SCHEMA: OSCRYPT_SCHEMA,
      },
      timeout: 8_000,
    });
    const result = classifyKeyringLookup(r);
    if ("password" in result) return result;
    if (PROBLEM_RANK.indexOf(result.problem) > PROBLEM_RANK.indexOf(worst.problem)) worst = result;
  }
  return worst;
}

type Unlocked = { plain: string; problem?: undefined } | { plain: null; problem?: KeyringProblem };

function unlockOsCryptBlob(blob: Buffer, seat: SeatUser): Unlocked {
  const version = blob.subarray(0, 3).toString("latin1");
  const keyring = process.platform === "linux" ? readLinuxOsCryptPassword(seat) : null;
  if (keyring && "password" in keyring) {
    const plain = decryptOsCryptAes(blob, keyring.password);
    if (plain) return { plain };
  }
  if (version === "v10") {
    const plain = decryptOsCryptAes(blob, LINUX_BASIC_PASSWORD);
    if (plain) return { plain };
  }
  if (!keyring) return { plain: null };
  if ("password" in keyring) return { plain: null, problem: "wrong_key" };
  appendTrace("warn", `Cursor login: keyring ${keyring.problem}${keyring.detail ? `: ${keyring.detail}` : ""}`, "usage");
  return { plain: null, problem: keyring.problem };
}

function unlockStoredSecret(raw: string, seat: SeatUser): Unlocked {
  const envelope = parseSafeStorageEnvelope(raw);
  if (envelope) return unlockOsCryptBlob(envelope, seat);
  const electronBuf = parseElectronBufferJson(raw);
  if (electronBuf) return unlockOsCryptBlob(electronBuf, seat);
  // Plaintext fallback (older builds / already-decrypted test fixtures).
  const plain = raw.trim();
  return plain ? { plain } : { plain: null };
}

function encryptedFailure(problem: KeyringProblem | undefined): CursorIdeSessionStatus {
  return {
    ok: false,
    reason: problem === "locked" || problem === "no_answer" || !problem ? "encrypted_locked" : "unreadable",
    message: problem
      ? keyringProblemMessage(problem)
      : "Cursor login is encrypted on this laptop and Home Base can't decrypt it here.",
  };
}

type DpopKey = {
  kind: "webcrypto-p256";
  v: 1;
  publicJwk: { kty: "EC"; crv: "P-256"; x: string; y: string };
  privateKeyD: string;
};

function parseDpopKeyJson(plain: string): DpopKey | null {
  try {
    const parsed = JSON.parse(plain) as {
      kind?: unknown;
      v?: unknown;
      publicJwk?: { kty?: unknown; crv?: unknown; x?: unknown; y?: unknown };
      privateKeyD?: unknown;
    };
    if (parsed.kind !== "webcrypto-p256" || parsed.v !== 1) return null;
    const x = String(parsed.publicJwk?.x || "");
    const y = String(parsed.publicJwk?.y || "");
    const d = String(parsed.privateKeyD || "");
    if (!x || !y || !d) return null;
    if (parsed.publicJwk?.kty !== "EC" || parsed.publicJwk?.crv !== "P-256") return null;
    return {
      kind: "webcrypto-p256",
      v: 1,
      publicJwk: { kty: "EC", crv: "P-256", x, y },
      privateKeyD: d,
    };
  } catch {
    return null;
  }
}

function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

async function signDpopProof(key: DpopKey, htu: string): Promise<string> {
  const publicJwk = key.publicJwk;
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: publicJwk.x, y: publicJwk.y, d: key.privateKeyD },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const url = new URL(htu);
  url.search = "";
  url.hash = "";
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: publicJwk };
  const payload = {
    jti: b64url(randomBytes(32)),
    htm: "POST",
    htu: url.toString(),
    iat: Math.floor(Date.now() / 1000),
  };
  const signingInput = `${b64url(Buffer.from(JSON.stringify(header)))}.${b64url(
    Buffer.from(JSON.stringify(payload)),
  )}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      new TextEncoder().encode(signingInput),
    ),
  );
  return `${signingInput}.${b64url(sig)}`;
}

/** Pure helper for unit tests: refresh-token shape Cursor binds to DPoP. */
export function isSessionRefreshToken(value: string): boolean {
  return value.startsWith("session_rt_");
}

export type CursorIdeSessionStatus =
  | { ok: true; token: string }
  | {
      ok: false;
      /** Machine-readable reason for UI copy. */
      reason: "missing" | "encrypted_locked" | "unreadable" | "expired";
      message: string;
    };

function decryptAccessToken(raw: string, seat: SeatUser): CursorIdeSessionStatus {
  if (isJwtAccessToken(raw)) {
    return { ok: true, token: raw };
  }

  const fingerprint = raw.slice(-24);
  if (
    tokenCache &&
    tokenCache.fingerprint === fingerprint &&
    Date.now() - tokenCache.at < CACHE_MS &&
    !isAccessTokenExpired(tokenCache.token)
  ) {
    return { ok: true, token: tokenCache.token };
  }

  if (raw.startsWith(SAFE_PREFIX)) {
    const blob = parseSafeStorageEnvelope(raw);
    const unlocked: Unlocked = blob ? unlockOsCryptBlob(blob, seat) : { plain: null };
    const token = unlocked.plain;
    if (token && isJwtAccessToken(token)) {
      tokenCache = { fingerprint, token, at: Date.now() };
      return { ok: true, token };
    }
    if (token || !blob) {
      return { ok: false, reason: "unreadable", message: "Cursor login on this laptop could not be read." };
    }
    return encryptedFailure(unlocked.problem);
  }

  return {
    ok: false,
    reason: "unreadable",
    message: "Cursor login on this laptop could not be read.",
  };
}

async function refreshAccessTokenWithDpop(
  seat: SeatUser,
  fingerprint: string,
): Promise<CursorIdeSessionStatus> {
  const refreshRaw = readItemTableValue(seat, "cursorAuth/refreshToken");
  const dpopRaw = readItemTableValue(seat, "cursorAuth/dpopKey");
  if (!refreshRaw || !dpopRaw) {
    return {
      ok: false,
      reason: "expired",
      message:
        "Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage.",
    };
  }

  const refresh = unlockStoredSecret(refreshRaw, seat);
  const dpop = unlockStoredSecret(dpopRaw, seat);
  const refreshToken = refresh.plain;
  const dpopPlain = dpop.plain;
  if (!refreshToken || !dpopPlain) return encryptedFailure(refresh.problem ?? dpop.problem);

  if (!isSessionRefreshToken(refreshToken)) {
    return {
      ok: false,
      reason: "expired",
      message:
        "Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage.",
    };
  }

  const dpopKey = parseDpopKeyJson(dpopPlain);
  if (!dpopKey) {
    return {
      ok: false,
      reason: "unreadable",
      message: "Cursor login on this laptop could not be read.",
    };
  }

  try {
    const proof = await signDpopProof(dpopKey, OAUTH_TOKEN_URL);
    const res = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        DPoP: proof,
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: OAUTH_CLIENT_ID,
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const json = (await res.json().catch(() => null)) as {
      access_token?: unknown;
      error?: unknown;
      shouldLogout?: unknown;
    } | null;
    const access = typeof json?.access_token === "string" ? json.access_token.trim() : "";
    if (!res.ok || !access || !isJwtAccessToken(access)) {
      const signedOut = json?.shouldLogout === true;
      return {
        ok: false,
        reason: "expired",
        message: signedOut
          ? "Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage."
          : "Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage.",
      };
    }
    tokenCache = { fingerprint, token: access, at: Date.now() };
    return { ok: true, token: access };
  } catch {
    return {
      ok: false,
      reason: "expired",
      message:
        "Cursor session expired. Open Cursor on this laptop and sign in again, then refresh Usage.",
    };
  }
}

/**
 * Resolve the Cursor IDE session JWT for dashboard Spending calls.
 * Refreshes a DPoP-bound session when the access JWT is expired.
 * Never logs or returns the token outside this module's callers.
 */
export async function resolveCursorIdeAccessToken(opts?: {
  forceRefresh?: boolean;
}): Promise<CursorIdeSessionStatus> {
  const seat = detectSeatUser();
  const raw = readRawAccessToken(seat);
  if (!raw) {
    return {
      ok: false,
      reason: "missing",
      message: "Sign in to Cursor on this laptop.",
    };
  }

  const decrypted = decryptAccessToken(raw, seat);
  if (!decrypted.ok) return decrypted;

  const fingerprint = raw.slice(-24);
  const needsRefresh = opts?.forceRefresh === true || isAccessTokenExpired(decrypted.token);
  if (!needsRefresh) return decrypted;

  if (!refreshInFlight) {
    refreshInFlight = refreshAccessTokenWithDpop(seat, fingerprint).finally(() => {
      refreshInFlight = null;
    });
  }
  return refreshInFlight;
}

/** Clear the short-lived decrypted token cache (tests). */
export function clearCursorIdeSessionCache(): void {
  tokenCache = null;
  refreshInFlight = null;
}
