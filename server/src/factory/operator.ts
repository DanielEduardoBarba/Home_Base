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
import { loadProjects, RUNTIME_DIR, ensureRuntimeDirs } from "../config";
import { getCursorJob } from "../cursor_jobs";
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

type Store = {
  version: 1;
  stageEvidence: StageEvidence[];
  itemEvidence: ItemEvidence[];
  attestations: ItemAttestation[];
};

const STORE_PATH = () => join(RUNTIME_DIR, "factory_operator.json");

function emptyStore(): Store {
  return { version: 1, stageEvidence: [], itemEvidence: [], attestations: [] };
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    return {
      version: 1,
      stageEvidence: Array.isArray(raw.stageEvidence) ? raw.stageEvidence : [],
      itemEvidence: Array.isArray(raw.itemEvidence) ? raw.itemEvidence : [],
      attestations: Array.isArray(raw.attestations) ? raw.attestations : [],
    };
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
  const commitSha = requireSha(input.commitSha);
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
  return { evidence, floor: updated, warnings: floorRefWarnings(updated, { branch, repo }) };
}

export function registerItemsFromOperator(input: {
  floorId: string;
  stage: FloorStage;
  actor: Actor;
  items: Array<{ label: string; weight: number; id?: string; producerBotId?: string }>;
}): ProgressItem[] {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const producer = String(input.actor.id || "mcp").trim() || "mcp";
  return writeRegisteredItems({
    floorId: input.floorId,
    stage: input.stage,
    actor: input.actor,
    items: input.items.map((item) => ({
      ...item,
      producerBotId: item.producerBotId || producer,
    })),
  });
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
  const commitSha = requireSha(input.commitSha);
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
 * QA-attested verification. The verifier identity must differ from the
 * producer who submitted the evidence. MCP cannot attest as the producer.
 */
export function attestItem(input: {
  floorId: string;
  itemId: string;
  actor: Actor;
  verifierId: string;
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
  const evidence = itemEvidenceFor(floor.id, itemId).at(-1);
  if (!evidence) throw new HttpError(409, "item has no submitted evidence");
  const producerId = String(item.producerBotId || evidence.submittedBy.id || "").trim();
  const verifierId = String(input.verifierId || "").trim();
  if (!verifierId) throw new HttpError(400, "verifierId required");
  if (verifierId === producerId || verifierId === input.actor.id || verifierId === evidence.submittedBy.id) {
    throw new HttpError(403, "a producer cannot verify its own claim");
  }
  const verifier: Actor = {
    type: "bot",
    id: verifierId,
    role: "qa",
    label: "qa-attested",
  };
  const attestation: ItemAttestation = {
    floorId: floor.id,
    itemId,
    verifier,
    producerId,
    attestedAt: Date.now(),
    note: scrubText(String(input.note || "").trim()).slice(0, 1000),
  };
  const store = readStore();
  store.attestations.push(attestation);
  writeStore(store);

  const verified = verifyItemFromAttestation({
    floorId: floor.id,
    itemId,
    actor: verifier,
    evidence: [
      { type: "commit", ref: evidence.commitSha },
      { type: "log", ref: evidence.testName },
      { type: "url", ref: evidence.artifactLink },
    ],
    evidenceNote: `QA-attested ${itemId} by ${verifierId} (producer ${producerId})`,
  });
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
  const hasSpecPath = [...paths].some((p) => /spec/i.test(p)) || /docs\/factory\/spec\.md/.test(brief);
  if (mentionsSpec && !hasSpecPath) {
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

