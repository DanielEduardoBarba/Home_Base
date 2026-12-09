/**
 * Phase 4 Factory secrets. Off until the Floor's phase4Enabled flag is on.
 * Values are AES-GCM in .runtime/factory_secrets.json (0600), keyed by
 * floor + environment + name. Metadata lives in a separate file and never
 * carries a value, hint, length, or hash. Deploy injection is in-process
 * only. Copying to EAS or GitHub Actions is a later seam and does no I/O.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { HttpError } from "../auth";
import { normalizeBotSecretName } from "../bot_secrets";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { registerExtraValueRedactor } from "../redact";
import { decryptSecret, encryptSecret } from "../secrets_vault";
import type { Actor, Floor, SecretRef } from "./floors";
import { getFloor, _replaceFloorRecord } from "./floors";
import { appendEntry } from "./ledger";
import { EVALUATE_FLOOR_ACTION_CALL_SITES, evaluateFloorAction } from "./policy";
import { isSecretShaped, scrubText } from "./scrub";

export const FACTORY_SECRETS_POLICY_CALL_SITE =
  "server/src/factory/secrets.ts:assertFactorySecretAllowed";

export const FACTORY_SECRET_KINDS = [
  "db_password",
  "signing_key",
  "session_key",
  "webhook_secret",
  "internal_api_token",
  "test_account_password",
] as const;

export type FactorySecretKind = (typeof FACTORY_SECRET_KINDS)[number];
export type FactorySecretEnvironment = SecretRef["environment"];
export type FactorySecretUsageAction = "generate" | "rotate" | "set" | "inject";

export type FactorySecretUsage = {
  floorId: string;
  name: string;
  environment: FactorySecretEnvironment;
  actor: { type: Actor["type"]; id: string };
  action: FactorySecretUsageAction;
  time: number;
};

/** Later phase. This phase does not call EAS or GitHub. */
export const FACTORY_SECRET_COPY_TARGETS = ["eas", "github_actions"] as const;
export type FactorySecretCopyTarget = (typeof FACTORY_SECRET_COPY_TARGETS)[number];

const MIN_SECRET_LEN = 8;
const MAX_SECRET_LEN = 16_384;
const MAX_SECRETS_PER_FLOOR = 128;
const PROVIDER_KIND = "provider";

const FORBIDDEN_PUBLIC_KEYS = new Set([
  "value",
  "hint",
  "length",
  "hash",
  "secret",
  "blob",
  "plaintext",
  "password",
  "ciphertext",
]);

type ValueRow = { blob: string; kind: string; updatedAt: number };
type ValueStore = {
  version: 1;
  floors: Record<string, Record<string, Record<string, ValueRow>>>;
};
type MetaStore = { version: 1; refs: SecretRef[] };

const valuesPath = () => join(RUNTIME_DIR, "factory_secrets.json");
const metaPath = () => join(RUNTIME_DIR, "factory_secret_refs.json");
const usagePath = () => join(RUNTIME_DIR, "factory_secret_usage.jsonl");

function emptyValues(): ValueStore {
  return { version: 1, floors: {} };
}

function emptyMeta(): MetaStore {
  return { version: 1, refs: [] };
}

function readValueStore(): ValueStore {
  ensureRuntimeDirs();
  const path = valuesPath();
  if (!existsSync(path)) return emptyValues();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as ValueStore;
    if (!raw || raw.version !== 1 || !raw.floors || typeof raw.floors !== "object") {
      throw new HttpError(500, "factory secrets store is unreadable");
    }
    return raw;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(500, "factory secrets store is unreadable");
  }
}

function readMetaStore(): MetaStore {
  ensureRuntimeDirs();
  const path = metaPath();
  if (!existsSync(path)) return emptyMeta();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as MetaStore;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.refs)) {
      throw new HttpError(500, "factory secret metadata is unreadable");
    }
    return raw;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(500, "factory secret metadata is unreadable");
  }
}

function writePrivateJson(path: string, body: unknown): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function writeValueStore(store: ValueStore): void {
  valueCache = null;
  writePrivateJson(valuesPath(), store);
}

function writeMetaStore(store: MetaStore): void {
  writePrivateJson(metaPath(), store);
}

function loadFloor(idOrSlug: string): Floor {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.settings?.phase4Enabled !== true) {
    throw new HttpError(403, "phase 4 is off");
  }
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  return floor;
}

function assertHuman(actor: Actor | null | undefined): Actor {
  if (!actor || actor.type !== "human" || !String(actor.id || "").trim()) {
    throw new HttpError(403, "factory secrets are human-only");
  }
  return { type: "human", id: String(actor.id).trim() };
}

function assertInjectActor(actor: Actor | null | undefined): Actor {
  if (!actor || !String(actor.id || "").trim()) {
    throw new HttpError(403, "factory secret injection requires an actor");
  }
  if (actor.type === "bot") {
    throw new HttpError(403, "bots cannot read factory secrets");
  }
  if (actor.type !== "human" && actor.type !== "system") {
    throw new HttpError(403, "factory secret injection requires a human or system actor");
  }
  return { type: actor.type, id: String(actor.id).trim() };
}

function assertFactorySecretAllowed(
  floor: Floor,
  env: FactorySecretEnvironment | null,
): void {
  if (!EVALUATE_FLOOR_ACTION_CALL_SITES.includes(FACTORY_SECRETS_POLICY_CALL_SITE)) {
    throw new HttpError(500, "factory secrets policy call site is not registered");
  }
  const gate = evaluateFloorAction(floor, {
    action: "createSecrets",
    ...(env ? { env } : {}),
  });
  if (!gate.allowed) throw new HttpError(403, gate.reason);
}

function cleanName(raw: unknown): string {
  const name = normalizeBotSecretName(raw);
  if (isSecretShaped(name) || scrubText(name) !== name) {
    throw new HttpError(400, "secret name looks like a secret");
  }
  return name;
}

function cleanEnv(raw: unknown): FactorySecretEnvironment {
  const env = String(raw ?? "").trim().toLowerCase();
  if (env !== "test" && env !== "staging" && env !== "production") {
    throw new HttpError(400, "environment must be test, staging, or production");
  }
  return env;
}

function cleanKind(raw: unknown): FactorySecretKind {
  const kind = String(raw ?? "").trim().toLowerCase();
  if (!(FACTORY_SECRET_KINDS as readonly string[]).includes(kind)) {
    throw new HttpError(400, "unknown secret kind");
  }
  return kind as FactorySecretKind;
}

function cleanValue(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HttpError(400, "secret value required");
  }
  if (raw.length > MAX_SECRET_LEN) throw new HttpError(400, "secret value too long");
  if (raw.length < MIN_SECRET_LEN) throw new HttpError(400, "secret value is too short");
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw new HttpError(400, "secret value has invalid characters");
  }
  return raw;
}

function generatedValue(): string {
  const plain = randomBytes(32).toString("base64url");
  if (plain.length < MIN_SECRET_LEN) {
    throw new HttpError(500, "generated secret was empty");
  }
  return plain;
}

function locationFor(environment: FactorySecretEnvironment, name: string): SecretRef["location"] {
  return { store: "homebase_vault", path: `${environment}/${name}` };
}

function assertPublic(value: unknown, seen = new Set<object>()): void {
  if (!value || typeof value !== "object") return;
  if (seen.has(value as object)) return;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) assertPublic(item, seen);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PUBLIC_KEYS.has(key)) {
      throw new HttpError(500, "refusing to return a secret field");
    }
    assertPublic(child, seen);
  }
}

function refuseIfContains(serialized: string, plains: string[]): void {
  for (const plain of plains) {
    if (plain && serialized.includes(plain)) {
      throw new HttpError(500, "refusing to record a secret value");
    }
  }
}

function publicRef(row: SecretRef): SecretRef {
  const env = row.environment;
  if (env !== "test" && env !== "staging" && env !== "production") {
    throw new HttpError(500, "invalid secret metadata");
  }
  const store = row.location?.store;
  if (store !== "homebase_vault" && store !== "eas" && store !== "github_actions" && store !== "other") {
    throw new HttpError(500, "invalid secret metadata");
  }
  const actorType = row.createdBy?.type;
  if (actorType !== "human" && actorType !== "bot" && actorType !== "system") {
    throw new HttpError(500, "invalid secret metadata");
  }
  const name = scrubText(String(row.name || ""));
  const path = row.location?.path != null ? scrubText(String(row.location.path)) : undefined;
  const out: SecretRef = {
    id: scrubText(String(row.id || "")),
    floorId: String(row.floorId || ""),
    name,
    environment: env,
    location: {
      store,
      ...(path ? { path } : {}),
    },
    createdBy: {
      type: actorType,
      id: scrubText(String(row.createdBy.id || "")),
    },
    createdAt: Number(row.createdAt) || 0,
  };
  if (row.rotatedAt != null) out.rotatedAt = Number(row.rotatedAt) || 0;
  if (row.lastUsedAt != null) out.lastUsedAt = Number(row.lastUsedAt) || 0;
  assertPublic(out);
  return out;
}

function valueRow(
  store: ValueStore,
  floorId: string,
  env: string,
  name: string,
): ValueRow | null {
  const row = store.floors[floorId]?.[env]?.[name];
  if (!row || typeof row.blob !== "string" || typeof row.kind !== "string") return null;
  return row;
}

function metaIndex(store: MetaStore, floorId: string, env: string, name: string): number {
  return store.refs.findIndex(
    (ref) => ref.floorId === floorId && ref.environment === env && ref.name === name,
  );
}

function countForFloor(floorId: string, values: ValueStore, meta: MetaStore): number {
  const keys = new Set<string>();
  for (const ref of meta.refs) {
    if (ref.floorId === floorId) keys.add(`${ref.environment}/${ref.name}`);
  }
  for (const [env, rows] of Object.entries(values.floors[floorId] || {})) {
    for (const name of Object.keys(rows || {})) keys.add(`${env}/${name}`);
  }
  return keys.size;
}

function putValue(
  store: ValueStore,
  floorId: string,
  env: string,
  name: string,
  row: ValueRow,
): void {
  const floors = (store.floors[floorId] ||= {});
  const rows = (floors[env] ||= {});
  rows[name] = { blob: row.blob, kind: row.kind, updatedAt: row.updatedAt };
}

function refsFor(floorId: string, env?: FactorySecretEnvironment): SecretRef[] {
  return readMetaStore()
    .refs.filter((ref) => ref.floorId === floorId && (!env || ref.environment === env))
    .map((ref) => publicRef(ref))
    .sort((a, b) => a.environment.localeCompare(b.environment) || a.name.localeCompare(b.name));
}

function ledgerData(ref: SecretRef): Record<string, unknown> {
  return {
    name: ref.name,
    environment: ref.environment,
    location: {
      store: ref.location.store,
      ...(ref.location.path ? { path: ref.location.path } : {}),
    },
    createdAt: ref.createdAt,
    createdBy: { type: ref.createdBy.type, id: ref.createdBy.id },
    ...(ref.rotatedAt != null ? { rotatedAt: ref.rotatedAt } : {}),
  };
}

function recordSecretRef(floor: Floor, actor: Actor, ref: SecretRef, plain: string): void {
  const data = ledgerData(ref);
  const evidenceNote = "secret reference recorded";
  refuseIfContains(JSON.stringify(data), [plain]);
  refuseIfContains(evidenceNote, [plain]);
  const entry = appendEntry({
    floorId: floor.id,
    kind: "secret_ref",
    actor,
    step: "secret_ref",
    evidence: [],
    evidenceNote,
    data,
    source: "human",
  });
  const current = getFloor(floor.id);
  if (current) {
    _replaceFloorRecord({
      ...current,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    });
  }
}

function appendUsage(event: FactorySecretUsage, plains: string[]): void {
  const payload: FactorySecretUsage = {
    floorId: event.floorId,
    name: event.name,
    environment: event.environment,
    actor: { type: event.actor.type, id: event.actor.id },
    action: event.action,
    time: event.time,
  };
  assertPublic(payload);
  const line = `${JSON.stringify(payload)}\n`;
  refuseIfContains(line, plains);
  ensureRuntimeDirs();
  const path = usagePath();
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function finishRef(ref: SecretRef, plain: string): SecretRef {
  const pub = publicRef(ref);
  refuseIfContains(JSON.stringify(pub), [plain]);
  return pub;
}

export function listFactorySecrets(input: {
  floorId: string;
  actor: Actor;
  environment?: unknown;
}): { secrets: SecretRef[] } {
  const floor = loadFloor(String(input.floorId || ""));
  assertHuman(input.actor);
  const env =
    input.environment == null || String(input.environment).trim() === ""
      ? null
      : cleanEnv(input.environment);
  assertFactorySecretAllowed(floor, env);
  const secrets = refsFor(floor.id, env ?? undefined);
  // No environment was named, so the DevCon1 production refusal did not run.
  // Apply it to each row the list would return and refuse the list if any
  // production secret would be included.
  if (env == null) {
    for (const ref of secrets) {
      assertFactorySecretAllowed(floor, ref.environment);
    }
  }
  assertPublic({ secrets });
  return { secrets };
}

export function generateFactorySecret(input: {
  floorId: string;
  actor: Actor;
  name: unknown;
  environment: unknown;
  kind: unknown;
}): { ref: SecretRef } {
  const floor = loadFloor(String(input.floorId || ""));
  const actor = assertHuman(input.actor);
  const name = cleanName(input.name);
  const environment = cleanEnv(input.environment);
  assertFactorySecretAllowed(floor, environment);
  const kind = cleanKind(input.kind);
  const values = readValueStore();
  const meta = readMetaStore();
  if (valueRow(values, floor.id, environment, name) || metaIndex(meta, floor.id, environment, name) >= 0) {
    throw new HttpError(409, "secret already exists");
  }
  if (countForFloor(floor.id, values, meta) >= MAX_SECRETS_PER_FLOOR) {
    throw new HttpError(400, "too many secrets for this floor");
  }
  const plain = generatedValue();
  const now = Date.now();
  const ref = publicRef({
    id: `sr_${now.toString(36)}_${randomBytes(4).toString("hex")}`,
    floorId: floor.id,
    name,
    environment,
    location: locationFor(environment, name),
    createdBy: actor,
    createdAt: now,
  });
  putValue(values, floor.id, environment, name, {
    blob: encryptSecret(plain),
    kind,
    updatedAt: now,
  });
  meta.refs.push(ref);
  refuseIfContains(JSON.stringify(ref), [plain]);
  writeValueStore(values);
  writeMetaStore(meta);
  appendUsage(
    { floorId: floor.id, name, environment, actor, action: "generate", time: now },
    [plain],
  );
  recordSecretRef(floor, actor, ref, plain);
  return { ref: finishRef(ref, plain) };
}

export function setFactorySecret(input: {
  floorId: string;
  actor: Actor;
  name: unknown;
  environment: unknown;
  value: unknown;
}): { ref: SecretRef } {
  const floor = loadFloor(String(input.floorId || ""));
  const actor = assertHuman(input.actor);
  const name = cleanName(input.name);
  const environment = cleanEnv(input.environment);
  assertFactorySecretAllowed(floor, environment);
  const plain = cleanValue(input.value);
  const values = readValueStore();
  const meta = readMetaStore();
  if (valueRow(values, floor.id, environment, name) || metaIndex(meta, floor.id, environment, name) >= 0) {
    throw new HttpError(409, "secret already exists");
  }
  if (countForFloor(floor.id, values, meta) >= MAX_SECRETS_PER_FLOOR) {
    throw new HttpError(400, "too many secrets for this floor");
  }
  const now = Date.now();
  const ref = publicRef({
    id: `sr_${now.toString(36)}_${randomBytes(4).toString("hex")}`,
    floorId: floor.id,
    name,
    environment,
    location: locationFor(environment, name),
    createdBy: actor,
    createdAt: now,
  });
  putValue(values, floor.id, environment, name, {
    blob: encryptSecret(plain),
    kind: PROVIDER_KIND,
    updatedAt: now,
  });
  meta.refs.push(ref);
  refuseIfContains(JSON.stringify(ref), [plain]);
  writeValueStore(values);
  writeMetaStore(meta);
  appendUsage({ floorId: floor.id, name, environment, actor, action: "set", time: now }, [plain]);
  recordSecretRef(floor, actor, ref, plain);
  return { ref: finishRef(ref, plain) };
}

export function rotateFactorySecret(input: {
  floorId: string;
  actor: Actor;
  name: unknown;
  environment: unknown;
}): { ref: SecretRef } {
  const floor = loadFloor(String(input.floorId || ""));
  const actor = assertHuman(input.actor);
  const name = cleanName(input.name);
  const environment = cleanEnv(input.environment);
  assertFactorySecretAllowed(floor, environment);
  const values = readValueStore();
  const meta = readMetaStore();
  const row = valueRow(values, floor.id, environment, name);
  const idx = metaIndex(meta, floor.id, environment, name);
  if (!row || idx < 0) throw new HttpError(404, "secret not found");
  if (!(FACTORY_SECRET_KINDS as readonly string[]).includes(row.kind)) {
    throw new HttpError(400, "provider keys are entered by a human and are not rotated here");
  }
  const plain = generatedValue();
  const now = Date.now();
  const prev = meta.refs[idx]!;
  const ref = publicRef({
    ...publicRef(prev),
    rotatedAt: now,
  });
  putValue(values, floor.id, environment, name, {
    blob: encryptSecret(plain),
    kind: row.kind,
    updatedAt: now,
  });
  meta.refs[idx] = ref;
  refuseIfContains(JSON.stringify(ref), [plain]);
  writeValueStore(values);
  writeMetaStore(meta);
  appendUsage(
    { floorId: floor.id, name, environment, actor, action: "rotate", time: now },
    [plain],
  );
  recordSecretRef(floor, actor, ref, plain);
  return { ref: finishRef(ref, plain) };
}

/**
 * Env vars for a later deploy step. Not an HTTP handler and not a bot tool.
 * Records one usage row per secret and does not write the values anywhere else.
 */
export function injectFactorySecrets(input: {
  floorId: string;
  actor: Actor;
  environment: unknown;
}): Record<string, string> {
  const floor = loadFloor(String(input.floorId || ""));
  const actor = assertInjectActor(input.actor);
  const environment = cleanEnv(input.environment);
  assertFactorySecretAllowed(floor, environment);
  const values = readValueStore();
  const meta = readMetaStore();
  const rows = values.floors[floor.id]?.[environment] || {};
  const names = Object.keys(rows).sort();
  const env: Record<string, string> = {};
  const plains: string[] = [];
  const now = Date.now();
  for (const name of names) {
    const row = rows[name];
    if (!row) continue;
    const plain = decryptSecret(row.blob);
    if (!plain) throw new HttpError(500, "factory secret could not be read");
    env[name] = plain;
    plains.push(plain);
    const idx = metaIndex(meta, floor.id, environment, name);
    if (idx >= 0) {
      meta.refs[idx] = publicRef({ ...publicRef(meta.refs[idx]!), lastUsedAt: now });
    }
  }
  if (names.length) writeMetaStore(meta);
  for (const name of names) {
    appendUsage(
      { floorId: floor.id, name, environment, actor, action: "inject", time: now },
      plains,
    );
  }
  return env;
}

/**
 * Seam for a later phase that would copy a vault secret to EAS or GitHub
 * Actions. It does not read the vault, does not return a value, and does
 * not call either provider.
 */
export function copyFactorySecretExternal(input: { target?: unknown } = {}): {
  implemented: false;
  copied: false;
  target: FactorySecretCopyTarget | null;
  note: string;
} {
  const raw = String(input.target ?? "").trim();
  const target = (FACTORY_SECRET_COPY_TARGETS as readonly string[]).includes(raw)
    ? (raw as FactorySecretCopyTarget)
    : null;
  return {
    implemented: false,
    copied: false,
    target,
    note: "Copying secrets to EAS or GitHub Actions is not part of this phase. Values stay in the Home Base vault.",
  };
}

type CachedSecret = { name: string; value: string };
let valueCache: CachedSecret[] | null = null;
let scrubbing = false;

function cachedSecrets(): CachedSecret[] {
  if (valueCache) return valueCache;
  const out: CachedSecret[] = [];
  let store: ValueStore;
  try {
    store = readValueStore();
  } catch {
    return [];
  }
  for (const floors of Object.values(store.floors)) {
    for (const rows of Object.values(floors || {})) {
      for (const [name, row] of Object.entries(rows || {})) {
        if (!row || typeof row.blob !== "string") continue;
        const value = decryptSecret(row.blob);
        if (value && value.length >= MIN_SECRET_LEN) out.push({ name, value });
      }
    }
  }
  out.sort((a, b) => b.value.length - a.value.length);
  valueCache = out;
  return out;
}

function scrubFactorySecretValues(text: string): string {
  if (!text || scrubbing) return text;
  scrubbing = true;
  try {
    const entries = cachedSecrets();
    if (!entries.length) return text;
    let s = text;
    for (const entry of entries) {
      if (!s.includes(entry.value)) continue;
      s = s.split(entry.value).join(`[factory secret ${entry.name}]`);
    }
    return s;
  } finally {
    scrubbing = false;
  }
}

registerExtraValueRedactor(scrubFactorySecretValues);

export function _factorySecretPathsForTests(): {
  values: string;
  metadata: string;
  usage: string;
} {
  return { values: valuesPath(), metadata: metaPath(), usage: usagePath() };
}

export function _resetFactorySecretsForTests(): void {
  valueCache = null;
  for (const path of [valuesPath(), metaPath(), usagePath()]) {
    if (existsSync(path)) rmSync(path, { force: true });
  }
}
