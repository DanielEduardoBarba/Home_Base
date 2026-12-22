/**
 * Shared phase-5 helpers. Proving and change lanes keep their own stores.
 * Caps stay at 0. These helpers do not merge git branches.
 */
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import type { Actor, Floor, FloorSettings } from "./factory/floors";
import { assertFloorNotPaused, getFloor, _replaceFloorRecord } from "./factory/floors";
import { appendEntry } from "./factory/ledger";
import { REDACTED, isSecretShaped, scrubText } from "./factory/scrub";

/** Phase 5 does not raise spend or run caps. */
export const PHASE5_DEFAULT_CAPS = { spend: 0, runs: 0 } as const;

export type EvidenceKind = "log" | "screenshot" | "recording" | "run";

export type EvidenceItem = {
  kind: EvidenceKind;
  ref: string;
};

const EVIDENCE_KINDS = new Set<EvidenceKind>(["log", "screenshot", "recording", "run"]);

export function phase5Root(): string {
  return join(RUNTIME_DIR, "factory", "phase5");
}

export function assertHumanActor(actor: Actor | null | undefined, action: string): void {
  if (!actor || actor.type !== "human" || !String(actor.id || "").trim()) {
    throw new HttpError(403, `${action} is human-only`);
  }
}

export function assertFeatureOn(
  floor: Floor,
  key: "finalProvingEnabled" | "changeLanesEnabled",
): void {
  assertFloorNotPaused(floor, key === "finalProvingEnabled" ? "final proving" : "change lanes");
  if (floor.settings?.[key] !== true) {
    throw new HttpError(
      403,
      key === "finalProvingEnabled" ? "final proving is off" : "change lanes are off",
    );
  }
}

/** Undefined matches the default of 0. Any other value is refused. */
export function assertCapsStayZero(settings: FloorSettings): void {
  const spend = settings.phase5SpendCap ?? 0;
  const runs = settings.phase5RunCap ?? 0;
  if (spend !== 0 || runs !== 0) {
    throw new HttpError(403, "phase 5 caps stay 0");
  }
}

export function requireActiveFloor(idOrSlug: string): Floor {
  const floor = getFloor(idOrSlug);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  return floor;
}

export function cleanToken(raw: unknown, label: string): string {
  const id = String(raw ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,80}$/.test(id)) {
    throw new HttpError(400, `${label} is invalid`);
  }
  return id;
}

export function cleanPlain(raw: unknown, label: string, max = 240): string {
  const text = scrubText(String(raw ?? "").trim());
  if (!text || text === REDACTED || isSecretShaped(text)) {
    throw new HttpError(400, `${label} looks like a secret`);
  }
  return text.slice(0, max);
}

/** Relative path or opaque run id. Absolute paths are refused. */
export function cleanRelRef(raw: unknown, label: string): string {
  const text = cleanPlain(raw, label, 240);
  if (
    text.startsWith("/") ||
    text.includes("..") ||
    text.includes("\\") ||
    text.includes("://") ||
    /^[a-zA-Z]:/.test(text)
  ) {
    throw new HttpError(400, `${label} must be a relative path or run id`);
  }
  return text;
}

export function cleanEvidenceList(raw: unknown): EvidenceItem[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, "evidence must be a list");
  const out: EvidenceItem[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") {
      throw new HttpError(400, "evidence kind must be log, screenshot, recording, or run");
    }
    const kind = String((row as { kind?: unknown }).kind || "") as EvidenceKind;
    if (!EVIDENCE_KINDS.has(kind)) {
      throw new HttpError(400, "evidence kind must be log, screenshot, recording, or run");
    }
    out.push({ kind, ref: cleanRelRef((row as { ref?: unknown }).ref, "evidence ref") });
  }
  return out;
}

export function evidenceCounts(item: EvidenceItem | undefined): item is EvidenceItem {
  return Boolean(item && EVIDENCE_KINDS.has(item.kind) && String(item.ref || "").trim());
}

/** A persona label counts as test-labeled when "test" is its own word. */
export function isTestLabeled(label: string): boolean {
  return /(^|[^a-z0-9])test([^a-z0-9]|$)/i.test(label);
}

export function writePrivateJson(path: string, value: unknown): void {
  ensureRuntimeDirs();
  const dir = phase5Root();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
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

export function recordPhase5Note(input: {
  floorId: string;
  actor: Actor;
  text: string;
  data?: Record<string, unknown>;
}): void {
  const entry = appendEntry({
    floorId: input.floorId,
    kind: "note",
    actor: input.actor,
    evidence: [],
    evidenceNote: input.text.slice(0, 2000),
    stage: "final_proving",
    ...(input.data ? { data: input.data } : {}),
    source: input.actor.type === "bot" ? "bot" : "human",
  });
  const floor = getFloor(input.floorId);
  if (!floor) return;
  _replaceFloorRecord({
    ...floor,
    ledgerHead: { seq: entry.seq, hash: entry.hash },
    updatedAt: Date.now(),
  });
}

export function _resetPhase5StoreForTests(): void {
  const dir = phase5Root();
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
