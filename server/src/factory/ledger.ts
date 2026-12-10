/**
 * Factory append-only ledger (§4.4 / §5).
 * Exports: appendEntry, readEntries, verifyChain only — no update/delete.
 * One JSONL file per Floor under .runtime/factory/ledger/<floorId>.jsonl.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { HttpError } from "../auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import type { Actor, FloorStage } from "./floors";
import {
  capText,
  scrubData,
  scrubEvidenceRef,
  scrubText,
} from "./scrub";

export const GENESIS_PREV_HASH = "0".repeat(64);

export type EvidenceRef = {
  type:
    | "file"
    | "url"
    | "commit"
    | "job"
    | "run"
    | "log"
    | "ledger"
    | "screenshot"
    | "report";
  ref: string;
  sha256?: string;
  /** Present when type is "report": a QA or Ops report attached to a sign-off. */
  kind?: "qa_report" | "ops_report";
};

export type LedgerKind =
  | "floor_created"
  | "floor_archived"
  | "floor_restored"
  | "setting_changed"
  | "bot_added"
  | "claim"
  | "signoff"
  | "items_registered"
  | "item_verified"
  | "item_failed"
  | "item_reopened"
  | "note"
  | "spot_check"
  | "escalation"
  | "merge"
  | "deploy"
  | "secret_ref";

export type LedgerCrossCheck = {
  targetEntryId: string;
  checker: Actor;
  checkerModel?: string;
  producerModel?: string;
  sawProducerSummary: false;
  evidenceHashes: string[];
  verdict: "match" | "gap" | "unchecked";
  gapList?: string[];
  retryNo?: number;
  escalationId?: string;
};

export type LedgerEntry = {
  id: string;
  seq: number;
  floorId: string;
  ts: number;
  kind: LedgerKind;
  stage?: FloorStage;
  step?: string;
  actor: Actor;
  ask?: string;
  claim?: string;
  evidence: EvidenceRef[];
  evidenceNote?: string;
  data?: Record<string, unknown>;
  cost?: { tokens?: number; turns?: number; usd?: number };
  retries?: number;
  crossCheck?: LedgerCrossCheck;
  prevHash: string;
  hash: string;
  /** Set when a system actor wrote the row. Human and bot rows omit it. */
  source?: "system";
};

export type AppendEntryInput = {
  floorId: string;
  kind: LedgerKind;
  actor: Actor;
  evidence: EvidenceRef[];
  evidenceNote?: string;
  stage?: FloorStage;
  step?: string;
  ask?: string;
  claim?: string;
  data?: Record<string, unknown>;
  cost?: { tokens?: number; turns?: number; usd?: number };
  retries?: number;
  /** Phase 2 reserves; phase 1 never self-fills. Pass-through only. */
  crossCheck?: LedgerCrossCheck;
  /** Affects secret-shaped evidence refs: human → 400, bot → [redacted]. */
  source?: "human" | "bot" | "system";
  ts?: number;
};

const LEDGER_DIR = () => join(RUNTIME_DIR, "factory", "ledger");
const SAFE_FLOOR_ID = /^fl_[a-f0-9]+$/;

function ledgerPath(floorId: string): string {
  const id = String(floorId || "").trim();
  if (!SAFE_FLOOR_ID.test(id)) throw new HttpError(400, "invalid floor id");
  const dir = resolve(LEDGER_DIR());
  const path = resolve(dir, `${id}.jsonl`);
  if (path !== join(dir, `${id}.jsonl`)) throw new HttpError(400, "invalid floor id");
  return path;
}

/** Serialize appends in one Bun process (sync queue). */
let queueBusy = false;
const queueWaiters: Array<() => void> = [];

function acquireQueue(): void {
  if (!queueBusy) {
    queueBusy = true;
    return;
  }
  // Sync callers cannot truly wait; nested append during an append is a bug.
  throw new HttpError(500, "ledger append re-entered");
}

function releaseQueue(): void {
  queueBusy = false;
  const next = queueWaiters.shift();
  if (next) next();
}

function ensureLedgerDir(): void {
  ensureRuntimeDirs();
  const dir = LEDGER_DIR();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

function newLedgerId(ts: number): string {
  return `le_${ts.toString(36)}_${randomBytes(4).toString("hex")}`;
}

/** Deterministic JSON for the hash chain (sorted keys, no `hash` field). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(obj).sort()) {
    out[k] = sortKeys(obj[k]);
  }
  return out;
}

export function hashEntry(prevHash: string, entryWithoutHash: Omit<LedgerEntry, "hash">): string {
  return createHash("sha256")
    .update(prevHash + canonicalJson(entryWithoutHash), "utf8")
    .digest("hex");
}

function scrubEntryFields(
  input: AppendEntryInput,
): Pick<
  LedgerEntry,
  "ask" | "claim" | "evidence" | "evidenceNote" | "data" | "step"
> {
  const source = input.source === "bot" || input.source === "system" ? input.source : "human";
  const evidence: EvidenceRef[] = [];
  for (const ev of input.evidence || []) {
    let ref: string;
    try {
      ref = scrubEvidenceRef(String(ev.ref || ""), source);
    } catch {
      throw new HttpError(400, "evidence ref looks like a secret");
    }
    const reportKind =
      ev.kind === "qa_report" || ev.kind === "ops_report" ? ev.kind : undefined;
    evidence.push({
      type: ev.type,
      ref,
      ...(ev.sha256 ? { sha256: scrubText(String(ev.sha256)) } : {}),
      ...(reportKind ? { kind: reportKind } : {}),
    });
  }
  const evidenceNote =
    input.evidenceNote != null
      ? capText(scrubText(String(input.evidenceNote)))
      : undefined;
  if (evidence.length === 0 && !evidenceNote) {
    throw new HttpError(400, "evidenceNote required when evidence is empty");
  }
  return {
    evidence,
    ...(evidenceNote != null ? { evidenceNote } : {}),
    ...(input.ask != null ? { ask: capText(scrubText(String(input.ask))) } : {}),
    ...(input.claim != null ? { claim: capText(scrubText(String(input.claim))) } : {}),
    ...(input.step != null ? { step: capText(scrubText(String(input.step)), 512) } : {}),
    ...(input.data != null
      ? { data: scrubData(input.data) as Record<string, unknown> }
      : {}),
  };
}

function readRawLines(floorId: string): string[] {
  let path: string;
  try {
    path = ledgerPath(floorId);
  } catch {
    return [];
  }
  if (!existsSync(path)) return [];
  try {
    const text = readFileSync(path, "utf8");
    return text.split("\n").filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

function parseLine(line: string): LedgerEntry | null {
  try {
    const row = JSON.parse(line) as LedgerEntry;
    if (!row || typeof row.seq !== "number" || typeof row.hash !== "string") return null;
    return row;
  } catch {
    return null;
  }
}

function tailMeta(floorId: string): { seq: number; hash: string } {
  const lines = readRawLines(floorId);
  for (let i = lines.length - 1; i >= 0; i--) {
    const row = parseLine(lines[i]!);
    if (row) return { seq: row.seq, hash: row.hash };
  }
  return { seq: 0, hash: GENESIS_PREV_HASH };
}

function scrubActorFields(actor: Actor): Actor {
  return {
    type: actor.type,
    id: String(actor.id || ""),
    ...(actor.role ? { role: scrubText(String(actor.role)) } : {}),
    ...(actor.label ? { label: scrubText(String(actor.label)) } : {}),
  };
}

function scrubEntryOnRead(entry: LedgerEntry): LedgerEntry {
  return {
    ...entry,
    actor: scrubActorFields(entry.actor),
    ...(entry.ask != null ? { ask: scrubText(entry.ask) } : {}),
    ...(entry.claim != null ? { claim: scrubText(entry.claim) } : {}),
    ...(entry.evidenceNote != null ? { evidenceNote: scrubText(entry.evidenceNote) } : {}),
    ...(entry.step != null ? { step: scrubText(entry.step) } : {}),
    evidence: (entry.evidence || []).map((ev) => ({
      ...ev,
      ref: scrubText(String(ev.ref || "")),
    })),
    ...(entry.data != null
      ? { data: scrubData(entry.data) as Record<string, unknown> }
      : {}),
    ...(entry.crossCheck
      ? { crossCheck: scrubData(entry.crossCheck) as LedgerCrossCheck }
      : {}),
  };
}

export function appendEntry(input: AppendEntryInput): LedgerEntry {
  const floorId = String(input.floorId || "").trim();
  if (!floorId) throw new HttpError(400, "floorId required");
  if (!input.kind) throw new HttpError(400, "kind required");
  if (!input.actor || !input.actor.type || !input.actor.id) {
    throw new HttpError(400, "actor required");
  }

  acquireQueue();
  try {
    ensureLedgerDir();
    const scrubbed = scrubEntryFields(input);
    const ts = input.ts ?? Date.now();
    const { seq: lastSeq, hash: prevHash } = tailMeta(floorId);
    const seq = lastSeq + 1;
    const actor = scrubActorFields({
      type: input.actor.type,
      id: String(input.actor.id),
      ...(input.actor.role ? { role: String(input.actor.role) } : {}),
      ...(input.actor.label ? { label: String(input.actor.label) } : {}),
    });
    const withoutHash: Omit<LedgerEntry, "hash"> = {
      id: newLedgerId(ts),
      seq,
      floorId,
      ts,
      kind: input.kind,
      actor,
      prevHash,
      ...scrubbed,
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.source === "system" ? { source: "system" as const } : {}),
      ...(input.cost ? { cost: input.cost } : {}),
      ...(input.retries != null ? { retries: input.retries } : {}),
      // Phase 1 reserves crossCheck; never self-fill — only persist if caller passed it.
      ...(input.crossCheck
        ? { crossCheck: scrubData(input.crossCheck) as LedgerCrossCheck }
        : {}),
    };
    const hash = hashEntry(prevHash, withoutHash);
    const entry: LedgerEntry = { ...withoutHash, hash };

    const path = ledgerPath(floorId);
    const line = `${JSON.stringify(entry)}\n`;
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

    return scrubEntryOnRead(entry);
  } finally {
    releaseQueue();
  }
}

export function readEntries(
  floorId: string,
  opts: { limit?: number; offset?: number } = {},
): LedgerEntry[] {
  const id = String(floorId || "").trim();
  if (!id) return [];
  const lines = readRawLines(id);
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit != null ? Math.max(0, opts.limit) : lines.length;
  const out: LedgerEntry[] = [];
  for (let i = offset; i < lines.length && out.length < limit; i++) {
    const row = parseLine(lines[i]!);
    if (row) out.push(scrubEntryOnRead(row));
  }
  return out;
}

export type VerifyChainResult = {
  ok: boolean;
  checked: number;
  brokenAtSeq?: number;
  reason?: string;
};

export function verifyChain(floorId: string): VerifyChainResult {
  const id = String(floorId || "").trim();
  if (!id) return { ok: true, checked: 0 };
  const lines = readRawLines(id);
  let prevHash = GENESIS_PREV_HASH;
  let expectedSeq = 1;
  let checked = 0;
  for (const line of lines) {
    const row = parseLine(line);
    if (!row) {
      return { ok: false, checked, brokenAtSeq: expectedSeq, reason: "unparseable line" };
    }
    if (row.seq !== expectedSeq) {
      return {
        ok: false,
        checked,
        brokenAtSeq: row.seq,
        reason: `seq gap: expected ${expectedSeq}`,
      };
    }
    if (row.prevHash !== prevHash) {
      return {
        ok: false,
        checked,
        brokenAtSeq: row.seq,
        reason: "prevHash mismatch",
      };
    }
    const { hash: _h, ...withoutHash } = row;
    const expect = hashEntry(prevHash, withoutHash);
    if (row.hash !== expect) {
      return {
        ok: false,
        checked,
        brokenAtSeq: row.seq,
        reason: "hash mismatch",
      };
    }
    prevHash = row.hash;
    expectedSeq += 1;
    checked += 1;
  }
  return { ok: true, checked };
}

/** Drop a ledger file left behind when Floor create rolls back. */
export function dropFloorLedgerFile(floorId: string): void {
  let path: string;
  try {
    path = ledgerPath(String(floorId || "").trim());
  } catch {
    return;
  }
  if (path && existsSync(path)) rmSync(path, { force: true });
}

/** Test helper: wipe ledger files by truncating the ledger dir contents for a floor. */
export function _resetLedgerForTests(floorId?: string): void {
  ensureLedgerDir();
  if (floorId) {
    const path = ledgerPath(floorId);
    if (existsSync(path)) rmSync(path, { force: true });
    return;
  }
  const dir = LEDGER_DIR();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    rmSync(join(dir, name), { force: true });
  }
}

/** Absolute path of a Floor's ledger file (tests). */
export function _ledgerPathForTests(floorId: string): string {
  return ledgerPath(floorId);
}
