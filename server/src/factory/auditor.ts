/**
 * Floor Auditor. Reads the ask, the claim, and raw evidence.
 * A producer summary is never evidence. A claim with no raw evidence
 * is unverified, never a match.
 *
 * Dev and QA steps are checked. Other steps are recorded only.
 * A gap asks the producing bot to fix and retry, at most twice.
 * The next gap escalates: the item is marked, the Floor ledger records
 * an escalation, and the mailer may deliver it when it is configured.
 */
import { spawnSync } from "node:child_process";
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeSync, closeSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../auth";
import { loadVaultKeyOrNull } from "../secrets_vault";
import { RUNTIME_DIR, ensureRuntimeDirs, loadProjects } from "../config";
import type { EvidenceRef } from "./ledger";
import { appendEntry } from "./ledger";
import { getFloor, scrubFloor, _replaceFloorRecord, type Floor, type FloorStage } from "./floors";
import { getFloorAuditor } from "./bots";
import { isVerifiedFactoryBot, type VerifiedFactoryBot } from "./bot_actor";
import { appendClaim, exactCommitSha, readClaims, type ClaimRecord, type ClaimVerdict } from "./claims";
import { markItemEscalated, writeRegisteredItems, type ProgressItem } from "./progress";
import type { FloorSettings } from "./settings";
import { capText, scrubText } from "./scrub";
import { openHighBlocks, reviewBuildLoop } from "./code_quality";

/** Fix-and-retry notices after a gap. The next gap escalates. */
export const GAP_RETRY_LIMIT = 2;

const DEV_STEPS = new Set(["dev", "build"]);
const QA_STEPS = new Set(["qa"]);
const CODE_QUALITY_STEPS = new Set(["code_quality"]);

/** A one-character token such as "x" is not a feature. */
export const MIN_FEATURE_LENGTH = 8;

/** Words too common to tie a feature description to a plan criterion. */
const TIE_STOP = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "user", "must", "shall",
  "when", "then", "than", "each", "only", "have", "does", "will", "your", "their",
  "they", "them", "are", "was", "were", "been", "being", "can", "not", "screen",
]);

function normalizeLoose(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

function tieWords(text: string): string[] {
  const split = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return normalizeLoose(split)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !TIE_STOP.has(word));
}

/**
 * How many of the criterion's content words the feature must contain.
 * At least half, and never fewer than 2. One shared word is not a tie.
 */
export function requiredCriterionWords(criterionWordCount: number): number {
  return Math.max(2, Math.ceil(criterionWordCount / 2));
}

/**
 * A feature is tied to a plan criterion when at least half of the criterion's
 * content words (minimum 2) appear in the feature. Case and whitespace do not
 * matter, and the rest of the wording may differ. A 1-character token, or a
 * feature that shares only one word, is not tied.
 */
export function featureTiedToCriterion(feature: string, criterion: string): boolean {
  const criterionWords = tieWords(criterion);
  const required = requiredCriterionWords(criterionWords.length);
  if (normalizeLoose(feature).length < MIN_FEATURE_LENGTH || criterionWords.length < required) return false;
  const have = new Set(tieWords(feature));
  const shared = criterionWords.filter((word) => have.has(word)).length;
  return shared >= required;
}

const repoForTests = new Map<string, string>();

/** Point one Floor at a git checkout for claim checks. Pass null to clear. */
export function _setAuditorRepoForTests(floorId: string | null, repo: string | null): void {
  if (!floorId) {
    repoForTests.clear();
    return;
  }
  if (!repo) repoForTests.delete(floorId);
  else repoForTests.set(floorId, repo);
}

export type DevCheck = {
  diff: string;
  buildOk: boolean;
  outOfScope: string[];
  /** Feature description compared with the claim. Defaults to the claim. */
  feature?: string;
};

export type QaCriterion = {
  criterion: string;
  test?: string;
  ran?: boolean;
  reported?: string;
  raw?: string;
};

export type AuditClaimInput = {
  floorId: string;
  step: string;
  ask: string;
  claim: string;
  evidence?: EvidenceRef[];
  producerBotId?: string;
  /** Verified Auditor. recordAuditorClaim sets this from the run credential. */
  auditorBotId?: string;
  itemId?: string;
  dev?: DevCheck;
  qa?: { criteria?: QaCriterion[] };
  /**
   * Accepted and ignored. The producer's own summary is not evidence.
   */
  summary?: string;
  producerSummary?: string;
  /**
   * Server-supplied commit. Appended to the stored evidenceRef after the
   * Auditor's refs. Omitted from the verdict: auditClaim still judges the
   * raw evidence.
   */
  commitSha?: string;
};

const FAILURE_MARKERS = /fail|not shown|missing/i;

/**
 * A match has to show this commit: one evidence ref of type commit whose ref
 * is exactly the server-validated commit. Failure words in the evidence text
 * (fail, not shown, missing) contradict a pass.
 */
function evidenceContradicts(evidence: EvidenceRef[] | undefined): boolean {
  if (!Array.isArray(evidence)) return false;
  for (const ev of evidence) {
    if (FAILURE_MARKERS.test(String(ev?.ref ?? ""))) return true;
  }
  return false;
}

function evidenceHasCommit(evidence: EvidenceRef[] | undefined, commit: string): boolean {
  if (!commit || !Array.isArray(evidence)) return false;
  return evidence.some((ev) => ev?.type === "commit" && String(ev?.ref ?? "") === commit);
}

export type AuditResult = {
  skipped: boolean;
  reason?: string;
  record?: ClaimRecord;
  escalated: boolean;
  notice?: string;
};

type GapSender = (input: { botId: string; prompt: string }) => Promise<void> | void;

let gapSenderForTests: GapSender | null = null;

/** Test hook. Production sends through the producing bot's floor chat. */
export function _setGapSenderForTests(fn: GapSender | null): void {
  gapSenderForTests = fn;
}

function rawEvidenceRef(evidence: EvidenceRef[] | undefined): string {
  if (!Array.isArray(evidence)) return "";
  const parts: string[] = [];
  for (const ev of evidence) {
    const ref = String(ev?.ref || "").trim();
    if (!ref) continue;
    parts.push(ref);
  }
  return parts.join(" ");
}

function judge(input: AuditClaimInput, evidenceRef: string): { verdict: ClaimVerdict; evidenceShows: string } {
  if (!evidenceRef) return { verdict: "unverified", evidenceShows: "" };
  const step = String(input.step || "").trim().toLowerCase();
  if (DEV_STEPS.has(step)) return judgeDev(input, evidenceRef);
  if (QA_STEPS.has(step)) return judgeQa(input);
  if (CODE_QUALITY_STEPS.has(step)) return judgeCodeQuality(input);
  return { verdict: "unverified", evidenceShows: "" };
}

function judgeDev(input: AuditClaimInput, _evidenceRef: string): { verdict: ClaimVerdict; evidenceShows: string } {
  const dev = input.dev;
  if (
    !dev ||
    typeof dev.diff !== "string" ||
    typeof dev.buildOk !== "boolean" ||
    !Array.isArray(dev.outOfScope)
  ) {
    return { verdict: "unverified", evidenceShows: "" };
  }
  const feature = String(dev.feature || input.claim || "").trim();
  if (!feature) return { verdict: "unverified", evidenceShows: "" };
  const inDiff = dev.diff.includes(feature);
  const builds = dev.buildOk === true;
  const evidenceShows = [
    inDiff ? "feature is in the diff" : "feature is not in the diff",
    builds ? "build succeeded" : "build did not succeed",
  ].join("; ");
  if (inDiff && builds) return { verdict: "match", evidenceShows };
  return { verdict: "gap", evidenceShows };
}

function floorRepo(floor: Floor): string | null {
  const hooked = repoForTests.get(floor.id);
  if (hooked) return hooked;
  const projectId = String(floor.workspaceProjectId || "").trim();
  if (!projectId) return null;
  try {
    const project = loadProjects().get(projectId);
    const path = String(project?.path || "").trim();
    return path || null;
  } catch {
    return null;
  }
}

function gitRead(repo: string, args: string[]): string | null {
  const result = spawnSync(
    "git",
    ["-C", repo, "-c", "core.fsmonitor=", "-c", "commit.gpgsign=false", ...args],
    {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    },
  );
  if (result.status !== 0) return null;
  return result.stdout ?? "";
}

/**
 * Read-only view of one commit. Null when the repo or the commit cannot be read.
 * The patch text and the paths git actually changed. Caller diff text is not used.
 */
function readCommitWork(repo: string, sha: string): { patch: string; paths: string[] } | null {
  if (gitRead(repo, ["cat-file", "-t", sha])?.trim() !== "commit") return null;
  const names = gitRead(repo, ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", sha]);
  const patch = gitRead(repo, ["show", "--format=", "--unified=3", sha]);
  if (names == null || patch == null) return null;
  const paths = names
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return { patch, paths };
}

/**
 * Added lines from `git show`, with comment text removed.
 * A full-line comment (slash-slash, hash, or a block-comment marker) is dropped.
 * A trailing slash-slash comment on a code line is dropped. An inline block
 * comment on one line is removed. Words that survive are code. Comment-only
 * prose is not evidence.
 */
function addedCodeLines(patch: string): string {
  const kept: string[] = [];
  for (const line of patch.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    let body = line.slice(1).replace(/\/\*[\s\S]*?\*\//g, " ");
    const slash = body.indexOf("//");
    if (slash >= 0) body = body.slice(0, slash);
    const trimmed = body.trim();
    if (!trimmed) continue;
    if (/^(#|\/\*|\*|\*\/)/.test(trimmed)) continue;
    kept.push(trimmed);
  }
  return kept.join("\n");
}

/**
 * Paths a commit must not change. Same set the scope guard treats as protected:
 * git metadata, env files, lockfiles, workflow files, and hook directories.
 * This does not read the caller's outOfScope list.
 */
function protectedCommitPath(path: string): boolean {
  return (
    /(^|\/)\.git(\/|$)/.test(path) ||
    /(^|\/)\.env(\..*)?$/.test(path) ||
    /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum)$/.test(path) ||
    /(^|\/)\.github\/workflows\//.test(path) ||
    /(^|\/)\.husky\//.test(path)
  );
}

function commitTouches(paths: string[], listed: string): boolean {
  const name = listed.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!name) return false;
  return paths.some((path) => path === name || path.startsWith(`${name}/`));
}

type CommitAssessment = { verdict: ClaimVerdict; evidenceShows: string };

/**
 * Scope and feature proof come from the commit git shows.
 * A protected path, or a caller-listed path the commit actually changed, is a gap.
 * A caller-listed path the commit did not change is unverified.
 * Evidence text names those paths. It does not repeat the caller's diff.
 */
function assessDevCommit(floor: Floor, commitSha: string, input: AuditClaimInput): CommitAssessment {
  const claim = String(input.claim || "").trim();
  const feature = String(input.dev?.feature || claim).trim();
  const repo = floorRepo(floor);
  const work = repo ? readCommitWork(repo, commitSha) : null;
  if (!repo || !work) return { verdict: "unverified", evidenceShows: "commit could not be read" };
  const changed = work.paths.length ? work.paths.join(", ") : "no files";
  const callerListed = (input.dev?.outOfScope || []).map((p) => String(p || "").trim()).filter(Boolean);
  const protectedHits = work.paths.filter(protectedCommitPath);
  const listedHits = callerListed.filter((listed) => commitTouches(work.paths, listed));
  const scopeHits = [...new Set([...protectedHits, ...listedHits])];
  if (scopeHits.length > 0) {
    return { verdict: "gap", evidenceShows: `commit changed out of scope: ${scopeHits.join(", ")}` };
  }
  const listedMissing = callerListed.filter((listed) => !commitTouches(work.paths, listed));
  if (listedMissing.length > 0) {
    return { verdict: "unverified", evidenceShows: `commit does not change ${listedMissing.join(", ")}` };
  }
  const criterionWords = tieWords(claim);
  const required = requiredCriterionWords(criterionWords.length);
  if (!featureTiedToCriterion(feature, claim) || work.paths.length === 0 || input.dev?.buildOk !== true) {
    return { verdict: "unverified", evidenceShows: `commit changed ${changed}` };
  }
  const evidenceText = `${work.paths.join("\n")}\n${addedCodeLines(work.patch)}`;
  const present = new Set(tieWords(evidenceText));
  const covered = criterionWords.filter((word) => present.has(word)).length;
  if (covered < required) return { verdict: "unverified", evidenceShows: `commit changed ${changed}` };
  for (const path of work.paths) {
    if (gitRead(repo, ["cat-file", "-e", `${commitSha}:${path}`]) == null) {
      return { verdict: "unverified", evidenceShows: "commit could not be read" };
    }
  }
  return { verdict: "match", evidenceShows: `commit changed ${changed}` };
}

export type StoredQaRun = { test: string; raw: string; commit?: string };

/**
 * QA run store: `<HOMEBASE_HOME>/.runtime/factory/qa_runs/<floorId>.jsonl`
 * (production: `/var/lib/homebased/.runtime/factory/qa_runs/`), files mode 0600,
 * directory 0700. The only writer is `recordStoredQaRun` in this homebased
 * process. There is no HTTP route and no homebase_* tool that appends a row.
 * A worker commit is not read as a QA result. homebased runs as root in
 * production and `.runtime` is 0700, so a seat-user worker cannot create
 * these files. Each row is HMAC-SHA256 with a key derived from the vault key
 * (HKDF-SHA256, info `hb-qa-run-mac-v1`). The raw vault key never signs.
 * Neither key is stored in the row. Unsigned, retampered, wrong-key, or
 * raw-vault-key rows are ignored. With no vault key, nothing is signed and
 * nothing verifies.
 */
const QA_RUNS_DIR = () => join(RUNTIME_DIR, "factory", "qa_runs");
const QA_MAC_INFO = "hb-qa-run-mac-v1";

/** 32-byte HMAC key. Null when the vault key is missing or unusable. Never the raw vault key. */
function qaMacKey(): Buffer | null {
  const vault = loadVaultKeyOrNull();
  if (!vault) return null;
  return Buffer.from(hkdfSync("sha256", vault, Buffer.alloc(0), QA_MAC_INFO, 32));
}

function qaRunMacBody(row: { test: string; raw: string; commit?: string }): string {
  return `homebase-qa-run-v1\n${JSON.stringify({
    test: row.test,
    raw: row.raw,
    commit: row.commit || "",
  })}`;
}

/** Hex HMAC of the derived key, or null when the vault has no usable key. The key is not logged. */
function qaRunMac(row: { test: string; raw: string; commit?: string }): string | null {
  const key = qaMacKey();
  if (!key) return null;
  return createHmac("sha256", key).update(qaRunMacBody(row)).digest("hex");
}

/** Test-only. Signs with the given key, not the vault. */
export function _qaRunMacForTests(row: { test: string; raw: string; commit?: string }, key: Buffer): string {
  return createHmac("sha256", key).update(qaRunMacBody(row)).digest("hex");
}

function qaRunMacMatches(row: { test: string; raw: string; commit?: string }, mac: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(mac)) return false;
  const expect = qaRunMac(row);
  if (!expect) return false;
  const left = Buffer.from(expect, "hex");
  const right = Buffer.from(mac, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function qaRunsPath(floorId: string): string | null {
  const id = String(floorId || "").trim();
  if (!/^fl_[a-f0-9]+$/.test(id)) return null;
  return join(QA_RUNS_DIR(), `${id}.jsonl`);
}

/** Append one server-owned QA result. The claim body cannot write this. */
export function recordStoredQaRun(floorId: string, result: StoredQaRun): void {
  const path = qaRunsPath(floorId);
  const test = String(result.test || "").trim();
  const raw = String(result.raw ?? "");
  if (!path || !test || !raw) throw new HttpError(400, "qa run test and raw are required");
  ensureRuntimeDirs();
  const dir = QA_RUNS_DIR();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
  const commit = String(result.commit || "").trim();
  const body = { test, raw, ...(commit ? { commit } : {}) };
  const mac = qaRunMac(body);
  if (!mac) return;
  const line = JSON.stringify({ ...body, mac });
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${line}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

/**
 * Signed server QA results for a Floor. [] when no file exists or no row
 * verifies. null when the file is present but cannot be read. A bad line,
 * a missing mac, or a bad mac is skipped. It does not verify the others.
 */
export function readStoredQaRuns(floorId: string): StoredQaRun[] | null {
  const path = qaRunsPath(floorId);
  if (!path || !existsSync(path)) return [];
  try {
    const text = readFileSync(path, "utf8");
    const out: StoredQaRun[] = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      let row: { test?: unknown; raw?: unknown; commit?: unknown; mac?: unknown };
      try {
        row = JSON.parse(line) as { test?: unknown; raw?: unknown; commit?: unknown; mac?: unknown };
      } catch {
        continue;
      }
      if (!row || typeof row.test !== "string" || typeof row.raw !== "string") continue;
      const commit = typeof row.commit === "string" ? row.commit : "";
      const body = { test: row.test, raw: row.raw, ...(commit ? { commit } : {}) };
      const mac = typeof row.mac === "string" ? row.mac : "";
      if (!qaRunMacMatches(body, mac)) continue;
      out.push(body);
    }
    return out;
  } catch {
    return null;
  }
}

export function _qaRunsPathForTests(floorId: string): string | null {
  return qaRunsPath(floorId);
}

export function _resetQaRunsForTests(): void {
  const dir = QA_RUNS_DIR();
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}

/**
 * A QA match counts only when this process's QA run store has that test name
 * and the raw result. A test name absent from the store is not a match.
 * Commit contents never back a QA match. A missing or unreadable store is not
 * a match. The evidence text names the stored test, not the caller's diff.
 */
function assessStoredQa(floor: Floor, commitSha: string, input: AuditClaimInput): CommitAssessment {
  const criteria = input.qa?.criteria;
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { verdict: "unverified", evidenceShows: "no stored qa run" };
  }
  const runs = readStoredQaRuns(floor.id);
  if (runs === null) return { verdict: "unverified", evidenceShows: "qa run store could not be read" };
  if (runs.length === 0) return { verdict: "unverified", evidenceShows: "no stored qa run" };
  const backed: string[] = [];
  for (const row of criteria) {
    const name = String(row?.criterion || "").trim();
    const test = String(row?.test || "").trim();
    const raw = row?.raw == null ? "" : String(row.raw);
    const reported = row?.reported == null ? "" : String(row.reported);
    const label = test || name || "(no test)";
    if (name.length < MIN_FEATURE_LENGTH || !test || row?.ran !== true || !raw || reported !== raw) {
      return { verdict: "unverified", evidenceShows: `no stored qa run for ${label}` };
    }
    const fromStore = runs.some(
      (saved) => saved.test === test && saved.raw === raw && (!saved.commit || saved.commit === commitSha),
    );
    if (!fromStore) return { verdict: "unverified", evidenceShows: `no stored qa run for ${test}` };
    backed.push(test);
  }
  return { verdict: "match", evidenceShows: `stored qa run ${backed.join(", ")}` };
}

function judgeCodeQuality(input: AuditClaimInput): { verdict: ClaimVerdict; evidenceShows: string } {
  const gate = openHighBlocks(String(input.claim || ""), String(input.dev?.diff || ""));
  if (gate.verdict == null) return { verdict: "unverified", evidenceShows: gate.reason };
  if (gate.blocked) return { verdict: "gap", evidenceShows: gate.reason };
  return { verdict: "match", evidenceShows: gate.verdict };
}

function judgeQa(input: AuditClaimInput): { verdict: ClaimVerdict; evidenceShows: string } {
  const criteria = input.qa?.criteria;
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { verdict: "unverified", evidenceShows: "" };
  }
  const lines: string[] = [];
  let ok = true;
  for (const row of criteria) {
    const name = String(row?.criterion || "").trim() || "(criterion)";
    const test = String(row?.test || "").trim();
    const ran = row?.ran === true;
    const reported = row?.reported == null ? "" : String(row.reported);
    const raw = row?.raw == null ? "" : String(row.raw);
    const covered = Boolean(test) && ran && reported.length > 0 && raw.length > 0 && reported === raw;
    if (!covered) ok = false;
    if (!test) lines.push(`${name}: no test`);
    else if (!ran) lines.push(`${name}: test ${test} did not run`);
    else if (reported !== raw || !reported) lines.push(`${name}: reported result does not match raw output`);
    else lines.push(`${name}: test ${test} ran and matches raw output`);
  }
  const evidenceShows = lines.join("; ");
  return ok ? { verdict: "match", evidenceShows } : { verdict: "gap", evidenceShows };
}

function gapIdentity(step: string, itemId: string, ask: string): string {
  return `${step}\n${itemId || ask}`;
}

function priorGapNotices(floorId: string, step: string, itemId: string, ask: string): number {
  const key = gapIdentity(step, itemId, ask);
  return readClaims(floorId).filter((row) => {
    if (row.verdict !== "gap" || row.escalated) return false;
    return gapIdentity(row.step, row.itemId || "", row.ask) === key;
  }).length;
}

function gapPrompt(ask: string, claim: string, evidenceShows: string, retryNo: number): string {
  return [
    "Gap to fix and retry.",
    `Asked: ${ask}`,
    `Claimed: ${claim}`,
    `Evidence shows: ${evidenceShows || "(no raw evidence)"}`,
    `Retry ${retryNo} of ${GAP_RETRY_LIMIT}.`,
  ].join("\n");
}

async function sendGap(botId: string, prompt: string): Promise<void> {
  if (!botId) return;
  if (gapSenderForTests) {
    await gapSenderForTests({ botId, prompt });
    return;
  }
  const { botChatSend } = await import("../bots");
  await botChatSend({
    botId,
    prompt,
    sourceLabel: "Auditor",
    factoryInternal: true,
    waitMs: 0,
  });
}

async function offerEscalationMail(
  floor: Floor,
  fields: { step: string; ask: string; claim: string; evidenceShows: string },
): Promise<void> {
  const settings = floor.settings as FloorSettings;
  if (settings.mailerEscalations === false) return;
  try {
    const { deliverEmailAlert } = await import("../email_alerts");
    await deliverEmailAlert({
      subject: "Home Base · Floor escalation",
      eyebrow: "Factory",
      title: "A Floor item was escalated",
      lead: "The Auditor found a gap after the retry limit. The mailer delivers this when email alerts are configured.",
      tone: "warn",
      fields: [
        { label: "Floor", value: floor.name || floor.id },
        { label: "Step", value: fields.step },
        { label: "Asked", value: fields.ask },
        { label: "Claimed", value: fields.claim },
        { label: "Evidence", value: fields.evidenceShows || "(none)" },
      ],
    });
  } catch {
    /* the ledger entry remains even when mail is not configured */
  }
}

/**
 * Check one claim. Does nothing when the Floor Auditor setting is off.
 */
export async function auditClaim(input: AuditClaimInput): Promise<AuditResult> {
  void input.summary;
  void input.producerSummary;
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const settings = floor.settings as FloorSettings;
  if (settings.auditorEnabled !== true) {
    return { skipped: true, reason: "auditor is off", escalated: false };
  }

  const step = capText(scrubText(String(input.step || "").trim().toLowerCase()), 512);
  const ask = capText(scrubText(String(input.ask || "").trim()));
  const claim = capText(scrubText(String(input.claim || "").trim()));
  if (!step || !ask || !claim) throw new HttpError(400, "step, ask, and claim are required");
  const evidenceRef = capText(scrubText(rawEvidenceRef(input.evidence)));
  const judged = judge({ ...input, step, ask, claim }, evidenceRef);
  const commitSha = input.commitSha == null || input.commitSha === "" ? "" : exactCommitSha(input.commitSha);
  if (CODE_QUALITY_STEPS.has(step)) {
    reviewBuildLoop(floor, {
      head: commitSha,
      text: String(input.claim || ""),
      diff: input.dev && typeof input.dev.diff === "string" ? input.dev.diff : "",
    });
  }
  if (!commitSha) {
    if (judged.verdict === "match") {
      judged.verdict = "unverified";
      judged.evidenceShows = "no commit to read";
    }
  } else if (judged.verdict === "match") {
    const commitMissing = !evidenceHasCommit(input.evidence, commitSha);
    const contradicted = evidenceContradicts(input.evidence);
    if (DEV_STEPS.has(step)) {
      const assessed = assessDevCommit(floor, commitSha, { ...input, claim });
      judged.evidenceShows = assessed.evidenceShows;
      judged.verdict = assessed.verdict === "match" && (commitMissing || contradicted) ? "unverified" : assessed.verdict;
    } else if (QA_STEPS.has(step)) {
      const assessed = assessStoredQa(floor, commitSha, { ...input, claim });
      judged.evidenceShows = assessed.evidenceShows;
      judged.verdict = assessed.verdict === "match" && (commitMissing || contradicted) ? "unverified" : assessed.verdict;
    } else if (commitMissing || contradicted) {
      judged.verdict = "unverified";
      judged.evidenceShows = "no commit to read";
    }
  }
  const itemId = String(input.itemId || "").trim();
  const producerBotId = String(input.producerBotId || "").trim();
  const auditorBotId = String(input.auditorBotId || "").trim();

  let escalated = false;
  let retryNo: number | undefined;
  let notice: string | undefined;
  if (judged.verdict === "gap") {
    const prior = priorGapNotices(floor.id, step, itemId, ask);
    if (prior >= GAP_RETRY_LIMIT) {
      escalated = true;
      retryNo = GAP_RETRY_LIMIT;
    } else {
      retryNo = prior + 1;
      notice = gapPrompt(ask, claim, judged.evidenceShows, retryNo);
    }
  }

  const record = appendClaim({
    floorId: floor.id,
    step,
    ask,
    claim,
    evidenceRef,
    evidenceShows: judged.evidenceShows,
    verdict: judged.verdict,
    ...(commitSha ? { commit: commitSha } : {}),
    ...(producerBotId ? { producerBotId } : {}),
    ...(auditorBotId ? { auditorBotId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(retryNo != null ? { retryNo } : {}),
    ...(escalated ? { escalated: true } : {}),
  });

  if (notice && producerBotId) {
    try {
      await sendGap(producerBotId, notice);
    } catch {
      /* the claim is already recorded */
    }
  }

  if (escalated) {
    const auditor = getFloorAuditor(floor.id);
    const entry = appendEntry({
      floorId: floor.id,
      kind: "escalation",
      actor: auditor
        ? { type: "bot", id: auditor.id, role: "auditor" }
        : { type: "system", id: "factory" },
      evidence: evidenceRef ? [{ type: "file", ref: evidenceRef }] : [],
      evidenceNote: judged.evidenceShows || "escalated after gap retries",
      ask,
      claim,
      step,
      data: {
        asked: ask,
        claimed: claim,
        evidenceShows: judged.evidenceShows,
        step,
        claimId: record.id,
        ...(itemId ? { itemId } : {}),
      },
      source: "bot",
    });
    const current = getFloor(floor.id);
    if (current) {
      _replaceFloorRecord(
        scrubFloor({
          ...current,
          ledgerHead: { seq: entry.seq, hash: entry.hash },
          updatedAt: Date.now(),
        }),
      );
    }
    if (itemId) markItemEscalated(floor.id, itemId);
    await offerEscalationMail(getFloor(floor.id) || floor, {
      step,
      ask,
      claim,
      evidenceShows: judged.evidenceShows,
    });
  }

  return { skipped: false, record, escalated, ...(notice ? { notice } : {}) };
}

/**
 * Record one claim for the Floor Auditor.
 * `caller` is the bot the server authenticated. A role, auditorId, actor, or
 * bot id from a request body cannot satisfy this check and is not stored as
 * the Auditor. The stored auditorBotId is caller.id.
 * The commit is stored on the claim's commit field and as the last word of
 * evidenceRef. The verdict is whatever auditClaim computes from the raw
 * evidence, downgraded to unverified when that evidence does not show the commit.
 * When the Auditor setting is off, nothing is written.
 */
export async function recordAuditorClaim(input: {
  floorId: string;
  caller: VerifiedFactoryBot;
  commit: unknown;
  step: string;
  ask: string;
  claim: string;
  evidence?: EvidenceRef[];
  producerBotId?: string;
  itemId?: string;
  dev?: unknown;
  qa?: unknown;
}): Promise<AuditResult> {
  if (!isVerifiedFactoryBot(input.caller)) {
    throw new HttpError(403, "only the Floor Auditor can record a claim");
  }
  const floor = getFloor(input.floorId);
  const auditor = floor ? getFloorAuditor(floor.id) : null;
  const callerId = input.caller.id.trim();
  if (!floor || !auditor || !callerId || auditor.id !== callerId) {
    throw new HttpError(403, "only the Floor Auditor can record a claim");
  }
  const commit = exactCommitSha(input.commit);
  return auditClaim({
    floorId: floor.id,
    step: input.step,
    ask: input.ask,
    claim: input.claim,
    evidence: input.evidence,
    ...(input.producerBotId ? { producerBotId: input.producerBotId } : {}),
    auditorBotId: callerId,
    ...(input.itemId ? { itemId: input.itemId } : {}),
    ...(input.dev && typeof input.dev === "object" ? { dev: input.dev as DevCheck } : {}),
    ...(input.qa && typeof input.qa === "object" ? { qa: input.qa as { criteria?: QaCriterion[] } } : {}),
    commitSha: commit,
  });
}

/**
 * Auditor registration path. registerItems itself stays human-only.
 * Only the hidden Auditor for this Floor may use this path.
 */
export function registerItemsFromAuditor(input: {
  floorId: string;
  stage: FloorStage;
  auditorId: string;
  items: Array<{ label: string; weight: number; id?: string; producerBotId?: string }>;
}): ProgressItem[] {
  const auditor = getFloorAuditor(input.floorId);
  const id = String(input.auditorId || "").trim();
  if (!auditor || !id || auditor.id !== id) {
    throw new HttpError(403, "only a human or the Auditor can register items");
  }
  return writeRegisteredItems({
    floorId: input.floorId,
    stage: input.stage,
    items: input.items,
    actor: { type: "bot", id: auditor.id, role: "auditor" },
  });
}
