/**
 * The QA, UI review and final proving steps may only be left on a clear pass. The job
 * ends its report with a verdict line tagged with a code for that run, so a
 * report left over from an earlier run cannot count. Anything else (no report,
 * no line, an old code, extra wording) keeps the Floor where it is.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { loadProjects } from "../config";
import { getCursorJob } from "../cursor_jobs";
import type { Actor, Floor, FloorStage } from "./floors";
import { readEntries } from "./ledger";
import { scrubText } from "./scrub";

const REVIEW_REPORTS: Partial<Record<FloorStage, { name: string; path: string }>> = {
  qa: { name: "QA", path: "docs/factory/qa.md" },
  ui_judge: { name: "UI review", path: "docs/factory/ui-review.md" },
  final_proving: { name: "Final proving", path: "docs/factory/proving.md" },
};

const REPORT_MAX_BYTES = 1_000_000;

export type StageRun = { jobId: string; byDan: boolean; actor: Actor; reviewRun: string };

/** The newest job started for the Floor's current stage. */
export function latestStageRun(floor: Floor): StageRun | null {
  const entries = readEntries(floor.id);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const data = entry.data as
      | { action?: string; jobId?: string; source?: string; reviewRun?: string }
      | undefined;
    if (entry.stage === floor.stage && data?.action === "start" && data.jobId) {
      return {
        jobId: String(data.jobId),
        byDan: data.source === "dan",
        actor: entry.actor,
        reviewRun: String(data.reviewRun || ""),
      };
    }
  }
  return null;
}

/** A fresh run code for a review stage, or "" for any other stage. */
export function newReviewRun(stage: FloorStage): string {
  return REVIEW_REPORTS[stage] ? randomBytes(4).toString("hex") : "";
}

/** What the job prompt says about the verdict line. "" outside review stages. */
export function verdictInstruction(stage: FloorStage, reviewRun: string): string {
  const report = REVIEW_REPORTS[stage];
  if (!report || !reviewRun) return "";
  return (
    `The very last line of ${report.path} must be exactly "Verdict: PASS (run ${reviewRun})" ` +
    `or "Verdict: FAIL (run ${reviewRun}): <short reason>". ` +
    "Write PASS only if everything you checked passes now; if anything fails or could not be checked, write FAIL."
  );
}

/** The report's text, only if it is a normal file inside the Floor's project. */
function readReport(projectId: string, relative: string): string | null {
  const root = loadProjects().get(projectId)?.path;
  if (!root) return null;
  try {
    const file = realpathSync(join(root, relative));
    if (!file.startsWith(realpathSync(root) + sep)) return null;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > REPORT_MAX_BYTES) return null;
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Why this review step may not be left, or "" when it passed (or is not a review step). */
export function reviewProblem(floor: Floor): string {
  const report = REVIEW_REPORTS[floor.stage];
  if (!report) return "";
  const run = latestStageRun(floor);
  if (!run || getCursorJob(run.jobId)?.status !== "done") {
    return `${report.name} has not finished a run, so there is no verdict.`;
  }
  const text = readReport(String(floor.workspaceProjectId || ""), report.path);
  if (text === null) return `${report.name} left no readable report at ${report.path}.`;
  const last = text.trimEnd().split("\n").pop()!.trim();
  const match = /^verdict:\s*(pass|fail)\s*\(run ([0-9a-f]+)\)\s*(?::\s*(.*))?$/i.exec(last);
  if (!match) return `${report.name} gave no clear verdict. Read ${report.path}.`;
  const [, verdict, code, reason = ""] = match;
  if (!run.reviewRun || code !== run.reviewRun) {
    return `${report.name} did not update its report: ${report.path} is from an earlier run.`;
  }
  if (verdict!.toLowerCase() === "fail") {
    return `${report.name} failed: ${scrubText(reason).slice(0, 200) || `read ${report.path}.`}`;
  }
  // "PASS: but …" is not a clear pass.
  return reason ? `${report.name} gave no clear verdict. Read ${report.path}.` : "";
}
