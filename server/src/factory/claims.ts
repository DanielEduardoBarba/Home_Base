/**
 * Append-only claims ledger, one JSONL file per Floor.
 * Stored beside the Floor ledger under .runtime/factory/claims/.
 * No update or delete. A claim with no raw evidence cannot be a match.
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
import { canonicalJson, GENESIS_PREV_HASH } from "./ledger";
import { capText, scrubText } from "./scrub";

export type ClaimVerdict = "match" | "gap" | "unverified";

export type ClaimRecord = {
  id: string;
  seq: number;
  floorId: string;
  ts: number;
  step: string;
  ask: string;
  claim: string;
  /** Raw evidence location. Empty when the producer supplied no evidence. */
  evidenceRef: string;
  /** What the raw evidence shows. Never the producer's own summary. */
  evidenceShows: string;
  verdict: ClaimVerdict;
  producerBotId?: string;
  /**
   * Bot id from the verified run credential that recorded the claim.
   * Never taken from the request body.
   */
  auditorBotId?: string;
  itemId?: string;
  retryNo?: number;
  escalated?: boolean;
  /**
   * Server-validated commit this claim is bound to. The phase 4 gate reads
   * this field. Tokens inside evidenceRef are not a binding.
   */
  commit?: string;
  prevHash: string;
  hash: string;
};

export type AppendClaimInput = {
  floorId: string;
  step: string;
  ask: string;
  claim: string;
  evidenceRef?: string;
  evidenceShows?: string;
  verdict: ClaimVerdict;
  producerBotId?: string;
  /** Verified Auditor id. The route sets this from the run credential. */
  auditorBotId?: string;
  itemId?: string;
  retryNo?: number;
  escalated?: boolean;
  ts?: number;
  /**
   * Server-supplied commit. Stored on `commit` and appended as the last word
   * of evidenceRef after bare shas in the Auditor's refs are neutralized.
   * Not a verdict and not taken from a request role.
   */
  commit?: string;
};

const CLAIMS_DIR = () => join(RUNTIME_DIR, "factory", "claims");
const SAFE_FLOOR_ID = /^fl_[a-f0-9]+$/;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const BARE_SHA_RE = /^[0-9a-fA-F]{40}$/;

/**
 * A commit binding is exact 40 lowercase hex with no whitespace and no trim.
 * A padded or uppercase value is rejected, not stored cleaned.
 */
export function exactCommitSha(raw: unknown): string {
  if (typeof raw !== "string" || !COMMIT_SHA_RE.test(raw)) {
    throw new HttpError(400, "commit must be 40 lowercase hex characters");
  }
  return raw;
}

/**
 * Bare 40-hex words in Auditor-supplied evidence cannot act as a commit
 * binding. They are stored as ref:<sha>. The server commit is appended later.
 */
function neutralizeBareShas(evidenceRef: string): string {
  return evidenceRef
    .split(/(\s+)/)
    .map((part) => (BARE_SHA_RE.test(part) ? `ref:${part.toLowerCase()}` : part))
    .join("");
}

/**
 * The commit is bound after scrubbing so a secret-shaped auditor ref cannot
 * take the sha with it. The sha stays its own whitespace-separated word and
 * is also returned for the claim's commit field.
 */
function bindServerCommit(
  evidenceRef: string,
  commit: string | undefined,
): { evidenceRef: string; commit?: string } {
  const neutralized = neutralizeBareShas(evidenceRef);
  if (commit == null || commit === "") return { evidenceRef: neutralized };
  if (!COMMIT_SHA_RE.test(commit)) {
    throw new HttpError(400, "commit must be 40 lowercase hex characters");
  }
  const suffix = neutralized ? ` ${commit}` : commit;
  const room = Math.max(0, 4096 - suffix.length);
  return { evidenceRef: `${neutralized.slice(0, room)}${suffix}`, commit };
}

function claimsPath(floorId: string): string {
  const id = String(floorId || "").trim();
  if (!SAFE_FLOOR_ID.test(id)) throw new HttpError(400, "invalid floor id");
  const dir = resolve(CLAIMS_DIR());
  const path = resolve(dir, `${id}.jsonl`);
  if (path !== join(dir, `${id}.jsonl`)) throw new HttpError(400, "invalid floor id");
  return path;
}

let queueBusy = false;

function acquireQueue(): void {
  if (!queueBusy) {
    queueBusy = true;
    return;
  }
  throw new HttpError(500, "claims append re-entered");
}

function releaseQueue(): void {
  queueBusy = false;
}

function ensureClaimsDir(): void {
  ensureRuntimeDirs();
  const dir = CLAIMS_DIR();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

function newClaimId(ts: number): string {
  return `cl_${ts.toString(36)}_${randomBytes(4).toString("hex")}`;
}

export function hashClaim(prevHash: string, row: Omit<ClaimRecord, "hash">): string {
  return createHash("sha256")
    .update(prevHash + canonicalJson(row), "utf8")
    .digest("hex");
}

function readRawLines(floorId: string): string[] {
  let path: string;
  try {
    path = claimsPath(floorId);
  } catch {
    return [];
  }
  if (!existsSync(path)) return [];
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}

function parseLine(line: string): ClaimRecord | null {
  try {
    const row = JSON.parse(line) as ClaimRecord;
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

function scrubRow(row: ClaimRecord): ClaimRecord {
  return {
    ...row,
    step: scrubText(row.step),
    ask: scrubText(row.ask),
    claim: scrubText(row.claim),
    evidenceRef: scrubText(row.evidenceRef || ""),
    evidenceShows: scrubText(row.evidenceShows || ""),
    ...(row.producerBotId ? { producerBotId: scrubText(row.producerBotId) } : {}),
    ...(row.auditorBotId ? { auditorBotId: scrubText(row.auditorBotId) } : {}),
    ...(row.itemId ? { itemId: scrubText(row.itemId) } : {}),
  };
}

/**
 * Append one claim. Match and gap both require a raw evidence reference.
 * With none, the stored verdict is unverified.
 */
export function appendClaim(input: AppendClaimInput): ClaimRecord {
  const floorId = String(input.floorId || "").trim();
  if (!floorId) throw new HttpError(400, "floorId required");
  const step = capText(scrubText(String(input.step || "").trim()), 512);
  const ask = capText(scrubText(String(input.ask || "").trim()));
  const claim = capText(scrubText(String(input.claim || "").trim()));
  if (!step) throw new HttpError(400, "step required");
  if (!ask) throw new HttpError(400, "ask required");
  if (!claim) throw new HttpError(400, "claim required");
  const scrubbedRef = capText(scrubText(String(input.evidenceRef || "").trim()));
  let verdict: ClaimVerdict = input.verdict;
  if (verdict !== "match" && verdict !== "gap" && verdict !== "unverified") {
    throw new HttpError(400, "verdict must be match, gap, or unverified");
  }
  if (!scrubbedRef && verdict !== "unverified") verdict = "unverified";
  const bound = bindServerCommit(scrubbedRef, input.commit);
  const evidenceRef = bound.evidenceRef;
  const evidenceShows = scrubbedRef
    ? capText(scrubText(String(input.evidenceShows || "").trim()))
    : "";

  acquireQueue();
  try {
    ensureClaimsDir();
    const ts = input.ts ?? Date.now();
    const { seq: lastSeq, hash: prevHash } = tailMeta(floorId);
    const seq = lastSeq + 1;
    const producer = String(input.producerBotId || "").trim();
    const auditorBotId = String(input.auditorBotId || "").trim();
    const itemId = String(input.itemId || "").trim();
    const withoutHash: Omit<ClaimRecord, "hash"> = {
      id: newClaimId(ts),
      seq,
      floorId,
      ts,
      step,
      ask,
      claim,
      evidenceRef,
      evidenceShows,
      verdict,
      prevHash,
      ...(producer ? { producerBotId: scrubText(producer).slice(0, 128) } : {}),
      ...(auditorBotId ? { auditorBotId: scrubText(auditorBotId).slice(0, 128) } : {}),
      ...(itemId ? { itemId: scrubText(itemId).slice(0, 128) } : {}),
      ...(input.retryNo != null ? { retryNo: input.retryNo } : {}),
      ...(input.escalated ? { escalated: true } : {}),
      ...(bound.commit ? { commit: bound.commit } : {}),
    };
    const hash = hashClaim(prevHash, withoutHash);
    const row: ClaimRecord = { ...withoutHash, hash };
    const path = claimsPath(floorId);
    // Mode 0600, opened O_APPEND. The Linux append-only inode flag
    // (FS_APPEND_FL, chattr +a) is not set: FS_IOC_SETFLAGS needs
    // CAP_LINUX_IMMUTABLE in the permitted set, and a non-root process
    // does not have it. Leaving the flag unset keeps later appends and
    // unlinks working across restarts.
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
    return scrubRow(row);
  } finally {
    releaseQueue();
  }
}

export function readClaims(
  floorId: string,
  opts: { limit?: number; offset?: number } = {},
): ClaimRecord[] {
  const id = String(floorId || "").trim();
  if (!id) return [];
  const lines = readRawLines(id);
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit != null ? Math.max(0, opts.limit) : lines.length;
  const out: ClaimRecord[] = [];
  for (let i = offset; i < lines.length && out.length < limit; i++) {
    const row = parseLine(lines[i]!);
    if (row) out.push(scrubRow(row));
  }
  return out;
}

export function verifyClaimsChain(floorId: string): {
  ok: boolean;
  checked: number;
  brokenAtSeq?: number;
  reason?: string;
} {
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
      return { ok: false, checked, brokenAtSeq: row.seq, reason: `seq gap: expected ${expectedSeq}` };
    }
    if (row.prevHash !== prevHash) {
      return { ok: false, checked, brokenAtSeq: row.seq, reason: "prevHash mismatch" };
    }
    const { hash: _h, ...withoutHash } = row;
    if (row.hash !== hashClaim(prevHash, withoutHash)) {
      return { ok: false, checked, brokenAtSeq: row.seq, reason: "hash mismatch" };
    }
    prevHash = row.hash;
    expectedSeq += 1;
    checked += 1;
  }
  return { ok: true, checked };
}

export function dropFloorClaimsFile(floorId: string): void {
  let path: string;
  try {
    path = claimsPath(String(floorId || "").trim());
  } catch {
    return;
  }
  if (path && existsSync(path)) rmSync(path, { force: true });
}

export function _resetClaimsForTests(floorId?: string): void {
  ensureClaimsDir();
  if (floorId) {
    const path = claimsPath(floorId);
    if (existsSync(path)) rmSync(path, { force: true });
    return;
  }
  const dir = CLAIMS_DIR();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

export function claimsLedgerPath(floorId: string): string {
  return claimsPath(floorId);
}

export function _claimsPathForTests(floorId: string): string {
  return claimsLedgerPath(floorId);
}
