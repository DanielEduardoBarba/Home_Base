/**
 * Recursive mode: public (status / list / callback) view of a report.
 * Additive only: non-recursive jobs never get this field.
 */
import { redactSecrets } from "../redact";
import type { CommandLogEntry, RecursiveReport } from "./types";

export type RecursivePublic = {
  status: "running" | "pass" | "needs_you";
  reason?: string;
  plainReason?: string;
  roundsUsed: number;
  maxRounds: number;
  budget: {
    percent: number;
    roundsUsed: number;
    roundsAllowed: number;
    msUsed: number;
    msAllowed: number | null;
  };
  workerModel: string;
  reviewerModel: string;
  checklistModel: string;
  reviewerModelNote?: string;
  stub?: boolean;
  items: Array<{
    id: string;
    text: string;
    kind: string;
    verdict: string;
    evidence: string;
    /** Set when the checklist item carries an acceptance-criterion id. */
    criterionId?: string;
    scopeGuard?: boolean;
    verification?: {
      itemId: string;
      verdict: "done" | "n/a" | "open";
      verifiedAt: number;
      verifiedBy: string;
      evidence: string;
    };
  }>;
  /** Checklist is locked (the worker may start / has started). */
  locked: boolean;
  allowedPaths: string[];
  /** Set while the proposed checklist waits for the user. */
  awaitingApproval?: { since: number; deadline: number };
  /** The user pressed Force done after a NEEDS_YOU exit (never shown as PASSED). */
  userForced?: { at: number; by?: "user" };
  /** Which post-exit buttons make sense right now (server-decided; the routes re-check). */
  actions?: { recheck: boolean; forceDone: boolean; editChecklist: boolean; busy: boolean; unavailableReason?: string };
  /** AC16: unsaved suggestions ("Add this as a check?"). Nothing is saved until the user accepts one. */
  offers?: Array<{ id: string; kind: "correction" | "repeat"; text: string; why: string; createdAt: number }>;
  /** Plain-text history of Re-run / Edit / Force done. */
  actionLog?: Array<{ at: number; kind: string; note: string }>;
  openItems: string[];
  notes: string[];
  /** Latest hidden end-to-end checks: counts and pass/fail only. */
  holdouts?: {
    ran: number;
    passed: number;
    failed: number;
    results: Array<{ id: string; pass: boolean }>;
  };
  blockedAttempts: number;
  reviewerCommandLog: Array<CommandLogEntry & { round: number }>;
  rounds?: RecursiveReport["rounds"];
};

const MAX_LOG = 200;

export function toPublic(
  report: RecursiveReport,
  opts: { detail?: boolean; actions?: RecursivePublic["actions"]; offers?: RecursivePublic["offers"] } = {},
): RecursivePublic {
  const log: Array<CommandLogEntry & { round: number }> = [];
  for (const r of report.rounds) {
    for (const c of r.commandLog) {
      log.push({
        ...c,
        command: redactSecrets(c.command),
        outputExcerpt: c.outputExcerpt ? redactSecrets(c.outputExcerpt).slice(0, opts.detail ? 1500 : 300) : undefined,
        round: r.round,
      });
    }
  }
  const blocked = log.filter((c) => !c.allowed).length;
  const out: RecursivePublic = {
    status: report.state === "running" ? "running" : report.outcome?.status === "pass" ? "pass" : "needs_you",
    reason: report.outcome?.status === "needs_you" ? report.outcome.reason : undefined,
    plainReason: report.plainReason,
    roundsUsed: report.rounds.length,
    maxRounds: report.maxRounds,
    budget: {
      percent: report.budget.percent,
      roundsUsed: report.budget.roundsUsed,
      roundsAllowed: report.budget.roundsAllowed,
      msUsed: report.budget.msUsed,
      msAllowed: report.budget.msAllowed,
    },
    workerModel: report.workerModel,
    reviewerModel: report.reviewerModel,
    checklistModel: report.checklistModel,
    reviewerModelNote: report.reviewerModelNote,
    stub: report.stub,
    items: (report.checklist?.items || []).map((i) => {
      const r = report.results.find((x) => x.id === i.id);
      return {
        id: i.id,
        text: i.text,
        kind: i.kind,
        verdict: r?.verdict || "unverified",
        evidence: redactSecrets(r?.evidence || ""),
        ...(i.criterionId ? { criterionId: i.criterionId } : {}),
        ...(i.scopeGuard ? { scopeGuard: true } : {}),
      };
    }),
    locked: Boolean(report.checklist?.locked),
    allowedPaths: report.checklist?.allowedPaths || [],
    awaitingApproval: report.awaitingApproval,
    userForced: report.userForced,
    ...(opts.actions ? { actions: opts.actions } : {}),
    ...(opts.offers && opts.offers.length ? { offers: opts.offers } : {}),
    ...(report.actions?.length ? { actionLog: report.actions.slice(-20) } : {}),
    openItems: report.openItems,
    notes: report.notes,
    blockedAttempts: blocked,
    reviewerCommandLog: log.slice(-MAX_LOG),
  };
  const hold = [...report.rounds].reverse().find((r) => r.holdout)?.holdout;
  if (hold && hold.ran > 0) {
    out.holdouts = {
      ran: hold.ran,
      passed: hold.passed,
      failed: hold.failed,
      results: hold.results.map((r) => ({ id: r.id, pass: r.pass })),
    };
  }
  if (opts.detail) {
    const rounds = JSON.parse(redactSecrets(JSON.stringify(report.rounds))) as Array<{
      holdout?: { results?: Array<{ id: string; pass: boolean; reason?: string }> };
    }>;
    for (const r of rounds) {
      if (r.holdout?.results) {
        r.holdout.results = r.holdout.results.map((x) => ({ id: x.id, pass: x.pass }));
      }
    }
    out.rounds = rounds as RecursivePublic["rounds"];
  }
  return out;
}
