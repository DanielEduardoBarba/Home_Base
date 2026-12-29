/**
 * Owner-only Expo and Apple credentials for EAS builds and App Store submit.
 * Encrypted at rest under a root-owned directory outside every project tree.
 * Status responses never include secret values.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { registerExtraValueRedactor } from "./redact";

export type ExpoAuth =
  | { kind: "token"; token: string }
  | { kind: "password"; username: string; password: string };

export type AppleAuth =
  | { kind: "asc"; keyId: string; issuerId: string; p8: string; teamId?: string; teamType?: string }
  | { kind: "appleId"; appleId: string; appSpecificPassword: string };

export type ExpoAuthMode = "token" | "password";
export type CredentialSlot = "expoToken" | "expoPassword" | "appleAsc" | "applePassword";

type SlotMeta = { updatedAt?: number; lastUsedAt?: number };

type Store = {
  expoToken?: { token: string };
  expoPassword?: { username: string; password: string };
  appleAsc?: { keyId: string; issuerId: string; p8: string; teamId?: string; teamType?: string };
  applePassword?: { appleId: string; appSpecificPassword: string };
  meta?: Partial<Record<CredentialSlot, SlotMeta>>;
  authMode?: ExpoAuthMode;
  projectAuth?: Record<string, ExpoAuthMode>;
};

function testMode(): boolean {
  return process.env.HOMEBASE_EXPO_TEST === "1";
}

export function expoCredentialDir(): string {
  const override = (process.env.HOMEBASE_EXPO_DIR || "").trim();
  if (testMode() && override) return resolve(override);
  if (testMode()) return resolve(process.env.HOMEBASE_RUNTIME || "/tmp", "expo-credentials");
  return "/var/lib/homebased-expo";
}

function keyPath(): string {
  return join(expoCredentialDir(), "vault.key");
}
function storePath(): string {
  return join(expoCredentialDir(), "credentials.enc");
}
function allowPath(): string {
  return join(expoCredentialDir(), "submit-allow.json");
}
function buildAllowPath(): string {
  return join(expoCredentialDir(), "build-allow.json");
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

export class ExpoCredentialStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpoCredentialStoreError";
  }
}

function ensureDir(): void {
  const dir = expoCredentialDir();
  try {
    const existing = lstatSync(dir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new ExpoCredentialStoreError("Expo credential directory is a symlink or not a directory");
    }
  } catch (err) {
    if (err instanceof ExpoCredentialStoreError) throw err;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const created = lstatSync(dir);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new ExpoCredentialStoreError("Expo credential directory is a symlink or not a directory");
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* test dirs may already exist */
  }
  if (isRoot()) {
    try {
      const { chownSync } = require("node:fs") as typeof import("node:fs");
      chownSync(dir, 0, 0);
    } catch {
      /* best effort in tests */
    }
  }
}

function expectedOwner(): number {
  if (isRoot()) return 0;
  if (testMode() && typeof process.getuid === "function") return process.getuid();
  return 0;
}

function assertSecureFile(path: string): void {
  const st = lstatSync(path);
  const label = path.endsWith("vault.key") ? "Expo credential key" : "Expo credential file";
  if (st.isSymbolicLink()) throw new Error(`${label} is a symlink`);
  if (!st.isFile()) throw new Error(`${label} is not a regular file`);
  if ((st.mode & 0o777) !== 0o600) throw new Error(`${label} mode is not 0600`);
  if (st.uid !== expectedOwner()) {
    throw new Error(`${label} is owned by uid ${st.uid}, expected uid ${expectedOwner()}`);
  }
}

function readSecureFile(path: string): Buffer {
  assertSecureFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== expectedOwner()) {
      throw new Error("Expo credential file failed the open check");
    }
    const buf = Buffer.alloc(st.size);
    readSync(fd, buf, 0, st.size, 0);
    return buf;
  } finally {
    closeSync(fd);
  }
}

function vaultKey(): Buffer {
  ensureDir();
  const path = keyPath();
  if (existsSync(path) || (() => { try { lstatSync(path); return true; } catch { return false; } })()) {
    const buf = readSecureFile(path);
    if (buf.length !== 32) throw new Error("Expo credential key is unreadable");
    return buf;
  }
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  chmodSync(path, 0o600);
  if (isRoot()) {
    try {
      const { chownSync } = require("node:fs") as typeof import("node:fs");
      chownSync(path, 0, 0);
    } catch {
      /* ignore */
    }
  }
  return key;
}

function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", vaultKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ct.toString("base64"),
  });
}

function decrypt(blob: string): string | null {
  // Key permission failures must surface as themselves. Only a bad ciphertext
  // is an authentication failure.
  const key = vaultKey();
  try {
    const o = JSON.parse(blob) as { iv?: string; tag?: string; ct?: string };
    if (!o.iv || !o.tag || !o.ct) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(o.iv, "base64"));
    decipher.setAuthTag(Buffer.from(o.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(o.ct, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

function readStore(): Store {
  const path = storePath();
  try {
    lstatSync(path);
  } catch {
    return {};
  }
  let blob: string;
  try {
    blob = readSecureFile(path).toString("utf8");
  } catch (err) {
    throw new ExpoCredentialStoreError(err instanceof Error ? err.message : "Expo credential store is unhealthy");
  }
  let plain: string | null;
  try {
    plain = decrypt(blob);
  } catch (err) {
    throw new ExpoCredentialStoreError(err instanceof Error ? err.message : "Expo credential store is unhealthy");
  }
  if (!plain) throw new ExpoCredentialStoreError("Expo credential store failed authentication");
  try {
    return JSON.parse(plain) as Store;
  } catch {
    throw new ExpoCredentialStoreError("Expo credential store is unreadable");
  }
}

function writeStore(store: Store): void {
  ensureDir();
  const path = storePath();
  writeFileSync(path, encrypt(JSON.stringify(store)), { mode: 0o600 });
  chmodSync(path, 0o600);
  if (isRoot()) {
    try {
      const { chownSync } = require("node:fs") as typeof import("node:fs");
      chownSync(path, 0, 0);
    } catch {
      /* ignore */
    }
  }
  syncRedactor(store);
}

function secretValues(store: Store): string[] {
  const out: string[] = [];
  if (store.expoToken) out.push(store.expoToken.token);
  if (store.expoPassword) out.push(store.expoPassword.password, store.expoPassword.username);
  if (store.appleAsc) out.push(store.appleAsc.p8, store.appleAsc.keyId, store.appleAsc.issuerId);
  if (store.applePassword) out.push(store.applePassword.appSpecificPassword, store.applePassword.appleId);
  return out.filter((v) => v && v.length >= 8);
}

function slotStatus(store: Store, slot: CredentialSlot, saved: boolean) {
  const meta = store.meta?.[slot];
  return {
    saved,
    type: slot,
    updatedAt: meta?.updatedAt || null,
    lastUsedAt: meta?.lastUsedAt || null,
  };
}

function touch(store: Store, slot: CredentialSlot, field: "updatedAt" | "lastUsedAt"): void {
  store.meta = store.meta || {};
  store.meta[slot] = { ...(store.meta[slot] || {}), [field]: Date.now() };
}

function syncRedactor(store: Store): void {
  const values = secretValues(store);
  registerExtraValueRedactor((text) => {
    let s = text;
    for (const value of values) {
      if (value && s.includes(value)) s = s.split(value).join("[redacted]");
    }
    return s;
  });
}

export function loadExpoCredentialRedactor(): void {
  try {
    syncRedactor(readStore());
  } catch {
    /* status callers report the store error; do not crash the request */
  }
}

export function globalAuthMode(): ExpoAuthMode {
  return readStore().authMode === "password" ? "password" : "token";
}

export function effectiveAuthMode(projectId: string): ExpoAuthMode {
  const override = readStore().projectAuth?.[projectId];
  if (override === "password" || override === "token") return override;
  return globalAuthMode();
}

export function setGlobalAuthMode(mode: ExpoAuthMode): void {
  const store = readStore();
  store.authMode = mode;
  writeStore(store);
}

export function setProjectAuthMode(projectId: string, mode: ExpoAuthMode | "default"): void {
  const store = readStore();
  store.projectAuth = store.projectAuth || {};
  if (mode === "default") delete store.projectAuth[projectId];
  else store.projectAuth[projectId] = mode;
  writeStore(store);
}

export function expoCredentialStatus() {
  let store: Store;
  try {
    store = readStore();
  } catch (err) {
    return {
      healthy: false,
      error: err instanceof Error ? err.message : "Expo credential store is unhealthy",
      authMode: "token" as const,
      projectAuth: {},
      submitAllow: {},
      buildAllow: {},
      slots: {
        expoToken: { saved: false, type: "expoToken", updatedAt: null, lastUsedAt: null },
        expoPassword: { saved: false, type: "expoPassword", updatedAt: null, lastUsedAt: null },
        appleAsc: { saved: false, type: "appleAsc", updatedAt: null, lastUsedAt: null },
        applePassword: { saved: false, type: "applePassword", updatedAt: null, lastUsedAt: null },
      },
    };
  }
  return {
    healthy: true,
    authMode: globalAuthMode(),
    projectAuth: store.projectAuth || {},
    submitAllow: mcpSubmitAllowMap(),
    buildAllow: buildAllowMap(),
    slots: {
      expoToken: slotStatus(store, "expoToken", Boolean(store.expoToken)),
      expoPassword: slotStatus(store, "expoPassword", Boolean(store.expoPassword)),
      appleAsc: slotStatus(store, "appleAsc", Boolean(store.appleAsc)),
      applePassword: slotStatus(store, "applePassword", Boolean(store.applePassword)),
    },
  };
}

/** MCP-safe: saved yes/no only, for the global default mode. */
export function expoCredentialSavedFlags(): { expoSaved: boolean; appleSaved: boolean } {
  const store = readStore();
  const mode = globalAuthMode();
  return {
    expoSaved: mode === "password" ? Boolean(store.expoPassword) : Boolean(store.expoToken),
    appleSaved: mode === "password" ? Boolean(store.applePassword) : Boolean(store.appleAsc),
  };
}

export function saveExpoAuth(auth: ExpoAuth) {
  const store = readStore();
  if (auth.kind === "token") {
    if (!auth.token.trim()) throw new Error("Expo token is required");
    store.expoToken = { token: auth.token.trim() };
    touch(store, "expoToken", "updatedAt");
  } else {
    if (!auth.username.trim() || !auth.password) throw new Error("Expo username and password are required");
    store.expoPassword = { username: auth.username.trim(), password: auth.password };
    touch(store, "expoPassword", "updatedAt");
  }
  writeStore(store);
  return expoCredentialStatus();
}

export function saveAppleAuth(auth: AppleAuth) {
  const store = readStore();
  if (auth.kind === "asc") {
    if (!auth.keyId.trim() || !auth.issuerId.trim() || !auth.p8.includes("PRIVATE KEY")) {
      throw new Error("App Store Connect key ID, issuer ID, and .p8 are required");
    }
    store.appleAsc = {
      keyId: auth.keyId.trim(),
      issuerId: auth.issuerId.trim(),
      p8: auth.p8,
      teamId: auth.teamId,
      teamType: auth.teamType,
    };
    touch(store, "appleAsc", "updatedAt");
  } else {
    if (!auth.appleId.trim() || !auth.appSpecificPassword) {
      throw new Error("Apple ID and app-specific password are required");
    }
    store.applePassword = { appleId: auth.appleId.trim(), appSpecificPassword: auth.appSpecificPassword };
    touch(store, "applePassword", "updatedAt");
  }
  writeStore(store);
  return expoCredentialStatus();
}

export function deleteExpoAuth(which: CredentialSlot) {
  const store = readStore();
  if (which === "expoToken") delete store.expoToken;
  else if (which === "expoPassword") delete store.expoPassword;
  else if (which === "appleAsc") delete store.appleAsc;
  else if (which === "applePassword") delete store.applePassword;
  else throw new Error("unknown credential slot");
  if (store.meta) delete store.meta[which];
  writeStore(store);
  return expoCredentialStatus();
}

export function markSlotUsed(slot: CredentialSlot): void {
  const store = readStore();
  touch(store, slot, "lastUsedAt");
  writeStore(store);
}

/** Secrets for the EAS child environment only. Never return these from an API. */
export function expoSecretsForRunner(projectId: string): {
  mode: ExpoAuthMode;
  expoToken?: string;
  expoPassword?: { username: string; password: string };
  appleAsc?: { keyId: string; issuerId: string; p8: string; teamId?: string; teamType?: string };
  applePassword?: { appleId: string; appSpecificPassword: string };
} {
  const store = readStore();
  const mode = effectiveAuthMode(projectId);
  if (mode === "password") {
    return { mode, expoPassword: store.expoPassword, applePassword: store.applePassword };
  }
  return { mode, expoToken: store.expoToken?.token, appleAsc: store.appleAsc };
}

export function ascKeyPath(): string {
  return join(expoCredentialDir(), "asc.p8");
}

function readAllow(): Record<string, boolean> {
  try {
    return JSON.parse(readFileSync(allowPath(), "utf8")) as Record<string, boolean>;
  } catch {
    return {};
  }
}

export function mcpSubmitAllowed(projectId: string): boolean {
  return readAllow()[projectId] === true;
}

export function setMcpSubmitAllowed(projectId: string, allowed: boolean): Record<string, boolean> {
  ensureDir();
  const next = readAllow();
  next[projectId] = allowed;
  writeFileSync(allowPath(), JSON.stringify(next), { mode: 0o600 });
  chmodSync(allowPath(), 0o600);
  return next;
}

export function mcpSubmitAllowMap(): Record<string, boolean> {
  return readAllow();
}

function buildAllowMap(): Record<string, boolean> {
  try {
    return JSON.parse(readFileSync(buildAllowPath(), "utf8")) as Record<string, boolean>;
  } catch {
    return {};
  }
}

/** Builds are allowed unless the owner turns a project off. */
export function expoBuildAllowed(projectId: string): boolean {
  return buildAllowMap()[projectId] !== false;
}

export function setExpoBuildAllowed(projectId: string, allowed: boolean): Record<string, boolean> {
  ensureDir();
  const next = buildAllowMap();
  next[projectId] = allowed;
  writeFileSync(buildAllowPath(), JSON.stringify(next), { mode: 0o600 });
  chmodSync(buildAllowPath(), 0o600);
  return next;
}

export function clearExpoCredentialFilesForTests(): void {
  for (const path of [storePath(), keyPath(), allowPath(), buildAllowPath(), ascKeyPath()]) {
    try {
      unlinkSync(path);
    } catch {
      /* absent */
    }
  }
}
