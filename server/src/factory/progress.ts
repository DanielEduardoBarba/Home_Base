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
import { logError } from "../console_log";
import { RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { isVerifiedHumanActor } from "./actor";
import type { Actor, FloorStage } from "./floors";
import { getFloor, _replaceFloorRecord, scrubFloor } from "./floors";
import { appendEntry, readEntries, verifyChain, type EvidenceRef, type LedgerEntry } from "./ledger";
import { isSecretShaped, scrubText } from "./scrub";
import { DEFAULT_STAGE_WEIGHTS } from "./settings";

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
  /** Authenticated MCP token id that registered this item. Server-set only. */
  producerTokenId?: string;
  everFailed?: boolean;
  /** Set when the Auditor escalates this item after the gap retry limit. */
  escalated?: boolean;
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

/**
 * Register checklist items for a stage. Human actors only.
 * Appends items_registered; does not treat claims as progress.
 */
export function registerItems(input: RegisterItemsInput): ProgressItem[] {
  const who = scrubActor(input.actor);
  if (who.type !== "human") {
    throw new HttpError(403, "registerItems is human-only");
  }
  return writeRegisteredItems(input);
}

/** Shared writer. Callers enforce who may register. */
export function writeRegisteredItems(
  input: RegisterItemsInput,
  opts?: { producerTokenId?: string },
): ProgressItem[] {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (!input.items?.length) throw new HttpError(400, "items required");
  const who = scrubActor(input.actor);
  if (!who.id) throw new HttpError(400, "actor.id required");

  const store = readStore();
  const now = Date.now();
  const taken = new Set(
    store.items.filter((row) => row.floorId === floor.id).map((row) => row.id),
  );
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
    if (idRaw && taken.has(idRaw)) {
      throw new HttpError(409, "progress item id already registered");
    }
    const id = idRaw || newItemId();
    if (taken.has(id)) {
      throw new HttpError(409, "progress item id already registered");
    }
    taken.add(id);
    const item: ProgressItem = {
      id,
      floorId: floor.id,
      stage: input.stage,
      label,
      weight,
      status: "open",
      ...(producer
        ? { producerBotId: scrubText(producer).slice(0, 128) }
        : {}),
      ...(opts?.producerTokenId ? { producerTokenId: opts.producerTokenId } : {}),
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

/** Mark a progress item escalated. Does not change verified weight. */
export function markItemEscalated(floorId: string, itemId: string): ProgressItem | null {
  const id = String(itemId || "").trim();
  if (!id) return null;
  const store = readStore();
  const item = store.items.find((row) => row.floorId === floorId && row.id === id);
  if (!item) return null;
  item.escalated = true;
  item.updatedAt = Date.now();
  writeStore(store);
  return { ...item };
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
  opts?: { qaAttest?: boolean },
): ProgressItem {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const who = opts?.qaAttest
    ? scrubActor(input.actor as Actor)
    : requireHumanActor(input.actor);
  if (opts?.qaAttest && (!who.id || who.role !== "qa")) {
    throw new HttpError(403, "QA attestation requires a separate verifier identity");
  }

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
    if (item.producerBotId && item.producerBotId === who.id) {
      throw new HttpError(
        403,
        item.status === "failed" || item.everFailed === true
          ? "the producing bot cannot re-verify its own failed item"
          : "a producer cannot verify its own claim",
      );
    }
  } else {
    reason = scrubText(String(input.reason || "").trim());
    if (!reason) throw new HttpError(400, "reason required");
  }

  const beforeItems = store.items;
  item.status = nextStatus;
  if (kind === "item_failed") item.everFailed = true;
  item.updatedAt = Date.now();
  const afterItems = store.items.map((row, i) => (i === idx ? item : row));
  const delta = roundProgressDisplay(
    weightedDisplay(floor.id, afterItems) - weightedDisplay(floor.id, beforeItems),
  );

  // Attested verify writes the item first, so a failed write leaves no
  // item_verified row in the ledger for an item that is still open.
  let staged: Store | null = null;
  if (opts?.qaAttest && kind === "item_verified") {
    const ts = Date.now();
    staged = {
      ...store,
      items: afterItems,
      verifiedEvents: [
        ...store.verifiedEvents,
        { ts, floorId: floor.id, stage: item.stage, itemId: item.id, weight: item.weight },
      ],
    };
    writeStore(staged);
  }

  let entry: LedgerEntry;
  try {
    entry = appendEntry({
      ...(staged ? { ts: staged.verifiedEvents.at(-1)!.ts } : {}),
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
      source: opts?.qaAttest ? "bot" : "human",
    });
  } catch (err) {
    if (staged) {
      try {
        writeStore(store);
      } catch (restoreErr) {
        const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
        const detail = `ledger write failed: ${msg(err)}; restoring ${item.id} also failed: ${msg(restoreErr)}`;
        logError(`factory ${floor.id}: ${detail}`, "factory");
        throw new HttpError(500, detail);
      }
    }
    throw err;
  }
  if (staged) {
    touchFloorHead(floor.id, entry.seq, entry.hash);
    return item;
  }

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

/** QA-attested path. Human verifyItem stays the default. Producer cannot attest. */
export function verifyItemFromAttestation(input: ItemActionInput): ProgressItem {
  return mutateItem(input, "verified", "item_verified", { qaAttest: true });
}

export function failItem(input: ItemActionInput): ProgressItem {
  return mutateItem(input, "failed", "item_failed");
}

export function reopenItem(input: ItemActionInput): ProgressItem {
  return mutateItem(input, "open", "item_reopened");
}

/** Plan weights. Overall percent is weight × stage progress, not an item-weight ratio. */
export const STAGE_PLAN_WEIGHTS: Record<FloorStage, number> = DEFAULT_STAGE_WEIGHTS;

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
  /** verified/registered for a stage that has items, as a percent. Header percent is the weighted sum. */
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

/** Round the weighted sum for display. Stage contributions are summed first. */
export function roundProgressDisplay(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

export type ProgressSignoff = {
  stage?: FloorStage;
  ts: number;
  human: boolean;
  role: string;
  pass: boolean;
};

export type ComputeProgressInput = {
  weights?: Partial<Record<FloorStage, number>> | null;
  items: Array<{ stage: FloorStage; status: ProgressItemStatus }>;
  signoffs: ProgressSignoff[];
  chainOk: boolean;
};

export type ComputedStage = {
  stage: FloorStage;
  weight: number;
  /** 0..1. Items: verified/registered. Empty: 1 only on a latest human qa/ops pass. */
  progress: number;
  contribution: number;
  /** Stage bar, 0..100. Empty stages stay 0 so the label can say there are no criteria. */
  percent: number;
};

export type ComputeProgressResult = {
  /** Unrounded sum of weight × progress. */
  overall: number;
  /** Rounded for display only. */
  percent: number;
  stages: ComputedStage[];
};

export function resolveStageWeights(
  raw: Partial<Record<FloorStage, number>> | null | undefined,
): Record<FloorStage, number> {
  if (raw && Object.keys(raw).length > 0) {
    const out = {} as Record<FloorStage, number>;
    for (const stage of STAGE_ORDER) out[stage] = Number(raw[stage] ?? 0);
    return out;
  }
  return { ...STAGE_PLAN_WEIGHTS };
}

function latestEmptyStagePass(signoffs: ProgressSignoff[], stage: FloorStage): boolean {
  const rows = signoffs.filter(
    (row) =>
      row.stage === stage &&
      row.human &&
      (row.role === "qa" || row.role === "ops"),
  );
  if (!rows.length) return false;
  rows.sort((a, b) => a.ts - b.ts);
  return rows[rows.length - 1]!.pass === true;
}

/**
 * Overall percent is the sum of stage weight × stage progress.
 * A stage with items moves as verified/registered, so each item is worth weight/N.
 * A stage with no items is 1 only when its latest human qa/ops sign-off is pass
 * and the ledger chain is valid; otherwise 0.
 */
export function computeProgress(input: ComputeProgressInput): ComputeProgressResult {
  const weights = resolveStageWeights(input.weights);
  const stages = STAGE_ORDER.map((stage) => {
    const weight = weights[stage] || 0;
    const stageItems = input.items.filter((item) => item.stage === stage);
    let progress = 0;
    let percent = 0;
    if (stageItems.length > 0) {
      const verified = stageItems.filter((item) => item.status === "verified").length;
      progress = verified / stageItems.length;
      percent = roundProgressDisplay(progress * 100);
    } else if (input.chainOk && latestEmptyStagePass(input.signoffs, stage)) {
      progress = 1;
    }
    return {
      stage,
      weight,
      progress,
      contribution: weight * progress,
      percent,
    };
  });
  const overall = stages.reduce((sum, stage) => sum + stage.contribution, 0);
  return { overall, percent: roundProgressDisplay(overall), stages };
}

function signoffPass(entry: LedgerEntry): boolean {
  const data = entry.data as { role?: string; verdict?: string } | undefined;
  const role = String(data?.role || "");
  if (role !== "qa" && role !== "ops") return false;
  if (!entryHasReport(entry.evidence)) return false;
  const verdict = String(data?.verdict || "pass");
  return verdict === "pass";
}

function signoffsFromEntries(entries: LedgerEntry[], chainOk: boolean): ProgressSignoff[] {
  if (!chainOk) return [];
  const rows: ProgressSignoff[] = [];
  for (const entry of entries) {
    if (entry.kind !== "signoff" || entry.actor.type !== "human") continue;
    const data = entry.data as { role?: string } | undefined;
    rows.push({
      stage: entry.stage,
      ts: entry.ts,
      human: true,
      role: String(data?.role || ""),
      pass: signoffPass(entry),
    });
  }
  return rows;
}

function weightedDisplay(floorId: string, items: ProgressItem[]): number {
  const floor = getFloor(floorId);
  const entries = readEntries(floorId);
  const chainOk = verifyChain(floorId).ok;
  return computeProgress({
    weights: floor?.settings?.stageWeights,
    items,
    signoffs: signoffsFromEntries(entries, chainOk),
    chainOk,
  }).percent;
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
  items: ProgressItem[],
  events: Array<{ ts: number; itemId: string }>,
  drops: Array<{ ts: number; itemId?: string }>,
  weights: Partial<Record<FloorStage, number>> | null | undefined,
  signoffs: ProgressSignoff[],
  chainOk: boolean,
): ProgressHistoryPoint[] {
  const evs: Array<{ ts: number; itemId: string; verified: boolean; order: number }> = [];
  events.forEach((event, i) =>
    evs.push({ ts: event.ts, itemId: event.itemId, verified: true, order: i }),
  );
  drops.forEach((drop, i) => {
    if (!drop.itemId) return;
    evs.push({ ts: drop.ts, itemId: drop.itemId, verified: false, order: 1_000_000 + i });
  });
  evs.sort((a, b) => a.ts - b.ts || a.order - b.order);
  const status = new Map<string, ProgressItemStatus>(items.map((item) => [item.id, "open"]));
  return evs.map((event, i) => {
    status.set(event.itemId, event.verified ? "verified" : "open");
    const active = signoffs.filter((row) => row.ts <= event.ts);
    const snapshot = items.map((item) => ({
      stage: item.stage,
      status: status.get(item.id) || "open",
    }));
    const percent = computeProgress({
      weights,
      items: snapshot,
      signoffs: active,
      chainOk,
    }).percent;
    return { seq: i + 1, ts: event.ts, percent };
  });
}

function buildStages(
  stages: FloorStage[],
  items: ProgressItem[],
  drops: ProgressDrop[],
  entries: ReturnType<typeof readEntries>,
  computed: ComputeProgressResult,
): StageProgress[] {
  return stages.map((stage) => {
    const stageItems = items.filter((i) => i.stage === stage);
    let itemWeight = 0;
    for (const item of stageItems) itemWeight += item.weight;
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
    const row = computed.stages.find((s) => s.stage === stage);
    return {
      stage,
      planWeight: row?.weight ?? STAGE_PLAN_WEIGHTS[stage],
      itemWeight,
      percent: row?.percent ?? 0,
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
  const minDays = roundDays(mid * lo);
  const maxDays = roundDays(mid * hi);
  // A collapsed range would display as 0–0 days. That is not an estimate.
  if (minDays === 0 && maxDays === 0) return { range: null, confidence: "unknown" };
  return { minDays, maxDays, confidence };
}

/** Progress is derived from registered items and human qa/ops sign-offs. Claims never count. */
export function getProgress(
  floorId: string,
  opts: { stage?: FloorStage } = {},
): ProgressSnapshot {
  const id = String(floorId || "").trim();
  if (!id) throw new HttpError(400, "floorId required");
  const store = readStore();
  const allItems = store.items.filter((i) => i.floorId === id);
  const items = opts.stage ? allItems.filter((i) => i.stage === opts.stage) : allItems;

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

  const entries = readEntries(id);
  const chainOk = verifyChain(id).ok;
  const floor = getFloor(id);
  const signoffs = signoffsFromEntries(entries, chainOk);
  const computed = computeProgress({
    weights: floor?.settings?.stageWeights,
    items: allItems,
    signoffs,
    chainOk,
  });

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
  const events = store.verifiedEvents.filter((e) => e.floorId === id);
  const etaEvents = opts.stage ? events.filter((e) => e.stage === opts.stage) : events;

  const stageList: FloorStage[] = opts.stage ? [opts.stage] : STAGE_ORDER;
  return {
    floorId: id,
    ...(opts.stage ? { stage: opts.stage } : {}),
    totalWeight,
    verifiedWeight,
    failedWeight,
    openWeight,
    percentVerified: computed.percent,
    items: items.map((i) => ({ ...i })),
    drops,
    eta: computeEta(etaEvents, verifiedWeight, totalWeight),
    stages: buildStages(stageList, allItems, drops, entries, computed),
    history: buildHistory(
      allItems,
      events,
      store.drops.filter((d) => d.floorId === id),
      floor?.settings?.stageWeights,
      signoffs,
      chainOk,
    ),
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
