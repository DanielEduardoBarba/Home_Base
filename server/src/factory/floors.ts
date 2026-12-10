/**
 * Factory Floor store (§4.2 / §5).
 * create / get / list / archive / restore / rename — no delete export (structural).
 * Settings defaults + instance-lock via factory/settings + factory/instance (J2).
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { HttpError } from "../auth";
import {
  BUNDLE_ROOT,
  ROOT,
  RUNTIME_DIR,
  ensureRuntimeDirs,
  loadProjects,
  slugId,
} from "../config";
import { validateWorkspaceName } from "../workspace";
import { dropFloorClaimsFile } from "./claims";
import { appendEntry, dropFloorLedgerFile, GENESIS_PREV_HASH } from "./ledger";
import { REDACTED, isSecretShaped, scrubData, scrubText } from "./scrub";
import {
  PHASE1_LOCKED_OFF,
  resolveCreateIsDevcon1,
  settingsForCreate,
  type FloorSettings,
} from "./settings";

export type FloorStage =
  | "feasibility"
  | "spec1"
  | "spec2"
  | "diamond1"
  | "plan"
  | "build"
  | "qa"
  | "ui_judge"
  | "release"
  | "final_proving"
  | "diamond2";

export type Actor = {
  type: "human" | "bot" | "system";
  id: string;
  role?: string;
  label?: string;
};

export type { FloorSettings };

/**
 * Secret reference only (§4.5) — no value / hint / length / hash.
 * Store itself is phase 4; type ships in phase 1 for scrub/shape tests.
 */
export type SecretRef = {
  id: string;
  floorId: string;
  name: string;
  environment: "test" | "staging" | "production";
  location: {
    store: "homebase_vault" | "eas" | "github_actions" | "other";
    path?: string;
  };
  createdBy: Actor;
  createdAt: number;
  rotatedAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
};

export type Floor = {
  id: string;
  slug: string;
  name: string;
  idea: string;
  isDevcon1: boolean;
  status: "active" | "archived";
  stage: FloorStage;
  settings: FloorSettings;
  spendCap?: { period?: string; value?: number; unit?: string };
  workspaceProjectId?: string;
  /**
   * Declared promote branch. Records written from 1.29.15 always store a
   * string (empty when the floor declares no extra branch). A record that
   * lacks the field was written before that and cannot classify branches.
   */
  promoteBranch?: string;
  createdBy: Actor;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  archivedBy?: Actor;
  restoredAt?: number;
  restoredBy?: Actor;
  ledgerHead: { seq: number; hash: string };
};

type Store = { version: 1; floors: Floor[] };

const STORE_PATH = () => join(RUNTIME_DIR, "factory_floors.json");
const START_STAGE: FloorStage = "feasibility";

function emptyStore(): Store {
  return { version: 1, floors: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.floors)) return emptyStore();
    let changed = false;
    for (const floor of raw.floors) {
      const settings = floor?.settings as Record<string, unknown> | undefined;
      if (!settings) continue;
      for (const key of PHASE1_LOCKED_OFF) {
        if (settings[key] === true) {
          settings[key] = false;
          changed = true;
        }
      }
    }
    const store = { version: 1 as const, floors: raw.floors };
    if (changed) writeStore(store);
    return store;
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const path = STORE_PATH();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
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

function newFloorId(): string {
  return `fl_${randomBytes(8).toString("hex")}`;
}

function uniqueSlug(base: string, taken: Set<string>): string {
  let slug = base;
  let n = 2;
  while (taken.has(slug)) {
    const suffix = `-${n}`;
    slug = (base.slice(0, Math.max(1, 64 - suffix.length)) + suffix).toLowerCase();
    n += 1;
  }
  return slug;
}

function normalizeName(name: unknown): string {
  return String(name || "").trim();
}

function normalizeIdea(idea: unknown): string {
  return String(idea || "").trim();
}

/** Reject CR/LF and other controls so a name cannot break a log line or a path. */
function assertPlainText(value: string, label: string): void {
  if (/[\u0000-\u001F\u007F]/.test(value)) {
    throw new HttpError(400, `${label} has invalid characters`);
  }
}

function scrubActor(actor: Actor): Actor {
  return {
    type: actor.type,
    id: String(actor.id || "").trim(),
    ...(actor.role ? { role: scrubText(String(actor.role)) } : {}),
    ...(actor.label ? { label: scrubText(String(actor.label)) } : {}),
  };
}

export function scrubSettings(settings: unknown): FloorSettings {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return {} as FloorSettings;
  }
  return scrubData({ ...(settings as Record<string, unknown>) }) as FloorSettings;
}

/** Scrub user-supplied Floor strings on store and on return (F1-AC16). */
export function scrubFloor(floor: Floor): Floor {
  const { promoteBranch: rawPromote, ...rest } = floor;
  const promoteBranch = typeof rawPromote === "string" ? scrubText(rawPromote).trim() : undefined;
  return {
    ...rest,
    ...(promoteBranch !== undefined ? { promoteBranch } : {}),
    name: scrubText(String(floor.name || "")),
    idea: scrubText(String(floor.idea || "")),
    settings: scrubSettings(floor.settings),
    createdBy: scrubActor(floor.createdBy),
    ...(floor.archivedBy ? { archivedBy: scrubActor(floor.archivedBy) } : {}),
    ...(floor.restoredBy ? { restoredBy: scrubActor(floor.restoredBy) } : {}),
    ...(floor.spendCap ? { spendCap: scrubSpendCap(floor.spendCap) } : {}),
  };
}

function scrubSpendCap(cap: NonNullable<Floor["spendCap"]>): NonNullable<Floor["spendCap"]> {
  const out: NonNullable<Floor["spendCap"]> = {};
  if (cap.unit != null) out.unit = cleanSpendText(String(cap.unit), "spend cap unit");
  if (cap.period != null) out.period = cleanSpendText(String(cap.period), "spend cap period");
  if (cap.value != null) {
    const raw = cap.value as unknown;
    if (typeof raw === "string" && (isSecretShaped(raw) || scrubText(raw) !== raw.trim())) {
      throw new HttpError(400, "spend cap value looks like a secret");
    }
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) throw new HttpError(400, "spend cap value must be a number");
    out.value = n;
  }
  return out;
}

function cleanPromoteBranch(raw: unknown): string {
  const name = scrubText(String(raw ?? "").trim());
  if (!name) return "";
  if (name.length > 250) throw new HttpError(400, "promote branch name is too long");
  if (
    /^(?:head|@)$/i.test(name) ||
    name.includes("..") ||
    name.startsWith("-") ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.includes("//")
  ) {
    throw new HttpError(400, "promote branch name is invalid");
  }
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) throw new HttpError(400, "promote branch name is invalid");
  return name;
}

function cleanWorkspaceProjectId(raw: string): string {
  const cleaned = scrubText(String(raw || "").trim()).slice(0, 200);
  if (!cleaned || cleaned === REDACTED) {
    throw new HttpError(400, "workspaceProjectId looks like a secret");
  }
  if (/[\/\\\u0000]|\.\./.test(cleaned)) {
    throw new HttpError(400, "workspaceProjectId looks unsafe");
  }
  return cleaned;
}

/** Scrub a free-text spend field. A value that is only a secret is refused. */
function cleanSpendText(raw: string, label: string): string {
  const cleaned = scrubText(raw.trim());
  if (!cleaned || cleaned === REDACTED) {
    throw new HttpError(400, `${label} looks like a secret`);
  }
  return cleaned;
}

/** Replace a Floor record in the store (settings / rename paths). */
export function _replaceFloorRecord(floor: Floor): Floor {
  const store = readStore();
  const idx = store.floors.findIndex((f) => f.id === floor.id);
  if (idx < 0) throw new HttpError(404, "floor not found");
  const cleaned = scrubFloor(floor);
  store.floors[idx] = cleaned;
  writeStore(store);
  return scrubFloor(cleaned);
}

/**
 * True when the target is the running Home Base project, or a checkout
 * named / remoted as Home_Base — create/retarget must refuse it (F1-AC30).
 */
export function isHomeBaseTarget(input: {
  projectId?: string | null;
  path?: string | null;
  name?: string | null;
  remoteUrl?: string | null;
}): boolean {
  const projectId = String(input.projectId || "").trim().toLowerCase();
  if (projectId === "homebase" || projectId === "home_base") return true;

  const name = String(input.name || "").trim().toLowerCase();
  if (name === "home base" || name === "home_base" || name === "homebase") return true;

  const remote = String(input.remoteUrl || "").trim().toLowerCase();
  if (remote) {
    // github.com/…/Home_Base(.git) or ssh …:…/Home_Base.git
    if (/(^|\/)home_base(\.git)?$/.test(remote.replace(/\/+$/, ""))) return true;
    if (remote.includes("/home_base.git") || remote.includes("/home_base/")) return true;
  }

  const pathRaw = String(input.path || "").trim();
  if (pathRaw) {
    const abs = canonicalTargetPath(pathRaw);
    const roots = [ROOT, BUNDLE_ROOT].filter(Boolean);
    for (const r of roots) {
      if (pathInside(r, abs)) return true;
    }
    const base = basename(abs).toLowerCase();
    if (base === "home_base" || base === "homebase") return true;

    // Registered Home Base project path / id
    try {
      for (const p of loadProjects().values()) {
        if (canonicalTargetPath(p.path) === abs || pathInside(p.path, abs)) {
          const id = String(p.id || "").toLowerCase();
          const pname = String(p.name || "").toLowerCase();
          if (
            id === "homebase" ||
            id === "home_base" ||
            pname === "home base" ||
            pname === "home_base"
          ) {
            return true;
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (projectId) {
    try {
      const p = loadProjects().get(projectId) || loadProjects().get(String(input.projectId));
      if (p) {
        return isHomeBaseTarget({
          path: p.path,
          name: p.name,
          projectId: "", // already matched id above; avoid recurse on id
        });
      }
      // Also try common aliases
      const byAlias = loadProjects().get("homebase");
      if (byAlias && projectId === String(byAlias.id).toLowerCase()) return true;
    } catch {
      /* ignore */
    }
  }

  return false;
}

function canonicalTargetPath(pathRaw: string): string {
  const abs = resolve(pathRaw);
  try {
    if (existsSync(abs)) return realpathSync(abs);
  } catch {
    /* keep the normalized path */
  }
  return abs;
}

function pathInside(root: string, abs: string): boolean {
  const r = canonicalTargetPath(root);
  return abs === r || abs.startsWith(r + "/");
}

export type CreateFloorInput = {
  name: string;
  idea: string;
  createdBy: Actor;
  isDevcon1?: boolean;
  /**
   * Optional create-time extras. Known FloorSettings keys are overwritten by
   * server defaults; opaque keys are scrubbed and kept (F1-AC16). Typed as a
   * record so tests can plant nested scrub fixtures without loosening
   * FloorSettings itself.
   */
  settings?: Record<string, unknown>;
  spendCap?: Floor["spendCap"];
  workspaceProjectId?: string;
  /** Optional path/remote checked with workspaceProjectId for AC30. */
  workspacePath?: string;
  workspaceRemoteUrl?: string;
  workspaceName?: string;
  slug?: string;
  /** Declared promote branch. Empty means no extra branch. Omitted on legacy records. */
  promoteBranch?: string;
};

export function createFloor(input: CreateFloorInput): Floor {
  const nameRaw = normalizeName(input.name);
  const ideaRaw = normalizeIdea(input.idea);
  if (!nameRaw || !ideaRaw) {
    throw new HttpError(400, "name and idea are required");
  }
  if (nameRaw.length > 64) throw new HttpError(400, "name too long (max 64)");
  if (ideaRaw.length > 4000) throw new HttpError(400, "idea too long (max 4000)");

  const name = scrubText(nameRaw);
  const idea = scrubText(ideaRaw);
  assertPlainText(name, "name");
  assertPlainText(idea, "idea");

  if (
    isHomeBaseTarget({
      projectId: input.workspaceProjectId,
      path: input.workspacePath,
      remoteUrl: input.workspaceRemoteUrl,
      name: input.workspaceName,
    })
  ) {
    throw new HttpError(400, "a Floor may not target Home Base itself");
  }

  const store = readStore();
  const taken = new Set(store.floors.map((f) => f.slug));
  // Prefer caller slug; else derive from scrubbed name so secret shapes never seed slugs.
  const slugBase = String(input.slug || slugId(name) || "floor")
    .trim()
    .toLowerCase();
  const nameErr = validateWorkspaceName(slugBase);
  if (nameErr) throw new HttpError(400, nameErr);
  const slug = uniqueSlug(slugBase, taken);

  const now = Date.now();
  const createdBy = scrubActor({
    type: input.createdBy?.type || "human",
    id: String(input.createdBy?.id || "").trim(),
    ...(input.createdBy?.role ? { role: String(input.createdBy.role) } : {}),
    ...(input.createdBy?.label ? { label: String(input.createdBy.label) } : {}),
  });
  if (!createdBy.id) throw new HttpError(400, "createdBy.id required");

  // omit → on; DevCon1 instance locks on (explicit off → 403).
  const isDevcon1 = resolveCreateIsDevcon1(input.isDevcon1);
  const settings = settingsForCreate(
    isDevcon1,
    input.settings as Record<string, unknown> | undefined,
  );

  const floor: Floor = {
    id: newFloorId(),
    slug,
    name,
    idea,
    isDevcon1,
    status: "active",
    stage: START_STAGE,
    settings,
    ...(input.spendCap ? { spendCap: scrubSpendCap(input.spendCap) } : {}),
    ...(input.workspaceProjectId
      ? { workspaceProjectId: cleanWorkspaceProjectId(String(input.workspaceProjectId)) }
      : {}),
    promoteBranch: cleanPromoteBranch(input.promoteBranch),
    createdBy,
    createdAt: now,
    updatedAt: now,
    ledgerHead: { seq: 0, hash: GENESIS_PREV_HASH },
  };

  store.floors.push(floor);
  writeStore(store);

  const entry = appendEntry({
    floorId: floor.id,
    kind: "floor_created",
    actor: createdBy,
    evidence: [],
    evidenceNote: "Floor created",
    stage: floor.stage,
    data: { name: floor.name, slug: floor.slug, isDevcon1: floor.isDevcon1 },
    source: "human",
  });

  floor.ledgerHead = { seq: entry.seq, hash: entry.hash };
  floor.updatedAt = Date.now();
  const again = readStore();
  const idx = again.floors.findIndex((f) => f.id === floor.id);
  if (idx >= 0) {
    again.floors[idx] = floor;
    writeStore(again);
  }

  // F1-AC28: Floor Manager is present on the new Floor immediately (hidden).
  // If that create fails, the Floor is not left saved.
  const { ensureFloorManager, ensureFloorAuditor } = require("./bots") as typeof import("./bots");
  const { discardFloorBots } = require("../bots") as typeof import("../bots");
  try {
    const saved = scrubFloor(getFloor(floor.id) || floor);
    const createManager = floorManagerCreateForTests || ensureFloorManager;
    createManager(saved);
    if (!floorManagerCreateForTests) {
      ensureFloorAuditor(scrubFloor(getFloor(floor.id) || floor));
    }
  } catch (err) {
    try {
      discardFloorBots(floor.id);
    } catch {
      /* the floor record is still removed below */
    }
    const storeNow = readStore();
    storeNow.floors = storeNow.floors.filter((f) => f.id !== floor.id);
    writeStore(storeNow);
    dropFloorLedgerFile(floor.id);
    dropFloorClaimsFile(floor.id);
    if (err instanceof HttpError) throw err;
    throw new HttpError(500, "Floor was not saved because the Floor Manager could not be created");
  }

  return scrubFloor(getFloor(floor.id) || floor);
}

let floorManagerCreateForTests: ((floor: Floor) => void) | null = null;

/** Test hook: replace Floor Manager creation. Pass null to clear. */
export function _setFloorManagerCreateForTests(fn: ((floor: Floor) => void) | null): void {
  floorManagerCreateForTests = fn;
}

export function getFloor(idOrSlug: string): Floor | null {
  const key = String(idOrSlug || "").trim();
  if (!key) return null;
  const store = readStore();
  const found = store.floors.find((f) => f.id === key || f.slug === key);
  return found ? scrubFloor(found) : null;
}

export function listFloors(opts: { includeArchived?: boolean } = {}): Floor[] {
  const store = readStore();
  const floors = opts.includeArchived
    ? store.floors
    : store.floors.filter((f) => f.status !== "archived");
  return floors.map((f) => scrubFloor(f));
}

/**
 * Floor list for promotion binding. A corrupt or unreadable store is a failure,
 * not an empty list, so a broken record cannot look unbound.
 */
export function readFloorList(): { ok: true; floors: Floor[] } | { ok: false; reason: string } {
  const path = STORE_PATH();
  try {
    if (!existsSync(path)) return { ok: true, floors: [] };
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.floors)) return { ok: false, reason: "floor list is unreadable" };
    const floors = raw.floors
      .filter((floor) => floor && floor.status !== "archived")
      .map((floor) => scrubFloor(floor));
    return { ok: true, floors };
  } catch {
    return { ok: false, reason: "floor list is unreadable" };
  }
}

export function archiveFloor(idOrSlug: string, actor: Actor): Floor {
  const store = readStore();
  const idx = store.floors.findIndex(
    (f) => f.id === idOrSlug || f.slug === idOrSlug,
  );
  if (idx < 0) throw new HttpError(404, "floor not found");
  const floor = scrubFloor(store.floors[idx]!);
  const who = scrubActor({
    type: actor?.type || "human",
    id: String(actor?.id || "").trim(),
    ...(actor?.role ? { role: String(actor.role) } : {}),
    ...(actor?.label ? { label: String(actor.label) } : {}),
  });
  if (!who.id) throw new HttpError(400, "actor.id required");

  const now = Date.now();
  floor.status = "archived";
  floor.archivedAt = now;
  floor.archivedBy = who;
  floor.updatedAt = now;
  store.floors[idx] = floor;
  writeStore(store);

  const entry = appendEntry({
    floorId: floor.id,
    kind: "floor_archived",
    actor: who,
    evidence: [],
    evidenceNote: "Floor archived",
    stage: floor.stage,
    source: "human",
  });
  floor.ledgerHead = { seq: entry.seq, hash: entry.hash };
  floor.updatedAt = Date.now();
  store.floors[idx] = floor;
  writeStore(store);
  return scrubFloor(floor);
}

export function restoreFloor(idOrSlug: string, actor: Actor): Floor {
  const store = readStore();
  const idx = store.floors.findIndex(
    (f) => f.id === idOrSlug || f.slug === idOrSlug,
  );
  if (idx < 0) throw new HttpError(404, "floor not found");
  const floor = scrubFloor(store.floors[idx]!);
  const who = scrubActor({
    type: actor?.type || "human",
    id: String(actor?.id || "").trim(),
    ...(actor?.role ? { role: String(actor.role) } : {}),
    ...(actor?.label ? { label: String(actor.label) } : {}),
  });
  if (!who.id) throw new HttpError(400, "actor.id required");

  const now = Date.now();
  floor.status = "active";
  floor.restoredAt = now;
  floor.restoredBy = who;
  floor.updatedAt = now;
  store.floors[idx] = floor;
  writeStore(store);

  const entry = appendEntry({
    floorId: floor.id,
    kind: "floor_restored",
    actor: who,
    evidence: [],
    evidenceNote: "Floor restored",
    stage: floor.stage,
    source: "human",
  });
  floor.ledgerHead = { seq: entry.seq, hash: entry.hash };
  floor.updatedAt = Date.now();
  store.floors[idx] = floor;
  writeStore(store);
  return scrubFloor(floor);
}

/**
 * Rename a Floor (name only; slug stays stable). Scrubs on store + return (F1-AC16).
 * Human actor only (same standing rule as settings writes).
 */
export function renameFloor(
  idOrSlug: string,
  nameInput: string,
  actor: Actor,
): Floor {
  const who = scrubActor({
    type: actor?.type || "human",
    id: String(actor?.id || "").trim(),
    ...(actor?.role ? { role: String(actor.role) } : {}),
    ...(actor?.label ? { label: String(actor.label) } : {}),
  });
  if (!who.id) throw new HttpError(400, "actor.id required");
  if (who.type !== "human") {
    throw new HttpError(403, "only a human session can rename a Floor");
  }

  const nameRaw = normalizeName(nameInput);
  if (!nameRaw) throw new HttpError(400, "name is required");
  if (nameRaw.length > 64) throw new HttpError(400, "name too long (max 64)");
  const name = scrubText(nameRaw);

  const store = readStore();
  const idx = store.floors.findIndex(
    (f) => f.id === idOrSlug || f.slug === idOrSlug,
  );
  if (idx < 0) throw new HttpError(404, "floor not found");
  const floor = scrubFloor(store.floors[idx]!);
  floor.name = name;
  floor.updatedAt = Date.now();
  store.floors[idx] = scrubFloor(floor);
  writeStore(store);
  return scrubFloor(store.floors[idx]!);
}

/** Test helper — empty the Floor store (does not wipe ledgers). */
export function _resetFloorsForTests(): void {
  writeStore(emptyStore());
}

/** Persist a Floor's ledgerHead after an external append (later jobs). */
export function _setLedgerHeadForTests(
  floorId: string,
  head: { seq: number; hash: string },
): void {
  const store = readStore();
  const idx = store.floors.findIndex((f) => f.id === floorId);
  if (idx < 0) return;
  store.floors[idx]!.ledgerHead = head;
  store.floors[idx]!.updatedAt = Date.now();
  writeStore(store);
}
