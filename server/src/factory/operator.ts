/**
 * External-operator Factory Floor path.
 * A Floor in this mode is worked outside Home Base. Start and advance do not
 * launch Cursor jobs. The operator submits stage artifacts and item evidence.
 * Verification stays human-only unless the owner turns on Auditor or QA-attested.
 */
import { execFileSync } from "node:child_process";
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
import { appendTrace } from "../trace";
import { loadProjects, RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { getCursorJob } from "../cursor_jobs";
import { mcpDebugGrantActive } from "../mcp_debug_access";
import type { Actor, Floor, FloorStage } from "./floors";
import { getFloor, _replaceFloorRecord } from "./floors";
import { appendEntry } from "./ledger";
import {
  getProgress,
  verifyItemFromAttestation,
  writeRegisteredItems,
  type ProgressItem,
} from "./progress";
import { latestStageRun } from "./review_verdict";
import { scrubText } from "./scrub";
import type { FloorSettings } from "./settings";
import { getFloorAuditor, listFloorBots } from "./bots";
import { gitSpawnEnv } from "../git";

export type FloorVerifier = {
  floorId: string;
  tokenId: string;
  botId: string;
  role: "qa_tester" | "auditor";
  registeredBy: Actor;
  registeredAt: number;
};

export type StageEvidence = {
  floorId: string;
  stage: FloorStage;
  repo: string;
  branch: string;
  commitSha: string;
  testResults: string;
  notes: string;
  submittedBy: Actor;
  submittedAt: number;
};

export type ItemEvidence = {
  floorId: string;
  itemId: string;
  commitSha: string;
  testName: string;
  logExcerpt: string;
  artifactLink: string;
  submittedBy: Actor;
  submittedAt: number;
};

export type ItemAttestation = {
  floorId: string;
  itemId: string;
  verifier: Actor;
  producerId: string;
  attestedAt: number;
  note: string;
};

/** An authenticated MCP token that has driven this Floor as its operator. */
export type FloorOperator = {
  floorId: string;
  tokenId: string;
  recordedAt: number;
};

type Store = {
  version: 1;
  stageEvidence: StageEvidence[];
  itemEvidence: ItemEvidence[];
  attestations: ItemAttestation[];
  verifiers: FloorVerifier[];
  operators: FloorOperator[];
};

const STORE_PATH = () => join(RUNTIME_DIR, "factory_operator.json");

function emptyStore(): Store {
  return {
    version: 1,
    stageEvidence: [],
    itemEvidence: [],
    attestations: [],
    verifiers: [],
    operators: [],
  };
}

function corruptStore(): never {
  throw new HttpError(500, "evidence store is corrupt or unreadable");
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  let raw: Partial<Store>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
  } catch {
    corruptStore();
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) corruptStore();
  if (raw.stageEvidence != null && !Array.isArray(raw.stageEvidence)) corruptStore();
  if (raw.itemEvidence != null && !Array.isArray(raw.itemEvidence)) corruptStore();
  if (raw.attestations != null && !Array.isArray(raw.attestations)) corruptStore();
  if (raw.verifiers != null && !Array.isArray(raw.verifiers)) corruptStore();
  if (raw.operators != null && !Array.isArray(raw.operators)) corruptStore();
  return {
    version: 1,
    stageEvidence: Array.isArray(raw.stageEvidence) ? raw.stageEvidence : [],
    itemEvidence: Array.isArray(raw.itemEvidence) ? raw.itemEvidence : [],
    attestations: Array.isArray(raw.attestations) ? raw.attestations : [],
    verifiers: Array.isArray(raw.verifiers) ? raw.verifiers : [],
    operators: Array.isArray(raw.operators) ? raw.operators : [],
  };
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
}

export function _resetOperatorForTests(): void {
  writeStore(emptyStore());
}

export function isExternalOperator(floor: Pick<Floor, "settings"> | null | undefined): boolean {
  return (floor?.settings as FloorSettings | undefined)?.externalOperator === true;
}

export function qaAttestedVerifyEnabled(floor: Pick<Floor, "settings"> | null | undefined): boolean {
  return (floor?.settings as FloorSettings | undefined)?.qaAttestedVerify === true;
}

function touchFloor(floor: Floor, seq: number, hash: string): Floor {
  return _replaceFloorRecord({
    ...floor,
    ledgerHead: { seq, hash },
    updatedAt: Date.now(),
  });
}

function requireSha(raw: string): string {
  const sha = String(raw || "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    throw new HttpError(400, "commitSha must be a 7–40 character git SHA");
  }
  return sha;
}

/** Case, compatibility forms, and zero-width marks must not mint a new identity. */
export function normalizePrincipalId(raw: string): string {
  return String(raw || "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, "")
    .trim()
    .toLowerCase();
}

function anyNonZero(text: string, re: RegExp): boolean {
  for (const match of text.matchAll(re)) {
    if (Number(match[1]) !== 0) return true;
  }
  return false;
}

const FAILURES_AFTER = /\bfailures["']?\s*(?:[:=]|\s)\s*["']?(-?\d+(?:\.\d+)?)/gi;
const FAILURES_BEFORE = /(?:^|[^\w.])(\d+)[ \t]+failures\b(?!["']?\s*[:=])/gi;
const EXIT_CODE =
  /\bexit(?:ed)?(?:\s+with)?[\s_-]*(?:code|status)["']?\s*(?:[:=]|\s|of\s+|is\s+|was\s+)?\s*["']?(-?\d+)/gi;

const FAIL_WORD = "(?:fail|failed|failing|failure)";
// A lone zero: not 10, 0.5, 0/3, 0%, or 0-2.
const ZERO_END = String.raw`0(?![\w%]|[.,/:-]\d|\s*/\s*\d)`;
/** "failed: 0", "fail=0", '"failed": 0' */
const ZERO_AFTER_SEP = new RegExp(String.raw`(["']?)\b${FAIL_WORD}\1[ \t]*[:=][ \t]*(["']?)${ZERO_END}\2`, "gi");
/** "# fail 0" (TAP) and "fail 0" when the zero does not start the next count. */
const ZERO_AFTER_SPACE = new RegExp(
  String.raw`(?:#[ \t]*${FAIL_WORD}[ \t]+${ZERO_END}|\b${FAIL_WORD}[ \t]+${ZERO_END}(?=[ \t]*(?:$|[\r\n,;|)\]}])))`,
  "gi",
);
/** "0 failed". Skipped when the zero belongs to a label before it ("pass 0 failed"). */
const ZERO_BEFORE = new RegExp(
  String.raw`(^|[^\w.,/:=+#-]|[:,](?=[ \t]))(?<![:=][ \t]*)(?<!(?<!\d[ \t]+)\b(?:pass|passed|passing|ok|skip|skipped|total|todo|errors?|tests?|case|step|run|exit|code|status|${FAIL_WORD}|failures)[ \t]+)0[ \t]+${FAIL_WORD}\b(?!["']?[ \t]*[:=]|[ \t]+-?\d)`,
  "gi",
);
/** "Tests: 0 failed" is a summary label, so the zero counts failures. */
const ZERO_AFTER_SUMMARY = new RegExp(String.raw`\b((?:tests?|test suites|suites|results?|summary)[ \t]*:[ \t]*)0[ \t]+${FAIL_WORD}\b(?!["']?[ \t]*[:=]|[ \t]+-?\d)`, "gi");

function withoutZeroFailCounts(text: string): string {
  return text
    .replace(ZERO_AFTER_SEP, " ; ")
    .replace(ZERO_AFTER_SPACE, " ; ")
    .replace(ZERO_AFTER_SUMMARY, "$1; ")
    .replace(ZERO_BEFORE, "$1; ");
}

function evidenceMarkedFailed(text: string): boolean {
  const value = String(text || "");
  if (/\b(fail|failed|failing|failure|unsuccessful(?:ly)?)\b/i.test(withoutZeroFailCounts(value))) return true;
  if (/\bnot\s+ok\b/i.test(value)) return true;
  return (
    anyNonZero(value, FAILURES_AFTER) ||
    anyNonZero(value, FAILURES_BEFORE) ||
    anyNonZero(value, EXIT_CODE)
  );
}

function resolveRepoSha(floor: Floor, sha: string): string {
  const projectId = String(floor.workspaceProjectId || "").trim();
  const repo = projectId ? loadProjects().get(projectId)?.path : "";
  if (!repo) throw new HttpError(409, "floor has no workspace repo to check the commit");
  try {
    const full = execFileSync("git", ["rev-parse", "--verify", `${sha}^{commit}`], {
      cwd: repo,
      encoding: "utf8",
      timeout: 4000,
      env: gitSpawnEnv(),
    })
      .trim()
      .toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(full)) throw new Error("bad sha");
    return full;
  } catch {
    throw new HttpError(400, `commit ${sha} was not found in the floor repo`);
  }
}

function floorBotForVerifier(floorId: string, botId: string) {
  const id = String(botId || "").trim();
  const seat = listFloorBots(floorId).find((b) => b.id === id);
  if (seat) return seat;
  const auditor = getFloorAuditor(floorId);
  return auditor && auditor.id === id ? auditor : null;
}

function addOperator(store: Store, floorId: string, tokenId: string): boolean {
  const key = normalizePrincipalId(tokenId);
  if (!key) return false;
  if (store.operators.some((o) => o.floorId === floorId && normalizePrincipalId(o.tokenId) === key)) {
    return false;
  }
  store.operators.push({ floorId, tokenId: String(tokenId).trim(), recordedAt: Date.now() });
  return true;
}

/** Fail closed before an operator action when the store cannot be read. */
export function assertOperatorStoreReadable(): void {
  readStore();
}

/** Remember the authenticated MCP token that drove this Floor. */
export function recordFloorOperator(floorId: string, tokenId: string): void {
  const store = readStore();
  if (addOperator(store, floorId, tokenId)) writeStore(store);
}

function isFloorOperator(floorId: string, tokenId: string): boolean {
  const key = normalizePrincipalId(tokenId);
  if (!key) return false;
  const store = readStore();
  const same = (id: string | undefined) => normalizePrincipalId(String(id || "")) === key;
  return (
    store.operators.some((o) => o.floorId === floorId && same(o.tokenId)) ||
    tokenWorkedOnFloor(floorId, tokenId)
  );
}

/** True when this token produced items or submitted evidence on the Floor. Reads the stores. */
function tokenWorkedOnFloor(floorId: string, tokenId: string): boolean {
  const key = normalizePrincipalId(tokenId);
  if (!key) return false;
  const store = readStore();
  const same = (id: string | undefined) => normalizePrincipalId(String(id || "")) === key;
  return (
    store.stageEvidence.some((row) => row.floorId === floorId && same(row.submittedBy?.id)) ||
    store.itemEvidence.some((row) => row.floorId === floorId && same(row.submittedBy?.id)) ||
    getProgress(floorId).items.some(
      (item) => same(item.producerTokenId) || same(item.producerBotId),
    )
  );
}

/** Owner registers which MCP token may attest as this Floor's QA tester or Auditor. */
export function assertVerifierRegistrar(actor: Actor | undefined): void {
  if (actor?.type === "human" && String(actor.id || "").trim()) return;
  if (actor?.type === "system" && mcpDebugGrantActive("factory.verifier.register", String(actor.id || ""))) return;
  throw new HttpError(403, "only a human session can register a Floor verifier");
}

export function assertVerifierCandidate(floorId: string, tokenId: string): void {
  const tokenKey = normalizePrincipalId(tokenId);
  if (!tokenKey || tokenKey === "mcp" || tokenKey === "operator") {
    throw new HttpError(400, "verifier token must be a distinct QA or auditor principal");
  }
  if (tokenWorkedOnFloor(floorId, tokenId)) {
    throw new HttpError(
      403,
      "a token that produced items or submitted evidence on this Floor cannot be registered as QA or auditor",
    );
  }
  const store = readStore();
  if (store.operators.some((o) => o.floorId === floorId && normalizePrincipalId(o.tokenId) === tokenKey)) {
    throw new HttpError(403, "the operator token cannot be registered as QA or auditor");
  }
}

export function registerFloorVerifier(input: {
  floorId: string;
  tokenId: string;
  botId: string;
  actor: Actor;
}): FloorVerifier {
  assertVerifierRegistrar(input.actor);
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const tokenId = String(input.tokenId || "").trim();
  const tokenKey = normalizePrincipalId(tokenId);
  assertVerifierCandidate(floor.id, tokenId);
  const bot = floorBotForVerifier(floor.id, input.botId);
  const role = String(bot?.factoryRole || "");
  if (!bot || (role !== "qa_tester" && role !== "auditor")) {
    throw new HttpError(400, "verifier bot must be a QA tester or the Auditor on this Floor");
  }
  const row: FloorVerifier = {
    floorId: floor.id,
    tokenId,
    botId: bot.id,
    role: role as "qa_tester" | "auditor",
    registeredBy: input.actor,
    registeredAt: Date.now(),
  };
  const store = readStore();
  store.verifiers = store.verifiers.filter(
    (v) => !(v.floorId === floor.id && normalizePrincipalId(v.tokenId) === tokenKey),
  );
  store.verifiers.push(row);
  writeStore(store);
  const projectId = String(floor.workspaceProjectId || floor.id);
  const entry = appendEntry({
    floorId: floor.id,
    kind: "verifier_registered",
    actor: input.actor,
    evidence: [],
    evidenceNote: `Verifier registered: ${bot.name || bot.id} (${tokenId})`,
    stage: floor.stage,
    data: {
      who: input.actor.id,
      tokenId,
      verifierId: tokenId,
      verifierName: bot.name || bot.id,
      botId: bot.id,
      role: row.role,
      project: projectId,
      when: row.registeredAt,
    },
    source: input.actor.type === "bot" ? "bot" : "human",
  });
  _replaceFloorRecord({
    ...floor,
    ledgerHead: { seq: entry.seq, hash: entry.hash },
    updatedAt: Date.now(),
  });
  return row;
}

function registeredVerifier(floorId: string, principalId: string): FloorVerifier | null {
  const key = normalizePrincipalId(principalId);
  if (!key) return null;
  return (
    readStore().verifiers.find(
      (v) => v.floorId === floorId && normalizePrincipalId(v.tokenId) === key,
    ) || null
  );
}

export function latestStageEvidence(floor: Floor): StageEvidence | null {
  const rows = readStore().stageEvidence.filter(
    (row) => row.floorId === floor.id && row.stage === floor.stage,
  );
  return rows.at(-1) ?? null;
}

export function hasStageEvidence(floor: Floor): boolean {
  return latestStageEvidence(floor) != null;
}

export function stageEvidenceFor(floorId: string): StageEvidence[] {
  return readStore().stageEvidence.filter((row) => row.floorId === floorId);
}

export function itemEvidenceFor(floorId: string, itemId?: string): ItemEvidence[] {
  return readStore().itemEvidence.filter(
    (row) => row.floorId === floorId && (!itemId || row.itemId === itemId),
  );
}

export function submitStageEvidence(input: {
  floorId: string;
  actor: Actor;
  repo: string;
  branch: string;
  commitSha: string;
  testResults: string;
  notes?: string;
}): { evidence: StageEvidence; floor: Floor; warnings: string[] } {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (floor.status !== "active") throw new HttpError(409, "floor is archived");
  if (!isExternalOperator(floor)) {
    throw new HttpError(409, "stage evidence is only accepted in external operator mode");
  }
  const repo = scrubText(String(input.repo || "").trim());
  const branch = scrubText(String(input.branch || "").trim());
  const testResults = scrubText(String(input.testResults || "").trim());
  const notes = scrubText(String(input.notes || "").trim());
  if (!repo) throw new HttpError(400, "repo required");
  if (!branch) throw new HttpError(400, "branch required");
  if (!testResults) throw new HttpError(400, "testResults required");
  if (evidenceMarkedFailed(testResults)) {
    throw new HttpError(400, "stage evidence marked failed cannot be submitted");
  }
  const commitSha = resolveRepoSha(floor, requireSha(input.commitSha));
  const evidence: StageEvidence = {
    floorId: floor.id,
    stage: floor.stage,
    repo,
    branch,
    commitSha,
    testResults: testResults.slice(0, 4000),
    notes: notes.slice(0, 4000),
    submittedBy: input.actor,
    submittedAt: Date.now(),
  };
  const store = readStore();
  store.stageEvidence.push(evidence);
  if (input.actor.type === "system") addOperator(store, floor.id, input.actor.id);
  writeStore(store);
  const entry = appendEntry({
    floorId: floor.id,
    kind: "note",
    actor: input.actor,
    evidence: [
      { type: "commit", ref: commitSha },
      { type: "file", ref: repo },
    ],
    evidenceNote: `External stage evidence for ${floor.stage}: ${branch} @ ${commitSha}`,
    stage: floor.stage,
    data: {
      action: "stage_evidence",
      repo,
      branch,
      commitSha,
      producerId: input.actor.id,
      via: "operator",
    },
    source: input.actor.type === "bot" ? "bot" : "human",
  });
  const updated = touchFloor(floor, entry.seq, entry.hash);
  if (floor.stage === "spec1") {
    const { pinOwnerApprovalSpecCommit } = require("./owner_approval") as typeof import("./owner_approval");
    pinOwnerApprovalSpecCommit(floor.id, commitSha);
  }
  return { evidence, floor: updated, warnings: floorRefWarnings(updated, { branch, repo }) };
}

export function registerItemsFromOperator(input: {
  floorId: string;
  stage: FloorStage;
  /** The authenticated producer. Item fields never override it. */
  actor: Actor;
  items: Array<{ label: string; weight: number; id?: string }>;
}): ProgressItem[] {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const producer = String(input.actor.id || "").trim();
  if (!normalizePrincipalId(producer)) {
    throw new HttpError(403, "authenticated producer principal required");
  }
  assertOperatorStoreReadable();
  const items = writeRegisteredItems(
    {
      floorId: floor.id,
      stage: input.stage,
      actor: input.actor,
      items: input.items.map((item) => ({
        ...(item.id ? { id: item.id } : {}),
        label: item.label,
        weight: item.weight,
        producerBotId: producer,
      })),
    },
    { producerTokenId: producer },
  );
  recordFloorOperator(floor.id, producer);
  return items;
}

export function submitItemEvidence(input: {
  floorId: string;
  itemId: string;
  actor: Actor;
  commitSha: string;
  testName: string;
  logExcerpt: string;
  artifactLink: string;
}): { evidence: ItemEvidence; item: ProgressItem; floor: Floor } {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const itemId = String(input.itemId || "").trim();
  const item = getProgress(floor.id).items.find((row) => row.id === itemId);
  if (!item) throw new HttpError(404, "progress item not found");
  const testName = scrubText(String(input.testName || "").trim());
  const logExcerpt = scrubText(String(input.logExcerpt || "").trim());
  const artifactLink = scrubText(String(input.artifactLink || "").trim());
  if (!testName) throw new HttpError(400, "testName required");
  if (!logExcerpt) throw new HttpError(400, "logExcerpt required");
  if (!artifactLink) throw new HttpError(400, "artifactLink required");
  if (evidenceMarkedFailed(logExcerpt) || evidenceMarkedFailed(testName)) {
    throw new HttpError(400, "item evidence marked failed cannot be submitted");
  }
  const commitSha = resolveRepoSha(floor, requireSha(input.commitSha));
  const evidence: ItemEvidence = {
    floorId: floor.id,
    itemId,
    commitSha,
    testName: testName.slice(0, 200),
    logExcerpt: logExcerpt.slice(0, 4000),
    artifactLink: artifactLink.slice(0, 500),
    submittedBy: input.actor,
    submittedAt: Date.now(),
  };
  const store = readStore();
  store.itemEvidence.push(evidence);
  if (input.actor.type === "system") addOperator(store, floor.id, input.actor.id);
  writeStore(store);
  const entry = appendEntry({
    floorId: floor.id,
    kind: "note",
    actor: input.actor,
    evidence: [
      { type: "commit", ref: commitSha },
      { type: "log", ref: testName },
      { type: "url", ref: artifactLink },
    ],
    evidenceNote: `Evidence for ${itemId}: ${testName} @ ${commitSha}`,
    stage: item.stage,
    data: {
      action: "item_evidence",
      itemId,
      commitSha,
      testName,
      producerId: input.actor.id,
      verified: false,
      via: "operator",
    },
    source: input.actor.type === "bot" ? "bot" : "human",
  });
  return { evidence, item, floor: touchFloor(floor, entry.seq, entry.hash) };
}

/**
 * QA-attested verification. The verifier is the authenticated MCP principal,
 * and only when the owner registered that token as this Floor's QA tester or
 * Auditor. A caller-supplied verifierId is ignored. The operator cannot attest.
 */
export function attestItem(input: {
  floorId: string;
  itemId: string;
  actor: Actor;
  principalId: string;
  note?: string;
}): { item: ProgressItem; attestation: ItemAttestation; floor: Floor } {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  if (!qaAttestedVerifyEnabled(floor)) {
    throw new HttpError(403, "verification is human-only unless QA-attested is on");
  }
  const itemId = String(input.itemId || "").trim();
  const progress = getProgress(floor.id);
  const item = progress.items.find((row) => row.id === itemId);
  if (!item) throw new HttpError(404, "progress item not found");
  const evidenceRows = itemEvidenceFor(floor.id, itemId);
  const evidence = evidenceRows.at(-1);
  if (!evidence) throw new HttpError(409, "item has no submitted evidence");
  if (evidenceMarkedFailed(evidence.logExcerpt) || evidenceMarkedFailed(evidence.testName)) {
    throw new HttpError(409, "failing evidence cannot be verified");
  }
  const producerId = String(
    item.producerTokenId || item.producerBotId || evidence.submittedBy.id || "",
  ).trim();
  const principal = normalizePrincipalId(input.principalId);
  if (!principal) throw new HttpError(403, "authenticated verifier principal required");
  const claimKeys = new Set(
    [item.producerTokenId, item.producerBotId, ...evidenceRows.map((row) => row.submittedBy?.id)]
      .map((id) => normalizePrincipalId(String(id || "")))
      .filter(Boolean),
  );
  if (claimKeys.has(principal)) {
    throw new HttpError(403, "a producer cannot verify its own claim");
  }
  if (claimKeys.has("mcp") || claimKeys.has("operator")) {
    throw new HttpError(403, "producer identity is unknown; verification stays human-only");
  }
  const operatorKeys = new Set(["mcp", "operator", input.actor.id].map(normalizePrincipalId));
  if (operatorKeys.has(principal) || isFloorOperator(floor.id, input.principalId)) {
    throw new HttpError(403, "the operator principal cannot verify its own claim");
  }
  const registered = registeredVerifier(floor.id, input.principalId);
  if (!registered) {
    throw new HttpError(403, "verifier principal is not registered as QA or auditor on this Floor");
  }
  const bot = floorBotForVerifier(floor.id, registered.botId);
  if (!bot || (bot.factoryRole !== "qa_tester" && bot.factoryRole !== "auditor")) {
    throw new HttpError(403, "registered verifier is not a QA tester or Auditor on this Floor");
  }
  if (claimKeys.has(normalizePrincipalId(bot.id))) {
    throw new HttpError(403, "a producer cannot verify its own claim");
  }
  const verifier: Actor = {
    type: "bot",
    id: bot.id,
    role: "qa",
    label: registered.role === "auditor" ? "auditor-attested" : "qa-attested",
  };
  const isThis = (row: ItemAttestation) =>
    row.floorId === floor.id && row.itemId === itemId && row.verifier.id === bot.id;
  const existing = readStore().attestations.find(isThis);
  if (item.status === "verified" && existing) {
    return { item, attestation: existing, floor };
  }
  if (item.status === "verified") {
    throw new HttpError(409, "item is already verified");
  }

  // Persist the attestation first so a failed write leaves the item unverified.
  const attestation: ItemAttestation = {
    floorId: floor.id,
    itemId,
    verifier,
    producerId,
    attestedAt: Date.now(),
    note: scrubText(String(input.note || "").trim()).slice(0, 1000),
  };
  const store = readStore();
  const previous = store.attestations;
  store.attestations = [...previous.filter((row) => !isThis(row)), attestation];
  writeStore(store);
  let verified: ProgressItem;
  try {
    verified = verifyItemFromAttestation({
      floorId: floor.id,
      itemId,
      actor: verifier,
      evidence: [
        { type: "commit", ref: evidence.commitSha },
        { type: "log", ref: evidence.testName },
        { type: "url", ref: evidence.artifactLink },
      ],
      evidenceNote: `QA-attested ${itemId} by ${bot.id} (producer ${producerId})`,
    });
  } catch (err) {
    const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
    try {
      const now = getProgress(floor.id).items.find((row) => row.id === itemId);
      if (now?.status !== "verified") {
        const rollback = readStore();
        rollback.attestations = previous;
        writeStore(rollback);
      }
    } catch (rollbackErr) {
      const detail = scrubText(
        `verification of ${itemId} failed: ${message(err)}; attestation rollback also failed: ${message(rollbackErr)}`,
      );
      logError(`factory ${floor.id}: ${detail}`, "factory");
      appendTrace("error", `factory ${floor.id}: ${detail}`, "factory");
      throw new HttpError(500, detail);
    }
    throw err;
  }
  const current = getFloor(floor.id) || floor;
  return { item: verified, attestation, floor: current };
}

export type JobRecordStatus =
  | { status: "none" }
  | { status: "present"; jobId: string; jobStatus: string }
  | { status: "missing"; jobId: string; error: string };

export function stageJobRecord(floor: Floor): JobRecordStatus {
  const run = latestStageRun(floor);
  if (!run) return { status: "none" };
  const job = getCursorJob(run.jobId);
  if (!job) {
    return {
      status: "missing",
      jobId: run.jobId,
      error: `start-job record ${run.jobId} not found`,
    };
  }
  return { status: "present", jobId: run.jobId, jobStatus: job.status };
}

export function stageReadyToLeave(floor: Floor): { ok: true } | { ok: false; reason: string; jobId?: string } {
  if (isExternalOperator(floor)) {
    if (!hasStageEvidence(floor)) {
      return { ok: false, reason: "external operator mode requires submitted stage evidence before advance" };
    }
    return { ok: true };
  }
  const record = stageJobRecord(floor);
  if (record.status === "none") {
    return { ok: false, reason: "job mode requires a finished run before advance" };
  }
  if (record.status === "missing") {
    return { ok: false, reason: record.error, jobId: record.jobId };
  }
  if (record.jobStatus !== "done") {
    return { ok: false, reason: `job mode requires a finished run before advance (job ${record.jobId} is ${record.jobStatus})`, jobId: record.jobId };
  }
  return { ok: true };
}

const BRANCH_RE = /\b((?:feature|feat|fix|hotfix|bugfix)\/[A-Za-z0-9._/-]+)\b/g;
const PATH_RE = /\b((?:docs|src|web|server|app)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)\b/g;

function gitBranches(repoPath: string): Set<string> {
  const out = new Set<string>();
  try {
    const text = execFileSync("git", ["branch", "-a", "--format=%(refname:short)"], {
      cwd: repoPath,
      encoding: "utf8",
      timeout: 4000,
      env: gitSpawnEnv(),
    });
    for (const line of text.split("\n")) {
      const name = line.trim().replace(/^origin\//, "");
      if (name) out.add(name);
    }
  } catch {
    /* warnings only */
  }
  try {
    const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: repoPath,
      encoding: "utf8",
      timeout: 4000,
      env: gitSpawnEnv(),
    }).trim();
    if (head) out.add(head);
  } catch {
    /* ignore */
  }
  return out;
}

export function floorRefWarnings(
  floor: Floor,
  extra?: { branch?: string; repo?: string },
): string[] {
  const warnings: string[] = [];
  const brief = String(floor.idea || "");
  const projectId = String(floor.workspaceProjectId || "").trim();
  const project = projectId ? loadProjects().get(projectId) : undefined;
  const repoPath = project?.path || "";
  const branches = new Set<string>();
  for (const match of brief.matchAll(BRANCH_RE)) branches.add(match[1]!);
  if (extra?.branch) branches.add(extra.branch);
  const paths = new Set<string>();
  for (const match of brief.matchAll(PATH_RE)) paths.add(match[1]!);

  if (repoPath) {
    const known = gitBranches(repoPath);
    for (const branch of branches) {
      if (known.size && !known.has(branch) && !known.has(`origin/${branch}`)) {
        const hint = [...known].filter((b) => b.includes(branch.split("/")[1] || branch)).slice(0, 3);
        warnings.push(
          `brief or evidence names branch ${branch}, which is not in the workspace` +
            (hint.length ? ` (found ${hint.join(", ")})` : ""),
        );
      }
    }
    for (const rel of paths) {
      if (!existsSync(join(repoPath, rel))) {
        warnings.push(`referenced path ${rel} is missing from the workspace`);
      }
    }
  } else if (branches.size || paths.size) {
    warnings.push("floor has no workspace project, so branch and path references were not checked");
  }

  const mentionsSpec = /spec/i.test(brief) || floor.stage === "spec1" || floor.stage === "spec2";
  const specCandidates = new Set<string>(["docs/factory/spec.md"]);
  for (const rel of paths) {
    if (/spec/i.test(rel)) specCandidates.add(rel);
  }
  const specOnDisk = Boolean(repoPath) && [...specCandidates].some((rel) => existsSync(join(repoPath, rel)));
  if (mentionsSpec && !specOnDisk) {
    warnings.push("spec file path is missing from the brief (expected docs/factory/spec.md)");
  }
  if (extra?.repo && projectId && extra.repo !== projectId && extra.repo !== project?.path) {
    warnings.push(`submitted repo ${extra.repo} does not match the Floor workspace ${projectId}`);
  }
  return warnings;
}

export function operatorSnapshot(floorId: string) {
  return {
    stageEvidence: stageEvidenceFor(floorId),
    itemEvidence: itemEvidenceFor(floorId),
    attestations: readStore().attestations.filter((row) => row.floorId === floorId),
  };
}

/** Used by state reads so a missing job is visible even when work looks idle. */
export function missingJobNote(floor: Floor): string | null {
  const record = stageJobRecord(floor);
  return record.status === "missing" ? record.error : null;
}

