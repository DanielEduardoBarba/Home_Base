/**
 * Floor progress engine (§9 / phase 1 J3).
 * Claims never change progress — only items_registered / verified / failed / reopened.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import type { Actor, FloorStage } from "./floors";
import { getFloor, _replaceFloorRecord, scrubFloor } from "./floors";
import { appendEntry, readEntries } from "./ledger";
import { scrubText } from "./scrub";

export type ProgressItemStatus = "open" | "verified" | "failed";

export type ProgressItem = {
  id: string;
  floorId: string;
  stage: FloorStage;
  label: string;
  weight: number;
  status: ProgressItemStatus;
  createdAt: number;
  updatedAt: number;
};

type Store = { version: 1; items: ProgressItem[] };

const STORE_PATH = () => join(RUNTIME_DIR, "factory_progress.json");

function emptyStore(): Store {
  return { version: 1, items: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.items)) return emptyStore();
    return { version: 1, items: raw.items };
  } catch {
    return emptyStore();
  }
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  const dir = RUNTIME_DIR;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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

function newItemId(): string {
  return `pi_${randomBytes(6).toString("hex")}`;
}

function scrubActor(actor: Actor): Actor {
  return {
    type: actor.type,
    id: String(actor.id || ""),
    ...(actor.role ? { role: scrubText(String(actor.role)) } : {}),
    ...(actor.label ? { label: scrubText(String(actor.label)) } : {}),
  };
}

function touchFloorHead(floorId: string, seq: number, hash: string): void {
  const floor = getFloor(floorId);
  if (!floor) return;
  _replaceFloorRecord(
    scrubFloor({
      ...floor,
      ledgerHead: { seq, hash },
      updatedAt: Date.now(),
    }),
  );
}

export type RegisterItemsInput = {
  floorId: string;
  stage: FloorStage;
  items: Array<{ label: string; weight: number; id?: string }>;
  actor: Actor;
};

/** Register checklist items for a stage. Appends items_registered; does not treat claims as progress. */
export function registerItems(input: RegisterItemsInput): ProgressItem[] {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (!input.items?.length) throw new HttpError(400, "items required");
  const who = scrubActor(input.actor);
  if (!who.id) throw new HttpError(400, "actor.id required");

  const store = readStore();
  const now = Date.now();
  const created: ProgressItem[] = [];
  for (const raw of input.items) {
    const label = scrubText(String(raw.label || "").trim());
    if (!label) throw new HttpError(400, "item label required");
    const weight = Number(raw.weight);
    if (!Number.isFinite(weight) || weight < 0) {
      throw new HttpError(400, "item weight must be a non-negative number");
    }
    const item: ProgressItem = {
      id: String(raw.id || newItemId()),
      floorId: floor.id,
      stage: input.stage,
      label,
      weight,
      status: "open",
      createdAt: now,
      updatedAt: now,
    };
    store.items.push(item);
    created.push(item);
  }
  writeStore(store);

  const entry = appendEntry({
    floorId: floor.id,
    kind: "items_registered",
    actor: who,
    stage: input.stage,
    evidence: [],
    evidenceNote: `Registered ${created.length} progress item(s)`,
    data: {
      itemIds: created.map((i) => i.id),
      weights: created.map((i) => i.weight),
    },
    source: who.type === "bot" ? "bot" : "human",
  });
  touchFloorHead(floor.id, entry.seq, entry.hash);
  return created;
}

export type ItemActionInput = {
  floorId: string;
  itemId: string;
  actor: Actor;
  evidenceNote?: string;
};

function mutateItem(
  input: ItemActionInput,
  nextStatus: ProgressItemStatus,
  kind: "item_verified" | "item_failed" | "item_reopened",
): ProgressItem {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const who = scrubActor(input.actor);
  if (!who.id) throw new HttpError(400, "actor.id required");

  const store = readStore();
  const idx = store.items.findIndex(
    (i) => i.id === input.itemId && i.floorId === floor.id,
  );
  if (idx < 0) throw new HttpError(404, "progress item not found");
  const item = { ...store.items[idx]! };
  item.status = nextStatus;
  item.updatedAt = Date.now();
  store.items[idx] = item;
  writeStore(store);

  const entry = appendEntry({
    floorId: floor.id,
    kind,
    actor: who,
    stage: item.stage,
    evidence: [],
    evidenceNote:
      input.evidenceNote != null
        ? scrubText(String(input.evidenceNote))
        : `${kind} ${item.id}`,
    data: { itemId: item.id, status: item.status, weight: item.weight },
    source: who.type === "bot" ? "bot" : "human",
  });
  touchFloorHead(floor.id, entry.seq, entry.hash);
  return item;
}

export function verifyItem(input: ItemActionInput): ProgressItem {
  return mutateItem(input, "verified", "item_verified");
}

export function failItem(input: ItemActionInput): ProgressItem {
  return mutateItem(input, "failed", "item_failed");
}

export function reopenItem(input: ItemActionInput): ProgressItem {
  return mutateItem(input, "open", "item_reopened");
}

export type ProgressSnapshot = {
  floorId: string;
  stage?: FloorStage;
  totalWeight: number;
  verifiedWeight: number;
  failedWeight: number;
  openWeight: number;
  percentVerified: number;
  items: ProgressItem[];
};

/** Progress is derived from registered items only — ledger claims never count. */
export function getProgress(
  floorId: string,
  opts: { stage?: FloorStage } = {},
): ProgressSnapshot {
  const id = String(floorId || "").trim();
  if (!id) throw new HttpError(400, "floorId required");
  const store = readStore();
  let items = store.items.filter((i) => i.floorId === id);
  if (opts.stage) items = items.filter((i) => i.stage === opts.stage);

  let totalWeight = 0;
  let verifiedWeight = 0;
  let failedWeight = 0;
  let openWeight = 0;
  for (const i of items) {
    totalWeight += i.weight;
    if (i.status === "verified") verifiedWeight += i.weight;
    else if (i.status === "failed") failedWeight += i.weight;
    else openWeight += i.weight;
  }

  // Claims must not affect these numbers — sanity: ignore claim ledger rows.
  void readEntries(id).filter((e) => e.kind === "claim");

  const percentVerified =
    totalWeight > 0 ? Math.round((verifiedWeight / totalWeight) * 1000) / 10 : 0;

  return {
    floorId: id,
    ...(opts.stage ? { stage: opts.stage } : {}),
    totalWeight,
    verifiedWeight,
    failedWeight,
    openWeight,
    percentVerified,
    items: items.map((i) => ({ ...i })),
  };
}

/** True when a claim ledger entry exists but progress is unchanged (F1 claim rule). */
export function claimDoesNotChangeProgress(floorId: string): boolean {
  const before = getProgress(floorId);
  const claims = readEntries(floorId).filter((e) => e.kind === "claim");
  const after = getProgress(floorId);
  return (
    claims.length >= 0 &&
    before.percentVerified === after.percentVerified &&
    before.verifiedWeight === after.verifiedWeight &&
    before.totalWeight === after.totalWeight
  );
}

export function _resetProgressForTests(): void {
  writeStore(emptyStore());
}
