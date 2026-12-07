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
import { isVerifiedHumanActor } from "./actor";
import type { Actor, FloorStage } from "./floors";
import { getFloor, _replaceFloorRecord, scrubFloor } from "./floors";
import { appendEntry, readEntries, type EvidenceRef } from "./ledger";
import { isSecretShaped, scrubText } from "./scrub";

export type ProgressItemStatus = "open" | "verified" | "failed";

export type ProgressItem = {
  id: string;
  floorId: string;
  stage: FloorStage;
  label: string;
  weight: number;
  status: ProgressItemStatus;
  /** Bot that produced the work. That bot cannot re-verify the item after a fail. */
  producerBotId?: string;
  everFailed?: boolean;
  createdAt: number;
  updatedAt: number;
};

/** Visible bar drop when a fail or reopen lowers verified weight (F1-AC25). */
export type ProgressDrop = {
  entryId: string;
  ts: number;
  stage: FloorStage;
  itemId?: string;
  /** Change in verified weight. Negative. Magnitude is the item weight. */
  delta: number;
  reason: string;
};

type StoredDrop = ProgressDrop & { floorId: string };

type VerifiedEvent = {
  ts: number;
  floorId: string;
  stage: FloorStage;
  itemId: string;
  weight: number;
};

/**
 * ETA is a day range plus a confidence word (F1-AC26).
 * Fewer than 3 verified events → unknown and no range.
 * Never a calendar date.
 */
export type EtaEstimate =
  | { range: null; confidence: "unknown" }
  | {
      minDays: number;
      maxDays: number;
      confidence: "low" | "medium" | "high";
    };

type Store = {
  version: 1;
  items: ProgressItem[];
  drops: StoredDrop[];
  verifiedEvents: VerifiedEvent[];
};

const STORE_PATH = () => join(RUNTIME_DIR, "factory_progress.json");

function emptyStore(): Store {
  return { version: 1, items: [], drops: [], verifiedEvents: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.items)) return emptyStore();
    return {
      version: 1,
      items: raw.items,
      drops: Array.isArray(raw.drops) ? raw.drops : [],
      verifiedEvents: Array.isArray(raw.verifiedEvents) ? raw.verifiedEvents : [],
    };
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
  items: Array<{ label: string; weight: number; id?: string; producerBotId?: string }>;
  actor: Actor;
};

const EVIDENCE_TYPES = new Set<EvidenceRef["type"]>([
  "file",
  "url",
  "commit",
  "job",
  "run",
  "log",
  "ledger",
  "screenshot",
  "report",
]);

/** Session brand only. A body field `{type:"human"}` is not a human session. */
function requireHumanActor(actor: unknown): Actor {
  if (!isVerifiedHumanActor(actor)) {
    throw new HttpError(403, "verified human session required");
  }
  return { type: "human", id: actor.id };
}

function normalizeEvidence(evidence: EvidenceRef[] | undefined): EvidenceRef[] {
  if (!Array.isArray(evidence) || evidence.length === 0) {
    throw new HttpError(400, "evidence required");
  }
  const out: EvidenceRef[] = [];
  for (const ev of evidence) {
    if (!ev) continue;
    const ref = String(ev.ref || "").trim();
    if (!ref || !EVIDENCE_TYPES.has(ev.type)) continue;
    const reportKind =
      ev.kind === "qa_report" || ev.kind === "ops_report" ? ev.kind : undefined;
    out.push({
      type: ev.type,
      ref,
      ...(ev.sha256 ? { sha256: String(ev.sha256) } : {}),
      ...(reportKind ? { kind: reportKind } : {}),
    });
  }
  if (!out.length) throw new HttpError(400, "evidence required");
  return out;
}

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
    const producer = String(raw.producerBotId || "").trim();
    const idRaw = String(raw.id || "").trim();
    if (idRaw && (isSecretShaped(idRaw) || /[\/\\\u0000]|\.\./.test(idRaw))) {
      throw new HttpError(400, "item id looks like a secret or is unsafe");
    }
    const item: ProgressItem = {
      id: idRaw || newItemId(),
      floorId: floor.id,
      stage: input.stage,
      label,
      weight,
      status: "open",
      ...(producer
        ? { producerBotId: scrubText(producer).slice(0, 128) }
        : {}),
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
  /** Server session actor from verifiedHumanFromSession. Not a request field. */
  actor: unknown;
  evidenceNote?: string;
  /** Required for fail and reopen. Stored on the visible drop. */
  reason?: string;
  /** Required for verify. */
  evidence?: EvidenceRef[];
};

function mutateItem(
  input: ItemActionInput,
  nextStatus: ProgressItemStatus,
  kind: "item_verified" | "item_failed" | "item_reopened",
): ProgressItem {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const who = requireHumanActor(input.actor);

  const store = readStore();
  const idx = store.items.findIndex(
    (i) => i.id === input.itemId && i.floorId === floor.id,
  );
  if (idx < 0) throw new HttpError(404, "progress item not found");
  const item = { ...store.items[idx]! };

  let evidence: EvidenceRef[] = [];
  let reason = "";
  if (kind === "item_verified") {
    evidence = normalizeEvidence(input.evidence);
    if (
      item.producerBotId &&
      item.producerBotId === who.id &&
      (item.status === "failed" || item.everFailed === true)
    ) {
      throw new HttpError(
        403,
        "the producing bot cannot re-verify its own failed item",
      );
    }
  } else {
    reason = scrubText(String(input.reason || "").trim());
    if (!reason) throw new HttpError(400, "reason required");
  }

  const wasVerified = item.status === "verified";
  const delta = wasVerified ? -item.weight : 0;
  item.status = nextStatus;
  if (kind === "item_failed") item.everFailed = true;
  item.updatedAt = Date.now();

  const entry = appendEntry({
    floorId: floor.id,
    kind,
    actor: who,
    stage: item.stage,
    evidence,
    evidenceNote:
      kind === "item_verified"
        ? input.evidenceNote != null
          ? scrubText(String(input.evidenceNote))
          : `${kind} ${item.id}`
        : reason,
    data: {
      itemId: item.id,
      status: item.status,
      weight: item.weight,
      ...(reason ? { reason } : {}),
      ...(delta < 0 ? { delta } : {}),
    },
    source: "human",
  });

  store.items[idx] = item;
  if ((kind === "item_failed" || kind === "item_reopened") && delta < 0) {
    store.drops.push({
      floorId: floor.id,
      entryId: entry.id,
      ts: entry.ts,
      stage: item.stage,
      itemId: item.id,
      delta,
      reason,
    });
  }
  if (kind === "item_verified") {
    store.verifiedEvents.push({
      ts: entry.ts,
      floorId: floor.id,
      stage: item.stage,
      itemId: item.id,
      weight: item.weight,
    });
  }
  writeStore(store);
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

/** Plan weights (display). Overall percent stays the stored item ratio. */
export const STAGE_PLAN_WEIGHTS: Record<FloorStage, number> = {
  feasibility: 5,
  spec1: 10,
  spec2: 10,
  diamond1: 2,
  plan: 5,
  build: 35,
  qa: 13,
  ui_judge: 5,
  release: 5,
  final_proving: 8,
  diamond2: 2,
};

export const STAGE_ORDER: FloorStage[] = [
  "feasibility",
  "spec1",
  "spec2",
  "diamond1",
  "plan",
  "build",
  "qa",
  "ui_judge",
  "release",
  "final_proving",
  "diamond2",
];

export type StageStatus = "not_started" | "in_progress" | "done";

/** One stage bar. `done` only after a stored human QA/Ops report sign-off. */
export type StageProgress = {
  stage: FloorStage;
  planWeight: number;
  itemWeight: number;
  /** Item ratio for this stage. The header percent is `percentVerified`, not a sum of these. */
  percent: number;
  status: StageStatus;
  signoff: { actorId: string; ts: number; role: string } | null;
};

/** Replay of stored verify/drop events. Never a calendar date. */
export type ProgressHistoryPoint = { seq: number; ts: number; percent: number };

export type ProgressSnapshot = {
  floorId: string;
  stage?: FloorStage;
  totalWeight: number;
  verifiedWeight: number;
  failedWeight: number;
  openWeight: number;
  percentVerified: number;
  items: ProgressItem[];
  /** Bar drops from fail/reopen, newest last. Each carries a reason (F1-AC25). */
  drops: ProgressDrop[];
  /** Day range with confidence, or unknown. Never a calendar date (F1-AC26). */
  eta: EtaEstimate;
  stages: StageProgress[];
  history: ProgressHistoryPoint[];
};

function roundDays(n: number): number {
  return Math.round(n * 100) / 100;
}

function weightPercent(verified: number, total: number): number {
  return total > 0 ? Math.round((verified / total) * 1000) / 10 : 0;
}

function entryHasReport(evidence: EvidenceRef[] | undefined): boolean {
  return (evidence || []).some(
    (ev) =>
      ev.type === "report" &&
      (ev.kind === "qa_report" || ev.kind === "ops_report") &&
      String(ev.ref || "").trim().length > 0,
  );
}

function buildHistory(
  totalWeight: number,
  events: Array<{ ts: number; weight: number }>,
  drops: Array<{ ts: number; delta: number }>,
): ProgressHistoryPoint[] {
  const evs: Array<{ ts: number; delta: number; order: number }> = [];
  events.forEach((e, i) => evs.push({ ts: e.ts, delta: e.weight, order: i }));
  drops.forEach((d, i) => evs.push({ ts: d.ts, delta: d.delta, order: 1_000_000 + i }));
  evs.sort((a, b) => a.ts - b.ts || a.order - b.order);
  let weight = 0;
  return evs.map((e, i) => {
    weight += e.delta;
    return {
      seq: i + 1,
      ts: e.ts,
      percent: weightPercent(Math.max(0, weight), totalWeight),
    };
  });
}

function buildStages(
  stages: FloorStage[],
  items: ProgressItem[],
  drops: ProgressDrop[],
  entries: ReturnType<typeof readEntries>,
): StageProgress[] {
  return stages.map((stage) => {
    const stageItems = items.filter((i) => i.stage === stage);
    let itemWeight = 0;
    let verified = 0;
    for (const item of stageItems) {
      itemWeight += item.weight;
      if (item.status === "verified") verified += item.weight;
    }
    const signed = entries.filter(
      (e) =>
        e.kind === "signoff" &&
        e.stage === stage &&
        e.actor.type === "human" &&
        entryHasReport(e.evidence),
    );
    const latest = signed[signed.length - 1];
    const laterDrop = latest
      ? drops.some((d) => d.stage === stage && d.ts >= latest.ts)
      : false;
    const allVerified =
      stageItems.length > 0 && stageItems.every((i) => i.status === "verified");
    let status: StageStatus = "not_started";
    if (stageItems.length > 0) status = "in_progress";
    if (latest && !laterDrop && (stageItems.length === 0 || allVerified)) {
      status = "done";
    }
    const role = latest
      ? String((latest.data as { role?: string } | undefined)?.role || "")
      : "";
    return {
      stage,
      planWeight: STAGE_PLAN_WEIGHTS[stage],
      itemWeight,
      percent: weightPercent(verified, itemWeight),
      status,
      signoff: latest
        ? { actorId: latest.actor.id, ts: latest.ts, role }
        : null,
    };
  });
}

/**
 * Verified-weight per elapsed day. Sample size picks confidence:
 * under 3 events → unknown; under 5 → low; 5–14 → medium; 15+ → high.
 * Span is at least one day so a same-timestamp burst cannot invent a date.
 */
export function computeEta(
  events: Array<{ ts: number; weight: number }>,
  verifiedWeight: number,
  totalWeight: number,
): EtaEstimate {
  if (events.length < 3) return { range: null, confidence: "unknown" };
  const confidence: "low" | "medium" | "high" =
    events.length >= 15 ? "high" : events.length >= 5 ? "medium" : "low";
  const first = events[0]!.ts;
  const last = events[events.length - 1]!.ts;
  const spanDays = Math.max((last - first) / 86_400_000, 1);
  const done = verifiedWeight > 0 ? verifiedWeight : events.reduce((s, e) => s + e.weight, 0);
  const rate = done / spanDays;
  const remaining = Math.max(0, totalWeight - verifiedWeight);
  const mid = rate > 0 ? remaining / rate : 0;
  const [lo, hi] =
    confidence === "high" ? [0.85, 1.15] : confidence === "medium" ? [0.75, 1.5] : [0.5, 2];
  return {
    minDays: roundDays(mid * lo),
    maxDays: roundDays(mid * hi),
    confidence,
  };
}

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

  // Claims are not an input. Only stored human verify / fail / reopen moves percent.
  const entries = readEntries(id);

  const percentVerified = weightPercent(verifiedWeight, totalWeight);

  const drops = store.drops
    .filter((d) => d.floorId === id && (!opts.stage || d.stage === opts.stage))
    .map((d) => ({
      entryId: d.entryId,
      ts: d.ts,
      stage: d.stage,
      ...(d.itemId ? { itemId: d.itemId } : {}),
      delta: d.delta,
      reason: d.reason,
    }));
  const events = store.verifiedEvents.filter(
    (e) => e.floorId === id && (!opts.stage || e.stage === opts.stage),
  );

  const stageList: FloorStage[] = opts.stage ? [opts.stage] : STAGE_ORDER;
  return {
    floorId: id,
    ...(opts.stage ? { stage: opts.stage } : {}),
    totalWeight,
    verifiedWeight,
    failedWeight,
    openWeight,
    percentVerified,
    items: items.map((i) => ({ ...i })),
    drops,
    eta: computeEta(events, verifiedWeight, totalWeight),
    stages: buildStages(stageList, items, drops, entries),
    history: buildHistory(totalWeight, events, drops),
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
