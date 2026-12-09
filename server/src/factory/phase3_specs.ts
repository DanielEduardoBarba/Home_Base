/**
 * Spec part 1 and the feasibility spike.
 * Spec versions are append-only. Vague acceptance lines are flagged, not rewritten.
 */
import { HttpError } from "../auth";
import { isVerifiedHumanActor } from "./actor";
import { getFloor } from "./floors";
import { appendVersion, latestVersion, readVersions, recordPhase3Ledger, versionAt, type VersionRow } from "./phase3_log";
import { assertPhase3Flag } from "./phase3_settings";
import { scrubText } from "./scrub";

export type RequestItem = { id: string; text: string };
export type SpecFeature = { id: string; title: string; summary: string; requestIds: string[] };
export type SpecArchitecture = { stack: string[]; data: string[]; apis: string[]; services: string[] };
export type AcceptanceCriterion = { id: string; statement: string; requestIds: string[] };
export type SpecScreen = { id: string; name: string; requestIds: string[] };

export type SpecPart1 = {
  requestItems: RequestItem[];
  features: SpecFeature[];
  architecture: SpecArchitecture;
  acceptance: AcceptanceCriterion[];
  screens: SpecScreen[];
};

export type SpecItemKind = "feature" | "acceptance" | "screen";

export type SpecValidation = {
  ok: boolean;
  structural: string[];
  vague: Array<{ id: string; statement: string; reasons: string[] }>;
  requestItemsWithoutSpec: Array<{ id: string; text: string }>;
  specItemsWithoutRequest: Array<{ id: string; kind: SpecItemKind; text: string }>;
};

export type SpikeSource = { type: "url" | "file" | "commit" | "note"; ref: string };
export type SpikeClaim = { id: string; text: string; source: SpikeSource };
export type SpikeQuestion = { id: string; text: string; answered: boolean; answer?: string };

export type FeasibilitySpike = {
  claims: SpikeClaim[];
  questions: SpikeQuestion[];
};

export type SpikeReport = {
  ok: boolean;
  structural: string[];
  missingSource: string[];
  unanswered: Array<{ id: string; text: string }>;
};

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "user", "must", "shall",
  "when", "then", "than", "each", "only", "have", "does", "will", "your", "their",
  "they", "them", "are", "was", "were", "been", "being", "can", "not", "screen",
]);

const VAGUE_RULES: Array<{ re: RegExp; label: string }> = [
  { re: /\btbd\b/i, label: "tbd" },
  { re: /\btodo\b/i, label: "todo" },
  { re: /\bfixme\b/i, label: "fixme" },
  { re: /\betc\b/i, label: "etc" },
  { re: /\band so on\b/i, label: "and so on" },
  { re: /\bas needed\b/i, label: "as needed" },
  { re: /\bas appropriate\b/i, label: "as appropriate" },
  { re: /\buser[- ]friendly\b/i, label: "user-friendly" },
  { re: /\bintuitive\b/i, label: "intuitive" },
  { re: /\bseamless\b/i, label: "seamless" },
  { re: /\brobust\b/i, label: "robust" },
  { re: /\bnice\b/i, label: "nice" },
  { re: /\beasy\b/i, label: "easy" },
  { re: /\bfast\b/i, label: "fast" },
  { re: /\bgood\b/i, label: "good" },
  { re: /\breasonable\b/i, label: "reasonable" },
  { re: /\bappropriate\b/i, label: "appropriate" },
  { re: /\bhigh quality\b/i, label: "high quality" },
  { re: /\bperformant\b/i, label: "performant" },
  { re: /\bsmooth\b/i, label: "smooth" },
  { re: /\bvarious\b/i, label: "various" },
  { re: /\bmaybe\b/i, label: "maybe" },
  { re: /\bperhaps\b/i, label: "perhaps" },
  { re: /\bmodern\b/i, label: "modern" },
  { re: /\bpolished\b/i, label: "polished" },
  { re: /\bdelightful\b/i, label: "delightful" },
  { re: /\belegant\b/i, label: "elegant" },
  { re: /\bsimple\b/i, label: "simple" },
  { re: /\bclean\b/i, label: "clean" },
];

const CONCRETE_RE =
  /\b(must|shall|returns?|rejects?|equals?|contains?|displays?|stores?|includes?|matches|accepts?|within|exactly|at least|at most|empty|absent|present|disabled|enabled|true|false)\b|["'][^"']+["']|\d/i;

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !STOP.has(word));
}

function sharesWord(a: string, b: string): boolean {
  const right = new Set(words(b));
  return words(a).some((word) => right.has(word));
}

/** Reasons a criterion cannot be checked. An empty list means the line is checkable. */
export function acceptanceIssues(statement: string): string[] {
  const text = String(statement || "").trim();
  const reasons: string[] = [];
  if (!text) return ["empty"];
  if (text.length < 12) reasons.push("too short");
  for (const rule of VAGUE_RULES) {
    if (rule.re.test(text)) reasons.push(rule.label);
  }
  const concrete = CONCRETE_RE.test(text);
  if (!concrete) reasons.push("no checkable outcome");
  if (/\bshould\b/i.test(text) && !/\b(must|shall)\b/i.test(text) && !/\d/.test(text) && !/["'][^"']+["']/.test(text)) {
    reasons.push("should without a measurable outcome");
  }
  return reasons;
}

type SpecItem = { id: string; kind: SpecItemKind; text: string; requestIds: string[] };

function specItems(spec: SpecPart1): SpecItem[] {
  return [
    ...spec.features.map((item) => ({
      id: item.id,
      kind: "feature" as const,
      text: `${item.title} ${item.summary}`,
      requestIds: item.requestIds,
    })),
    ...spec.acceptance.map((item) => ({
      id: item.id,
      kind: "acceptance" as const,
      text: item.statement,
      requestIds: item.requestIds,
    })),
    ...spec.screens.map((item) => ({
      id: item.id,
      kind: "screen" as const,
      text: item.name,
      requestIds: item.requestIds,
    })),
  ];
}

function itemMatchesRequest(item: SpecItem, request: RequestItem): boolean {
  if (item.requestIds.includes(request.id)) return true;
  return sharesWord(request.text, item.text);
}

export function validateSpecPart1(spec: SpecPart1): SpecValidation {
  const structural: string[] = [];
  if (!spec.requestItems.length) structural.push("request items are required");
  if (!spec.features.length) structural.push("features are required");
  if (!spec.acceptance.length) structural.push("acceptance criteria are required");
  if (!spec.screens.length) structural.push("screens are required");
  for (const key of ["stack", "data", "apis", "services"] as const) {
    if (!spec.architecture?.[key]?.length) structural.push(`architecture ${key} is required`);
  }
  const requestIds = new Set<string>();
  for (const item of spec.requestItems) {
    if (!ID_RE.test(item.id)) structural.push(`request id ${item.id || "blank"} is invalid`);
    if (requestIds.has(item.id)) structural.push(`duplicate request id ${item.id}`);
    requestIds.add(item.id);
    if (!String(item.text || "").trim()) structural.push(`request ${item.id} is empty`);
  }
  const seen = new Set<string>();
  for (const item of specItems(spec)) {
    if (!ID_RE.test(item.id)) structural.push(`spec id ${item.id || "blank"} is invalid`);
    if (seen.has(item.id)) structural.push(`duplicate spec id ${item.id}`);
    seen.add(item.id);
    for (const requestId of item.requestIds) {
      if (!requestIds.has(requestId)) structural.push(`${item.id} cites unknown request ${requestId}`);
    }
  }

  const vague = spec.acceptance
    .map((item) => ({ id: item.id, statement: item.statement, reasons: acceptanceIssues(item.statement) }))
    .filter((item) => item.reasons.length > 0);

  const items = specItems(spec);
  const requestItemsWithoutSpec = spec.requestItems.filter(
    (request) => !items.some((item) => itemMatchesRequest(item, request)),
  );
  const specItemsWithoutRequest = items
    .filter((item) => !spec.requestItems.some((request) => itemMatchesRequest(item, request)))
    .map((item) => ({ id: item.id, kind: item.kind, text: item.text.trim() }));

  return {
    ok:
      structural.length === 0 &&
      vague.length === 0 &&
      requestItemsWithoutSpec.length === 0 &&
      specItemsWithoutRequest.length === 0,
    structural,
    vague,
    requestItemsWithoutSpec: requestItemsWithoutSpec.map((item) => ({ id: item.id, text: item.text })),
    specItemsWithoutRequest,
  };
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function textList(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, limit)
    .map((item) => scrubText(String(item || "")).trim())
    .filter(Boolean)
    .map((item) => item.slice(0, 200));
}

function idList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => scrubText(String(item || "")).trim().toLowerCase()).filter(Boolean);
}

function makeId(prefix: string, index: number, raw: unknown): string {
  const given = scrubText(String(raw || "")).trim().toLowerCase();
  if (ID_RE.test(given)) return given;
  return `${prefix}_${index}`;
}

export function parseSpecPart1(input: unknown): SpecPart1 {
  const rec = asRecord(input) || {};
  const requests = Array.isArray(rec.requestItems) ? rec.requestItems.slice(0, 100) : [];
  const features = Array.isArray(rec.features) ? rec.features.slice(0, 100) : [];
  const acceptance = Array.isArray(rec.acceptance) ? rec.acceptance.slice(0, 200) : [];
  const screens = Array.isArray(rec.screens) ? rec.screens.slice(0, 30) : [];
  const architecture = asRecord(rec.architecture) || {};
  return {
    requestItems: requests.map((row, index) => {
      const item = asRecord(row) || {};
      return {
        id: makeId("req", index + 1, item.id),
        text: scrubText(String(item.text || "")).trim().slice(0, 2000),
      };
    }),
    features: features.map((row, index) => {
      const item = asRecord(row) || {};
      return {
        id: makeId("feat", index + 1, item.id),
        title: scrubText(String(item.title || "")).trim().slice(0, 200),
        summary: scrubText(String(item.summary || "")).trim().slice(0, 2000),
        requestIds: idList(item.requestIds),
      };
    }),
    architecture: {
      stack: textList(architecture.stack, 40),
      data: textList(architecture.data, 40),
      apis: textList(architecture.apis, 40),
      services: textList(architecture.services, 40),
    },
    acceptance: acceptance.map((row, index) => {
      const item = asRecord(row) || {};
      return {
        id: makeId("ac", index + 1, item.id),
        statement: scrubText(String(item.statement || "")).trim().slice(0, 2000),
        requestIds: idList(item.requestIds),
      };
    }),
    screens: screens.map((row, index) => {
      const item = asRecord(row) || {};
      return {
        id: makeId("screen", index + 1, item.id),
        name: scrubText(String(item.name || "")).trim().slice(0, 80),
        requestIds: idList(item.requestIds),
      };
    }),
  };
}

const SPEC_BUCKET = "spec1";
const SPIKE_BUCKET = "feasibility";

export function listSpecVersions(floorId: string): VersionRow<SpecPart1>[] {
  return readVersions<SpecPart1>(SPEC_BUCKET, floorId);
}

export function specAt(floorId: string, version: number): SpecPart1 | null {
  return versionAt<SpecPart1>(SPEC_BUCKET, floorId, version)?.record ?? null;
}

export function latestSpec(floorId: string): VersionRow<SpecPart1> | null {
  return latestVersion<SpecPart1>(SPEC_BUCKET, floorId);
}

export function saveSpecPart1(
  floorId: string,
  input: unknown,
  actor: unknown,
): { row: VersionRow<SpecPart1>; validation: SpecValidation } {
  if (!isVerifiedHumanActor(actor)) throw new HttpError(403, "verified human session required");
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertPhase3Flag(floor.id, "specStage");
  const spec = parseSpecPart1(input);
  const validation = validateSpecPart1(spec);
  if (validation.structural.length) {
    throw new HttpError(400, validation.structural[0] || "spec is incomplete");
  }
  const row = appendVersion(SPEC_BUCKET, floor.id, spec);
  recordPhase3Ledger({
    floorId: floor.id,
    kind: "note",
    actor: { type: "human", id: actor.id },
    evidence: [],
    evidenceNote: `Spec part 1 version ${row.version}`,
    stage: "spec1",
    data: {
      phase3: "spec1",
      version: row.version,
      vague: validation.vague.length,
      requestItemsWithoutSpec: validation.requestItemsWithoutSpec.length,
      specItemsWithoutRequest: validation.specItemsWithoutRequest.length,
    },
    source: "human",
  });
  return { row, validation };
}

const SOURCE_TYPES = new Set(["url", "file", "commit", "note"]);

export function parseSpike(input: unknown): FeasibilitySpike {
  const rec = asRecord(input) || {};
  const claims = Array.isArray(rec.claims) ? rec.claims.slice(0, 50) : [];
  const questions = Array.isArray(rec.questions) ? rec.questions.slice(0, 50) : [];
  return {
    claims: claims.map((row, index) => {
      const item = asRecord(row) || {};
      const source = asRecord(item.source) || {};
      const type = String(source.type || "note");
      return {
        id: makeId("claim", index + 1, item.id),
        text: scrubText(String(item.text || "")).trim().slice(0, 2000),
        source: {
          type: (SOURCE_TYPES.has(type) ? type : "note") as SpikeSource["type"],
          ref: scrubText(String(source.ref || "")).trim().slice(0, 500),
        },
      };
    }),
    questions: questions.map((row, index) => {
      const item = asRecord(row) || {};
      const answered = item.answered === true;
      const answer = scrubText(String(item.answer || "")).trim().slice(0, 2000);
      return {
        id: makeId("q", index + 1, item.id),
        text: scrubText(String(item.text || "")).trim().slice(0, 2000),
        answered,
        ...(answer ? { answer } : {}),
      };
    }),
  };
}

export function validateSpike(spike: FeasibilitySpike): SpikeReport {
  const structural: string[] = [];
  const missingSource: string[] = [];
  if (!spike.claims.length) structural.push("claims are required");
  for (const claim of spike.claims) {
    if (!String(claim.text || "").trim()) structural.push(`claim ${claim.id} is empty`);
    if (!claim.source || !String(claim.source.ref || "").trim()) missingSource.push(claim.id);
  }
  for (const question of spike.questions) {
    if (!String(question.text || "").trim()) structural.push(`question ${question.id} is empty`);
    if (typeof question.answered !== "boolean") structural.push(`question ${question.id} needs an answered flag`);
  }
  const unanswered = spike.questions
    .filter((question) => question.answered !== true)
    .map((question) => ({ id: question.id, text: question.text }));
  return {
    ok: structural.length === 0 && missingSource.length === 0,
    structural,
    missingSource,
    unanswered,
  };
}

export function listSpikes(floorId: string): VersionRow<FeasibilitySpike>[] {
  return readVersions<FeasibilitySpike>(SPIKE_BUCKET, floorId);
}

export function latestSpike(floorId: string): VersionRow<FeasibilitySpike> | null {
  return latestVersion<FeasibilitySpike>(SPIKE_BUCKET, floorId);
}

export function saveSpike(
  floorId: string,
  input: unknown,
  actor: unknown,
): { row: VersionRow<FeasibilitySpike>; report: SpikeReport } {
  if (!isVerifiedHumanActor(actor)) throw new HttpError(403, "verified human session required");
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertPhase3Flag(floor.id, "specStage");
  const spike = parseSpike(input);
  const report = validateSpike(spike);
  if (report.structural.length) throw new HttpError(400, report.structural[0] || "spike is incomplete");
  if (report.missingSource.length) throw new HttpError(400, "each claim needs a source reference");
  const row = appendVersion(SPIKE_BUCKET, floor.id, spike);
  recordPhase3Ledger({
    floorId: floor.id,
    kind: "claim",
    actor: { type: "human", id: actor.id },
    evidence: spike.claims.map((claim) => ({
      type: claim.source.type === "url" ? "url" as const : claim.source.type === "file" ? "file" as const : claim.source.type === "commit" ? "commit" as const : "log" as const,
      ref: claim.source.ref,
    })),
    evidenceNote: `Feasibility spike version ${row.version}`,
    stage: "feasibility",
    claim: `${spike.claims.length} claims, ${report.unanswered.length} unanswered`,
    data: {
      phase3: "feasibility",
      version: row.version,
      claims: spike.claims.length,
      unanswered: report.unanswered.length,
    },
    source: "human",
  });
  return { row, report };
}
