/**
 * Append-only phase 3 logs (spec, feasibility, design, locks, UI checks).
 * Rows are hashed. A later edit to an old line fails the chain check.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { getFloor, _replaceFloorRecord } from "./floors";
import {
  GENESIS_PREV_HASH,
  appendEntry,
  canonicalJson,
  type AppendEntryInput,
  type LedgerEntry,
} from "./ledger";

const SAFE_FLOOR = /^fl_[a-f0-9]+$/;
const SAFE_BUCKET = /^[a-z][a-z0-9_]{0,31}$/;

export type VersionRow<T> = {
  version: number;
  ts: number;
  prevHash: string;
  hash: string;
  record: T;
};

function rootDir(): string {
  return join(RUNTIME_DIR, "factory", "phase3");
}

function assertFloorId(floorId: string): string {
  const id = String(floorId || "").trim();
  if (!SAFE_FLOOR.test(id)) throw new HttpError(400, "invalid floor id");
  return id;
}

function assertBucket(bucket: string): string {
  const name = String(bucket || "").trim();
  if (!SAFE_BUCKET.test(name)) throw new HttpError(400, "invalid phase 3 log");
  return name;
}

export function phase3LogPath(bucket: string, floorId: string): string {
  const id = assertFloorId(floorId);
  const name = assertBucket(bucket);
  const dir = resolve(rootDir(), name);
  const path = resolve(dir, `${id}.jsonl`);
  if (path !== join(dir, `${id}.jsonl`)) throw new HttpError(400, "invalid floor id");
  return path;
}

function ensureBucket(bucket: string): void {
  ensureRuntimeDirs();
  const dir = resolve(rootDir(), assertBucket(bucket));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(rootDir(), 0o700);
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

function rowHash(prevHash: string, body: Omit<VersionRow<unknown>, "hash">): string {
  return createHash("sha256").update(prevHash + canonicalJson(body), "utf8").digest("hex");
}

function readLines(bucket: string, floorId: string): string[] {
  const path = phase3LogPath(bucket, floorId);
  if (!existsSync(path)) return [];
  try {
    return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

export function readVersions<T>(bucket: string, floorId: string): VersionRow<T>[] {
  const lines = readLines(bucket, floorId);
  const out: VersionRow<T>[] = [];
  let prevHash = GENESIS_PREV_HASH;
  for (let i = 0; i < lines.length; i++) {
    let row: VersionRow<T>;
    try {
      row = JSON.parse(lines[i]!) as VersionRow<T>;
    } catch {
      throw new HttpError(409, "phase 3 history failed integrity");
    }
    if (!row || row.version !== i + 1 || row.prevHash !== prevHash || typeof row.hash !== "string") {
      throw new HttpError(409, "phase 3 history failed integrity");
    }
    const { hash, ...without } = row;
    const expect = rowHash(prevHash, without as Omit<VersionRow<unknown>, "hash">);
    if (hash !== expect) throw new HttpError(409, "phase 3 history failed integrity");
    out.push(row);
    prevHash = hash;
  }
  return out;
}

export function appendVersion<T>(bucket: string, floorId: string, record: T): VersionRow<T> {
  ensureBucket(bucket);
  const existing = readVersions<T>(bucket, floorId);
  const prev = existing.length > 0 ? existing[existing.length - 1] : undefined;
  const prevHash = prev ? prev.hash : GENESIS_PREV_HASH;
  const version = existing.length + 1;
  const without: Omit<VersionRow<T>, "hash"> = {
    version,
    ts: Date.now(),
    prevHash,
    record,
  };
  const row: VersionRow<T> = {
    ...without,
    hash: rowHash(prevHash, without as Omit<VersionRow<unknown>, "hash">),
  };
  const path = phase3LogPath(bucket, floorId);
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(row)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
  return row;
}

export function latestVersion<T>(bucket: string, floorId: string): VersionRow<T> | null {
  const rows = readVersions<T>(bucket, floorId);
  return rows.length > 0 ? rows[rows.length - 1]! : null;
}

export function versionAt<T>(bucket: string, floorId: string, version: number): VersionRow<T> | null {
  const rows = readVersions<T>(bucket, floorId);
  return rows.find((row) => row.version === version) ?? null;
}

/** Append a Floor ledger row and move the Floor's ledger head. */
export function recordPhase3Ledger(input: AppendEntryInput): LedgerEntry {
  const entry = appendEntry(input);
  const floor = getFloor(input.floorId);
  if (floor) {
    _replaceFloorRecord({
      ...floor,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    });
  }
  return entry;
}

/** Test helper. Removes phase 3 logs and settings for the throwaway runtime. */
export function _resetPhase3ForTests(): void {
  const dir = rootDir();
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

export function _phase3LogPathForTests(bucket: string, floorId: string): string {
  return phase3LogPath(bucket, floorId);
}
