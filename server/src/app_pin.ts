/**
 * App PIN — salted SHA-256 in runtime storage. Lock state is server-side so a
 * page refresh cannot bypass the gate while the PIN remains enabled.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { assertNotLocked, FAIL_THRESHOLD, HttpError, lockoutStatus, recordFailure, remainingAttempts, type AuthEventCtx } from "./auth";

const APP_PIN_PATH = join(RUNTIME_DIR, "app_pin.json");
const DEFAULT_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_AWAY_GRACE_MS = 30_000;
export const MAX_AWAY_GRACE_MS = 10 * 60_000;

export type AppPinFile = {
  enabled: boolean;
  salt: string;
  hash: string;
  idleMs: number;
  locked: boolean;
  /** How long a hidden tab may stay away before the server locks (0 = lock on hide). */
  awayGraceMs: number;
  /** Server clock when a page reported hidden; null while present. */
  awayAt: number | null;
};

export function isValidAwayGraceMs(ms: unknown): ms is number {
  return (
    typeof ms === "number" &&
    Number.isInteger(ms) &&
    ms >= 0 &&
    ms <= MAX_AWAY_GRACE_MS
  );
}

function chmodPrivate(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function emptyPin(): AppPinFile {
  return {
    enabled: false,
    salt: "",
    hash: "",
    idleMs: DEFAULT_IDLE_MS,
    locked: false,
    awayGraceMs: DEFAULT_AWAY_GRACE_MS,
    awayAt: null,
  };
}

function loadPin(): AppPinFile {
  if (!existsSync(APP_PIN_PATH)) return emptyPin();
  try {
    const raw = JSON.parse(readFileSync(APP_PIN_PATH, "utf8")) as Partial<AppPinFile>;
    const idle = Number(raw.idleMs);
    const enabled = !!raw.enabled && !!raw.salt && !!raw.hash;
    const locked = !!raw.locked && enabled;
    const awayAt = Number(raw.awayAt);
    return {
      enabled,
      salt: String(raw.salt || ""),
      hash: String(raw.hash || ""),
      idleMs:
        Number.isFinite(idle) && idle >= 60_000
          ? Math.min(idle, 60 * 60_000)
          : DEFAULT_IDLE_MS,
      locked,
      awayGraceMs: isValidAwayGraceMs(raw.awayGraceMs)
        ? raw.awayGraceMs
        : DEFAULT_AWAY_GRACE_MS,
      awayAt:
        enabled && !locked && raw.awayAt != null && Number.isFinite(awayAt) && awayAt > 0
          ? awayAt
          : null,
    };
  } catch {
    return emptyPin();
  }
}

/**
 * Server-side away deadline: once a hidden page has been gone longer than the
 * grace, latch the lock so a later "present" cannot clear it. A server clock
 * that moved backwards past awayAt fails closed.
 */
function applyAwayDeadline(data: AppPinFile, now: number): AppPinFile {
  if (!data.enabled || data.locked || data.awayAt == null) return data;
  if (now - data.awayAt >= data.awayGraceMs || now < data.awayAt) {
    data.locked = true;
    data.awayAt = null;
    savePin(data);
  }
  return data;
}

function loadPinAt(now: number): AppPinFile {
  return applyAwayDeadline(loadPin(), now);
}

function savePin(data: AppPinFile): void {
  ensureRuntimeDirs();
  writeFileSync(APP_PIN_PATH, JSON.stringify(data, null, 2));
  chmodPrivate(APP_PIN_PATH);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hashPin(saltHex: string, pin: string): string {
  return sha256Hex(`${saltHex}:${pin}`);
}

function safeEqualHex(a: string, b: string): boolean {
  try {
    const ba = Buffer.from(a, "hex");
    const bb = Buffer.from(b, "hex");
    if (ba.length !== bb.length || ba.length === 0) return false;
    return timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

export function appPinStatus(now = Date.now()): {
  enabled: boolean;
  locked: boolean;
  idleMs: number;
  awayGraceMs: number;
  lockout: ReturnType<typeof import("./auth").lockoutStatus>;
} {
  const data = loadPinAt(now);
  return {
    enabled: data.enabled,
    locked: data.enabled && data.locked,
    idleMs: data.idleMs,
    awayGraceMs: data.awayGraceMs,
    lockout: lockoutStatus(),
  };
}

export function isAppPinEnabled(): boolean {
  return loadPin().enabled;
}

export function isAppPinLocked(now = Date.now()): boolean {
  const data = loadPinAt(now);
  return data.enabled && data.locked;
}

export function setAppPinIdleMs(ms: number): { idleMs: number } {
  const data = loadPin();
  data.idleMs = Math.max(60_000, Math.min(Math.floor(ms) || DEFAULT_IDLE_MS, 60 * 60_000));
  savePin(data);
  return { idleMs: data.idleMs };
}

/** Rejects (never clamps) out-of-range values: 0..MAX_AWAY_GRACE_MS whole ms. */
export function setAppPinAwayGraceMs(ms: unknown): { awayGraceMs: number } {
  if (!isValidAwayGraceMs(ms)) {
    throw new HttpError(400, {
      code: "bad_away_grace",
      message: `Away grace must be a whole number of ms from 0 to ${MAX_AWAY_GRACE_MS}`,
    });
  }
  const data = loadPin();
  data.awayGraceMs = ms;
  savePin(data);
  return { awayGraceMs: data.awayGraceMs };
}

/**
 * Page reported hidden (tab switch / blur while alive). Records the first
 * away time only — repeat reports never extend the window. Grace 0 locks now.
 */
export function markAppPinAway(now = Date.now()): { locked: boolean } {
  const data = loadPinAt(now);
  if (!data.enabled) return { locked: false };
  if (data.locked) return { locked: true };
  if (data.awayGraceMs === 0) {
    data.locked = true;
    data.awayAt = null;
    savePin(data);
    return { locked: true };
  }
  if (data.awayAt == null) {
    data.awayAt = now;
    savePin(data);
  }
  return { locked: false };
}

/**
 * A visible page is back. Inside the grace this clears the away record; past
 * it the deadline has already latched the lock and only the PIN unlocks.
 */
export function markAppPinPresent(now = Date.now()): { locked: boolean } {
  const data = loadPinAt(now);
  if (!data.enabled) return { locked: false };
  if (data.locked) return { locked: true };
  if (data.awayAt != null) {
    data.awayAt = null;
    savePin(data);
  }
  return { locked: false };
}

export function lockAppPin(): { locked: boolean } {
  const data = loadPin();
  if (!data.enabled) {
    throw new HttpError(400, { code: "pin_disabled", message: "App PIN is not enabled" });
  }
  data.locked = true;
  data.awayAt = null;
  savePin(data);
  return { locked: true };
}

export function verifyAppPin(pin: string): boolean {
  if (!/^\d{4}$/.test(pin)) return false;
  const data = loadPin();
  if (!data.enabled || !data.salt || !data.hash) return false;
  return safeEqualHex(hashPin(data.salt, pin), data.hash);
}

export function unlockAppPin(
  pin: string,
  ip = "unknown",
  ctx: AuthEventCtx = {},
): { locked: boolean } {
  assertNotLocked();
  if (!verifyAppPin(pin)) {
    const info = recordFailure(ip, "invalid_pin", { userAgent: ctx.userAgent, path: ctx.path });
    throw new HttpError(401, {
      code: "bad_pin",
      message: "Incorrect PIN",
      failCount: info.failCount,
      retryAfter: info.retryAfter,
      remainingAttempts: remainingAttempts(info.failCount),
      threshold: FAIL_THRESHOLD,
    });
  }
  const data = loadPin();
  data.locked = false;
  data.awayAt = null;
  savePin(data);
  try {
    const { recordSecurityEvent } = require("./security_log") as typeof import("./security_log");
    recordSecurityEvent({
      event: "pin_success",
      source: "ui",
      result: "success",
      ip,
      userAgent: ctx.userAgent,
      path: ctx.path,
      status: 200,
    });
  } catch {
    /* ignore */
  }
  return { locked: false };
}

export function setAppPin(pin: string, currentPin?: string): { enabled: boolean } {
  if (!/^\d{4}$/.test(pin)) {
    throw new HttpError(400, { code: "bad_pin", message: "PIN must be 4 digits" });
  }
  const data = loadPin();
  if (data.enabled) {
    if (!currentPin || !verifyAppPin(currentPin)) {
      throw new HttpError(401, { code: "bad_pin", message: "Current PIN is incorrect" });
    }
  }
  const salt = randomBytes(16).toString("hex");
  savePin({
    enabled: true,
    salt,
    hash: hashPin(salt, pin),
    idleMs: data.idleMs || DEFAULT_IDLE_MS,
    locked: false,
    awayGraceMs: data.awayGraceMs,
    awayAt: null,
  });
  return { enabled: true };
}

export function clearAppPin(currentPin: string): { enabled: boolean } {
  if (!verifyAppPin(currentPin)) {
    throw new HttpError(401, { code: "bad_pin", message: "Current PIN is incorrect" });
  }
  const { awayGraceMs } = loadPin();
  savePin({ ...emptyPin(), awayGraceMs });
  return { enabled: false };
}

/** One-time migrate from browser-local salt/hash (no plaintext PIN). */
export function importAppPin(opts: {
  salt: string;
  hash: string;
  idleMs?: number;
}): { enabled: boolean; imported: boolean } {
  const data = loadPin();
  if (data.enabled) return { enabled: true, imported: false };
  const salt = String(opts.salt || "").trim();
  const hash = String(opts.hash || "").trim();
  if (!/^[0-9a-f]{32}$/i.test(salt) || !/^[0-9a-f]{64}$/i.test(hash)) {
    throw new HttpError(400, { code: "bad_pin", message: "Invalid PIN material" });
  }
  const idle = Number(opts.idleMs);
  savePin({
    enabled: true,
    salt: salt.toLowerCase(),
    hash: hash.toLowerCase(),
    idleMs:
      Number.isFinite(idle) && idle >= 60_000
        ? Math.min(idle, 60 * 60_000)
        : DEFAULT_IDLE_MS,
    locked: true,
    awayGraceMs: data.awayGraceMs,
    awayAt: null,
  });
  return { enabled: true, imported: true };
}
