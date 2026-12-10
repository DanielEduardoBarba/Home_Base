/**
 * Floor sign-offs and stage gating (§9 / phase 1 J3).
 * Ledger integrity failure blocks sign-offs. Diamond gates honor Floor settings.
 */
import { HttpError } from "../auth";
import { isVerifiedHumanActor } from "./actor";
import type { Floor, FloorStage } from "./floors";
import { getFloor, _replaceFloorRecord, scrubFloor } from "./floors";
import { appendEntry, readEntries, verifyChain, type EvidenceRef } from "./ledger";
import { getProgress } from "./progress";
import type { FloorSettings } from "./settings";
import { scrubText } from "./scrub";
import { loadCodeQualityGate, resolvePromotedCommit } from "./code_quality";

export type SignoffRole =
  | "diamond1"
  | "diamond2"
  | "stage"
  | "human_spot_check"
  | string;

export type SignoffResult = {
  ok: true;
  entryId: string;
  role: SignoffRole;
  floorId: string;
};

function requireHumanActor(actor: unknown): { type: "human"; id: string } {
  if (!isVerifiedHumanActor(actor)) {
    throw new HttpError(403, "verified human session required");
  }
  return { type: "human", id: actor.id };
}

function requireReport(evidence: EvidenceRef[] | undefined): EvidenceRef[] {
  if (!Array.isArray(evidence) || evidence.length === 0) {
    throw new HttpError(400, "sign-off requires a QA or Ops report");
  }
  const reports = evidence.filter(
    (ev) =>
      ev &&
      ev.type === "report" &&
      (ev.kind === "qa_report" || ev.kind === "ops_report") &&
      String(ev.ref || "").trim().length > 0,
  );
  if (!reports.length) {
    throw new HttpError(400, "sign-off requires a QA or Ops report");
  }
  return evidence.map((ev) => ({
    type: ev.type,
    ref: String(ev.ref || "").trim(),
    ...(ev.sha256 ? { sha256: String(ev.sha256) } : {}),
    ...(ev.kind === "qa_report" || ev.kind === "ops_report" ? { kind: ev.kind } : {}),
  }));
}

function settingsOf(floor: Floor): FloorSettings {
  return floor.settings as FloorSettings;
}

function signedRoles(floorId: string): Set<string> {
  const roles = new Set<string>();
  for (const e of readEntries(floorId)) {
    if (e.kind !== "signoff") continue;
    const role = String((e.data as { role?: string } | undefined)?.role || "");
    if (role) roles.add(role);
  }
  return roles;
}

/**
 * Whether a sign-off is allowed right now.
 * Ledger hash mismatch → blocked. Stage role requires progress cleared.
 */
export function evaluateSignoffGate(
  floor: Floor,
  opts: { role: SignoffRole; stage?: FloorStage } = { role: "stage" },
): { allowed: boolean; reason?: string } {
  const chain = verifyChain(floor.id);
  if (!chain.ok) {
    return {
      allowed: false,
      reason: `ledger integrity failed${chain.brokenAtSeq != null ? ` at seq ${chain.brokenAtSeq}` : ""}`,
    };
  }
  if (opts.role === "stage" && opts.stage) {
    const prog = getProgress(floor.id, { stage: opts.stage });
    if (prog.totalWeight > 0 && prog.openWeight > 0) {
      return {
        allowed: false,
        reason: `stage ${opts.stage} still has open progress weight`,
      };
    }
    if (prog.failedWeight > 0) {
      return {
        allowed: false,
        reason: `stage ${opts.stage} has failed progress items`,
      };
    }
  }
  return { allowed: true };
}

export type RecordSignoffInput = {
  floorId: string;
  role: SignoffRole;
  /** Server session actor from verifiedHumanFromSession. Not a request field. */
  actor: unknown;
  stage?: FloorStage;
  evidenceNote?: string;
  /** Must include a QA or Ops report. A note alone is not a report. */
  evidence?: EvidenceRef[];
  /** pass fills an empty stage. fail and reopen do not. */
  verdict?: "pass" | "fail" | "reopen";
  /** Commit being promoted. Not the working tree HEAD. */
  commit?: string;
  /** refs/heads name. Not HEAD. Used when commit is omitted. */
  branch?: string;
};

/** Append a signoff ledger entry when the gate allows it. */
export function recordSignoff(input: RecordSignoffInput): SignoffResult {
  const floor = getFloor(input.floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  const who = requireHumanActor(input.actor);
  if (!input.role) throw new HttpError(400, "role required");
  const evidence = requireReport(input.evidence);

  const gate = evaluateSignoffGate(floor, {
    role: input.role,
    stage: input.stage,
  });
  if (!gate.allowed) {
    throw new HttpError(409, gate.reason || "sign-off refused");
  }
  let promotedSha = "";
  let promotedBranch = "";
  if (input.stage === "build" || input.stage === "qa" || input.stage === "release") {
    const promoted = resolvePromotedCommit(floor, { commit: input.commit, branch: input.branch });
    if (!promoted.ok) throw new HttpError(409, promoted.reason);
    promotedSha = promoted.sha;
    promotedBranch = promoted.branch;
    const stageGate = evaluateStageGate({ ...floor, stage: input.stage }, promoted.sha);
    if (!stageGate.allowed) {
      throw new HttpError(409, stageGate.reason || "code quality review required");
    }
  }

  // Diamond included: a bot actor is already refused above (verified human only).
  const entry = appendEntry({
    floorId: floor.id,
    kind: "signoff",
    actor: who,
    ...(input.stage ? { stage: input.stage } : {}),
    evidence: promotedSha
      ? [...evidence, { type: "commit", ref: promotedSha }]
      : evidence,
    evidenceNote:
      input.evidenceNote != null
        ? scrubText(String(input.evidenceNote))
        : `Sign-off: ${input.role}`,
    data: {
      role: String(input.role),
      ...(input.verdict ? { verdict: input.verdict } : {}),
      ...(promotedSha ? { commit: promotedSha } : {}),
      ...(promotedBranch ? { branch: promotedBranch } : {}),
    },
    source: "human",
  });

  _replaceFloorRecord(
    scrubFloor({
      ...floor,
      ledgerHead: { seq: entry.seq, hash: entry.hash },
      updatedAt: Date.now(),
    }),
  );

  return {
    ok: true,
    entryId: entry.id,
    role: input.role,
    floorId: floor.id,
  };
}

/**
 * Diamond gating, plus the Code Quality gate when the Floor is on build, qa, or release.
 * recordSignoff calls this with the stage being signed off. That is the live
 * path that marks those stages done. The Floor Manager stub is not that path.
 */
export function evaluateStageGate(floor: Floor, promoted = ""): {
  allowed: boolean;
  reason?: string;
  missing?: string[];
} {
  const chain = verifyChain(floor.id);
  if (!chain.ok) {
    return { allowed: false, reason: "ledger integrity failed", missing: ["ledger"] };
  }
  const settings = settingsOf(floor);
  const roles = signedRoles(floor.id);
  const missing: string[] = [];

  if (floor.stage === "diamond1" && settings.diamond1Required && !roles.has("diamond1")) {
    missing.push("diamond1");
  }
  if (floor.stage === "diamond2" && settings.diamond2Required && !roles.has("diamond2")) {
    missing.push("diamond2");
  }
  const quality = loadCodeQualityGate(floor, promoted);
  if (quality.blocked) {
    missing.push("code_quality");
    return { allowed: false, reason: quality.reason, missing };
  }

  if (missing.length) {
    return { allowed: false, reason: "required sign-off missing", missing };
  }
  return { allowed: true };
}
