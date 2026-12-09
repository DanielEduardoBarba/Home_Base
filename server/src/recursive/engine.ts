/**
 * Recursive mode (Phase 1): the loop engine.
 *
 * checklist -> [worker -> scope check -> guarded review]* -> exit reason.
 * Every path ends in PASSED or NEEDS_YOU with a reason code and plain-language
 * text (AC12). The engine never calls an agent directly: it calls `roles`
 * (real or stub). The reviewer ALWAYS goes through `runGuardedReview` from
 * ./guard (imported here, not injectable), which is what makes the stub hook
 * and real jobs share one guard.
 */
import {
  buildChecklist,
  buildReviewerPrompt,
  buildWorkerFollowUpPrompt,
  initialResults,
  lockChecklist,
  mergeSeedItemsIntoChecklist,
  parseReviewerVerdicts,
  stampItemResult,
} from "./checklist";
import { probeSandbox, runGuardedReview, type GuardOptions, type ReviewerAgent } from "./guard";
import { clampMaxRounds, DEFAULT_MAX_ROUNDS, MAX_ROUNDS, MIN_ROUNDS } from "./limits";
export { clampMaxRounds, DEFAULT_MAX_ROUNDS, MAX_ROUNDS, MIN_ROUNDS };
import {
  holdoutStoreDir,
  readHoldoutsForJob,
  restoreWorktree,
  runHoldoutScenario,
  snapshotWorktree,
  type HoldoutExec,
  type HoldoutLoad,
} from "./holdout";
import { changedSince, derivePromptPaths, effectiveBaseHead, evaluateScope, takeScopeBaseline, type ScopeBaseline } from "./scope";
import { runOperatorCmd } from "../operator_git_env";
import {
  SCOPE_ITEM_ID,
  type BudgetState,
  type Checklist,
  type ChecklistWriterInput,
  type ChecklistWriterOutput,
  type ExitReason,
  type ItemResult,
  type RecursiveOptions,
  type RecursiveOutcome,
  type RecursiveReport,
  type HoldoutRoundResult,
  type RoundRecord,
  type WorkerResult,
} from "./types";

/** Time budget = this multiple of the first worker run. */
export const BUDGET_TIME_MULTIPLE = 3;
/** Floor so a very short first run does not give a useless budget. */
export const DEFAULT_MIN_BUDGET_MS = 120_000;
/** requireChecklistApproval waits at most this long (24h). */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 24 * 60 * 60_000;

export type EngineRoles = {
  writeChecklist(input: ChecklistWriterInput): Promise<ChecklistWriterOutput>;
  runWorker(input: {
    round: number;
    prompt: string;
    kind: "original" | "failed_items";
  }): Promise<WorkerResult>;
  reviewerAgent: ReviewerAgent;
};

export type EngineDeps = {
  roles: EngineRoles;
  repoCwd: string;
  workerModel: string;
  availableModels: () => Promise<string[]>;
  /** Injectable clock for budget tests. */
  now?: () => number;
  workRoot?: string;
  isCancelled?: () => boolean;
  signal?: AbortSignal;
  onUpdate?: (report: RecursiveReport) => void;
  /** Phase 2 UI hook: show/edit the checklist before it locks. */
  approveChecklist?: (c: Checklist) => Promise<Checklist>;
  /**
   * Look up (never apply) the checkout's upstream BEFORE the scope baseline is
   * taken, so commits the worker would pull anyway are excluded from its diff
   * (they must not look like out-of-scope edits by the worker). MUST NOT
   * change the user's real checkout (it may hold uncommitted work).
   */
  syncUpstream?: (cwd: string) => { pulled: boolean; note?: string; upstream?: { head: string; files: string[] } };
  /** Test seam for the approval timeout timer. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  minBudgetMs?: number;
  stub?: boolean;
  /** Compare `git ls-remote` before/after each review (network). Default off. */
  checkRemote?: boolean;
  extraIgnore?: string[];
  /** TEST SEAM (not reachable from MCP/UI/job payloads): guard options, e.g. a fake bwrap path. */
  guard?: GuardOptions;
  /** When set, hidden holdout scenarios for this project run after each worker round. */
  projectId?: string;
  /** Test seam: directory of per-project holdout files. Default is the runtime holdout store. */
  holdoutStoreDir?: string;
  /**
   * After a successful worker round: return extra checklist lines to merge in
   * (e.g. Plan-mode plan steps). Applied before scope/review.
   */
  afterWorkerSeeds?: () => Promise<string[] | void> | string[] | void;
  /**
   * 1.26 spending cap: checked before EVERY agent pass (checklist writer,
   * each worker round, each reviewer). A non-empty reason stops the job
   * before that pass starts, so a follow-up never pushes a bot past its cap.
   */
  spendGate?: (pass: "checklist" | "worker" | "reviewer") => Promise<string | null | undefined> | string | null | undefined;
};

const REASON_TEXT: Record<ExitReason, string> = {
  max_rounds: "The agent used all allowed rounds and some checks still fail.",
  stuck: "The same check failed twice in a row, so we stopped instead of looping.",
  budget_exceeded: "The job budget (rounds or time) ran out before every check passed. No further agents were started.",
  evidence_unavailable: "A check could not be verified (no way to run it, or the reviewer failed), so we cannot call it done.",
  manual_items_open: "Everything we could run passed, but some items need a person to verify them.",
  scope_violation: "Files were changed outside what was asked (or the review itself changed the copy it was given).",
  guard_blocked_needed_write: "The reviewer needed to write something to verify an item, and the read-only guard refused.",
  worker_error: "The agent (or the checklist writer) failed before the work could be checked.",
  cancelled: "The job was cancelled.",
  approval_timeout: "Nobody approved the proposed checklist before the approval timeout, so the job did not start.",
  interrupted: "Home Base restarted while this job was running.",
};

export function plainReason(r: ExitReason): string {
  return REASON_TEXT[r];
}

/** User-facing note when holdouts must not run. No scenario text and no store path. */
export function sandboxUnavailableNote(reason?: string): string {
  const raw = String(reason || "").replace(/\s+/g, " ").trim();
  const brief = /not installed/i.test(raw)
    ? "bubblewrap (bwrap) is not installed"
    : /cannot start|probe failed|not permitted|namespace/i.test(raw)
      ? "bubblewrap could not start a sandbox"
      : "the sandbox could not be confirmed working";
  return `sandbox unavailable: ${brief}. Hidden end-to-end checks were not run, and they will not run next to an unsandboxed worker.`;
}

export function pickReviewerModel(opts: {
  worker: string;
  setting: string;
  preferDifferent: boolean;
  available: string[];
}): { model: string; note?: string } {
  const setting = String(opts.setting || "auto").trim() || "auto";
  const worker = String(opts.worker || "auto").trim() || "auto";
  const explicit = setting !== "auto";
  if (explicit) {
    return setting === worker
      ? { model: setting, note: `Reviewer used the same model as the worker (${worker}) because that model was chosen explicitly.` }
      : { model: setting };
  }
  if (opts.preferDifferent) {
    const other = opts.available.find((m) => m && m !== "auto" && m !== worker);
    if (other) return { model: other };
    return { model: worker, note: `Reviewer used the same model as the worker (${worker}): no other model was available.` };
  }
  return setting === worker
    ? { model: setting, note: `Reviewer used the same model as the worker (${worker}).` }
    : { model: setting };
}

function gitEvidence(cwd: string, baseline: ScopeBaseline, changed: string[]): string {
  const stat = runOperatorCmd("git", ["diff", "--stat", "--no-ext-diff", effectiveBaseHead(cwd, baseline)], { cwd, timeoutMs: 30_000 });
  const parts = [
    `Files changed since the job started (${changed.length}): ${changed.slice(0, 60).join(", ") || "none"}`,
    `git diff --stat vs start commit ${baseline.head.slice(0, 8)}:\n${(stat.stdout || "").trim().slice(0, 2500) || "(no tracked-file diff)"}`,
  ];
  return parts.join("\n");
}

export async function runRecursive(input: {
  prompt: string;
  options: RecursiveOptions;
  deps: EngineDeps;
  /**
   * AC12 "Re-run check": continue an EXISTING finished report: NO checklist writer, NO worker; one reviewer pass over
   * every runnable item of the SAME locked checklist, measured against the SAME scope baseline.
   */
  resume?: { report: RecursiveReport };
}): Promise<RecursiveReport> {
  const { prompt, options: o, deps } = input;
  const resume = input.resume?.report;
  const now = deps.now || Date.now;
  const maxRounds = clampMaxRounds(o.maxRounds);
  const minBudget = deps.minBudgetMs ?? DEFAULT_MIN_BUDGET_MS;
  const startedAt = now();

  const budget: BudgetState = resume?.budget ?? {
    roundsAllowed: Math.max(1, Math.floor(o.jobBudget.rounds ?? maxRounds)),
    msAllowed: o.jobBudget.ms != null && o.jobBudget.ms > 0 ? Math.floor(o.jobBudget.ms) : null,
    msUsed: 0,
    roundsUsed: 0,
    percent: 0,
  };
  const explicitMsBudget = budget.msAllowed != null;
  // (a recheck keeps the original budget accounting and only ADDS the reviewer time it uses)
  const explicitRoundBudget = o.jobBudget.rounds != null && budget.roundsAllowed < maxRounds;

  const report: RecursiveReport = resume ?? {
    state: "running",
    rounds: [],
    checklist: null,
    results: [],
    openItems: [],
    budget,
    maxRounds,
    workerModel: deps.workerModel,
    reviewerModel: o.reviewerModel,
    checklistModel: o.checklistModel,
    notes: [],
    startedAt,
    stub: deps.stub || undefined,
  };
  if (resume) {
    report.state = "running";
    report.outcome = undefined;
    report.plainReason = undefined;
    report.finishedAt = undefined;
    report.userForced = undefined;
    report.awaitingApproval = undefined;
  } else if (deps.stub) {
    report.notes.push("STUB MODE: scripted worker/checklist/reviewer; no live model was used.");
  }

  const touch = () => {
    budget.percent = Math.min(
      100,
      Math.round(
        Math.max(
          budget.roundsUsed / budget.roundsAllowed,
          budget.msAllowed ? budget.msUsed / budget.msAllowed : 0,
        ) * 100,
      ),
    );
    try {
      deps.onUpdate?.(report);
    } catch {
      /* callbacks must not break the loop */
    }
  };

  const finish = (outcome: RecursiveOutcome, extraNote?: string): RecursiveReport => {
    report.state = "finished";
    report.outcome = outcome;
    report.finishedAt = now();
    const hold = report.rounds[report.rounds.length - 1]?.holdout;
    report.plainReason =
      outcome.status === "pass"
        ? hold && hold.ran > 0
          ? `All runnable checks passed, the scope guard passed, and nothing is left for a person to verify. Hidden end-to-end checks passed (${hold.passed}/${hold.ran}).`
          : "All runnable checks passed, the scope guard passed, and nothing is left for a person to verify."
        : plainReason(outcome.reason);
    if (extraNote) report.notes.push(extraNote);
    report.openItems = report.results
      .filter((r) => r.verdict !== "pass")
      .map((r) => {
        const it = report.checklist?.items.find((i) => i.id === r.id);
        return `${it?.text || r.id} [${r.verdict}]`;
      });
    const holdFails = hold?.results.filter((h) => !h.pass).length || 0;
    if (holdFails) {
      report.openItems.push(holdFails === 1 ? "A hidden end-to-end check failed" : `${holdFails} hidden end-to-end checks failed`);
    }
    touch();
    return report;
  };

  const overBudget = (): boolean => {
    if (budget.msAllowed != null && budget.msUsed >= budget.msAllowed) return true;
    return false;
  };
  const cancelled = () => Boolean(deps.isCancelled?.());
  const capReason = async (pass: "checklist" | "worker" | "reviewer"): Promise<string> => {
    if (!deps.spendGate) return "";
    try {
      return String((await deps.spendGate(pass)) || "");
    } catch {
      return "";
    }
  };
  const capStop = (pass: string, reason: string) =>
    finish(
      { status: "needs_you", reason: "budget_exceeded" },
      `Stopped before the ${pass} pass: this bot reached its spending cap (${reason}). No further agents were started.`,
    );

  // --- scope baseline (before any agent runs, AFTER the upstream pull) ---
  let baseline: ScopeBaseline = resume?.scopeBaseline ?? { head: "", dirty: {} };
  let upstreamInfo: { head: string; files: string[] } | undefined;
  if (resume) {
    if (!resume.scopeBaseline || !resume.checklist?.locked) {
      return finish({ status: "needs_you", reason: "evidence_unavailable" }, "Re-run check is not possible: the original scope baseline or locked checklist is missing.");
    }
    baseline = resume.scopeBaseline;
  } else if (deps.syncUpstream) {
    try {
      const sync = deps.syncUpstream(deps.repoCwd);
      upstreamInfo = sync.upstream;
      if (sync.note) report.notes.push(sync.note);
    } catch (e) {
      report.notes.push(`Upstream sync before the scope baseline failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!resume) {
    try {
      baseline = takeScopeBaseline(deps.repoCwd);
      if (upstreamInfo) baseline.upstream = upstreamInfo;
      if (!baseline.head) throw new Error("not a git repository");
      report.scopeBaseline = baseline;
    } catch (e) {
      return finish({ status: "needs_you", reason: "evidence_unavailable" }, `Scope baseline could not be taken: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (cancelled()) return finish({ status: "needs_you", reason: "cancelled" });

  // --- 1. checklist ---
  let checklist: Checklist;
  if (resume) {
    checklist = resume.checklist!;
  } else {
    const capC = await capReason("checklist");
    if (capC) return capStop("checklist", capC);
    const t0 = now();
    try {
      const out = await deps.roles.writeChecklist({ prompt, profileChecks: o.profileChecks, model: o.checklistModel });
      checklist = buildChecklist(out, { profileChecks: o.profileChecks, writerModel: o.checklistModel, allowedPaths: o.allowedPaths });
    } catch (e) {
      budget.msUsed += now() - t0;
      return finish({ status: "needs_you", reason: "worker_error" }, `Checklist writer failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    budget.msUsed += now() - t0;
    if (o.requireChecklistApproval && deps.approveChecklist) {
      report.checklist = checklist;
      const waitMs = Math.max(1, Math.floor(o.checklistApprovalTimeoutMs || DEFAULT_APPROVAL_TIMEOUT_MS));
      report.awaitingApproval = { since: now(), deadline: now() + waitMs };
      touch();
      const setT = deps.setTimer || ((fn, ms) => setTimeout(fn, ms));
      const clearT = deps.clearTimer || ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
      let timer: unknown;
      const TIMEOUT = Symbol("approval-timeout");
      try {
        const winner = await Promise.race([
          deps.approveChecklist(checklist),
          new Promise<typeof TIMEOUT>((resolve) => {
            timer = setT(() => resolve(TIMEOUT), waitMs);
          }),
        ]);
        if (winner === TIMEOUT) {
          report.awaitingApproval = undefined;
          return finish(
            { status: "needs_you", reason: "approval_timeout" },
            `The proposed checklist was not approved within ${Math.round(waitMs / 60_000)} minute(s). No worker was started.`,
          );
        }
        checklist = winner;
      } catch (e) {
        report.awaitingApproval = undefined;
        return finish({ status: "needs_you", reason: "cancelled" }, `Checklist approval did not complete: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (timer !== undefined) clearT(timer);
      }
      report.awaitingApproval = undefined;
    } else if (o.requireChecklistApproval) {
      report.notes.push("requireChecklistApproval was set but no approval channel is available in this build (Phase 2 UI); the checklist was locked without review.");
    }
    checklist = lockChecklist(checklist);
    report.checklist = checklist;
    report.results = initialResults(checklist);
    touch();
  }
  const results = new Map<string, ItemResult>(report.results.map((r) => [r.id, r]));
  const syncResults = () => {
    report.results = checklist.items.map((i) => results.get(i.id)!);
  };

  // --- 2. rounds ---
  let followUp: { failed: Array<{ id: string; text: string; evidence: string }> } | null = null;
  let prevFailedIds = new Set<string>();
  let firstWorkerMs: number | null = null;

  const firstRound = resume ? resume.rounds.length + 1 : 1;
  const lastRound = resume ? firstRound : maxRounds; // a recheck is exactly one reviewer pass
  for (let round = firstRound; round <= lastRound; round++) {
    if (cancelled()) return finish({ status: "needs_you", reason: "cancelled" });
    if (!resume && round > 1 && (overBudget() || budget.roundsUsed >= budget.roundsAllowed)) {
      return finish({ status: "needs_you", reason: "budget_exceeded" });
    }
    const rec: RoundRecord = {
      round,
      startedAt: now(),
      workerMs: 0,
      workerOk: false,
      workerPromptKind: resume ? "recheck" : followUp ? "failed_items" : "original",
      items: [],
      commandLog: [],
      blockedAttempts: 0,
      scope: { ok: true, offending: [] },
      rejected: [],
    };
    report.rounds.push(rec);
    if (!resume) budget.roundsUsed = round;
    touch();

    // Holdouts must not run next to an unsandboxed worker. Probe before the
    // worker so a missing or broken sandbox never starts one.
    if (!resume && deps.projectId) {
      let pre: HoldoutLoad;
      try {
        pre = readHoldoutsForJob(deps.projectId, deps.holdoutStoreDir, deps.repoCwd);
      } catch {
        pre = { scenarios: [], blocked: "Hidden end-to-end checks could not be read, so this round cannot pass." };
      }
      if (!pre.blocked && pre.scenarios.length) {
        const probe = probeSandbox(deps.guard?.bwrapPath);
        if (!probe.ok || !probe.bwrap) {
          return finish({ status: "needs_you", reason: "evidence_unavailable" }, sandboxUnavailableNote(probe.reason));
        }
      }
    }

    // worker (skipped on a recheck: the same locked checklist is re-checked against what is in the repo now)
    if (resume) {
      rec.workerOk = true;
    } else {
      const wPrompt = followUp
        ? buildWorkerFollowUpPrompt({ originalPrompt: prompt, failed: followUp.failed })
        : prompt;
      const capW = await capReason("worker");
      if (capW) return capStop("worker", capW);
      const w0 = now();
      let wr: WorkerResult;
      try {
        wr = await deps.roles.runWorker({ round, prompt: wPrompt, kind: rec.workerPromptKind as "original" | "failed_items" });
      } catch (e) {
        wr = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      rec.workerMs = now() - w0;
      rec.workerOk = wr.ok;
      rec.workerError = wr.error;
      budget.msUsed += rec.workerMs;
      if (firstWorkerMs == null) {
        firstWorkerMs = rec.workerMs;
        if (!explicitMsBudget) {
          budget.msAllowed = Math.max(minBudget, Math.round(firstWorkerMs * BUDGET_TIME_MULTIPLE));
        }
      }
      touch();
      if (cancelled()) return finish({ status: "needs_you", reason: "cancelled" });
      if (!wr.ok) return finish({ status: "needs_you", reason: "worker_error" }, wr.error ? `Worker error: ${wr.error}` : undefined);
      if (overBudget()) return finish({ status: "needs_you", reason: "budget_exceeded" });
      // Plan overlay: fold new plan steps into the checklist before review.
      if (deps.afterWorkerSeeds) {
        try {
          const seeds = (await deps.afterWorkerSeeds()) || [];
          if (seeds.length) {
            const before = new Set(checklist.items.map((i) => i.id));
            checklist = mergeSeedItemsIntoChecklist(checklist, seeds);
            report.checklist = checklist;
            for (const it of checklist.items) {
              if (!before.has(it.id) && !results.has(it.id)) {
                results.set(
                  it.id,
                  stampItemResult(it, {
                    id: it.id,
                    verdict: "unverified",
                    evidence: "Added from plan; pending review.",
                    round,
                  }),
                );
              }
            }
            syncResults();
            touch();
          }
        } catch {
          /* plan merge is best-effort */
        }
      }
    }

    // scope check (git only, no agent)
    const changed = changedSince(deps.repoCwd, baseline);
    let allowedSource: "option" | "checklist" | "prompt" | "none" = "none";
    let allowedNow: string[] = [];
    if (o.allowedPaths && o.allowedPaths.length) {
      allowedNow = o.allowedPaths;
      allowedSource = "option";
    } else if (checklist.allowedPaths && checklist.allowedPaths.length) {
      allowedNow = checklist.allowedPaths;
      allowedSource = "checklist";
    } else {
      allowedNow = derivePromptPaths(prompt, deps.repoCwd);
      if (allowedNow.length) allowedSource = "prompt";
    }
    const scope = evaluateScope(changed, allowedNow);
    scope.source = allowedSource;
    rec.scope = { ok: scope.ok, offending: scope.offending, note: scope.note, source: allowedSource, unverifiable: scope.unverifiable };
    results.set(SCOPE_ITEM_ID, {
      id: SCOPE_ITEM_ID,
      verdict: scope.unverifiable ? "unverified" : scope.ok ? "pass" : "fail",
      evidence: scope.unverifiable
        ? scope.note || "Scope could not be verified."
        : scope.ok
          ? `${changed.length} file(s) changed, all within scope${allowedSource === "prompt" ? " (allowed paths derived from the prompt: " + allowedNow.slice(0, 6).join(", ") + ")" : ""}${scope.note ? ` (${scope.note})` : ""}`
          : `Outside scope: ${scope.offending.join(", ")}`,
      round,
    });
    syncResults();
    touch();
    if (scope.unverifiable) {
      return finish(
        { status: "needs_you", reason: "evidence_unavailable" },
        `${scope.note} Set allowed paths on the job (or edit the checklist) so scope can be checked, or review the changes yourself.`,
      );
    }
    if (!scope.ok) {
      return finish({ status: "needs_you", reason: "scope_violation" }, `Out-of-scope paths: ${scope.offending.join(", ")}`);
    }

    if (deps.projectId) {
      let loaded: HoldoutLoad;
      try {
        loaded = readHoldoutsForJob(deps.projectId, deps.holdoutStoreDir, deps.repoCwd);
      } catch {
        loaded = { scenarios: [], blocked: "Hidden end-to-end checks could not be read, so this round cannot pass." };
      }
      if (loaded.blocked) {
        return finish({ status: "needs_you", reason: "evidence_unavailable" }, loaded.blocked);
      }
      if (loaded.scenarios.length) {
        const probe = probeSandbox(deps.guard?.bwrapPath);
        if (!probe.ok || !probe.bwrap) {
          return finish({ status: "needs_you", reason: "evidence_unavailable" }, sandboxUnavailableNote(probe.reason));
        }
        let snap;
        try {
          snap = snapshotWorktree(deps.repoCwd);
        } catch {
          return finish(
            { status: "needs_you", reason: "evidence_unavailable" },
            "The project tree could not be snapshotted before hidden end-to-end checks, so this round cannot pass.",
          );
        }
        const h0 = now();
        const holdResults: HoldoutRoundResult[] = [];
        let stop: "cancel" | "sandbox" | null = null;
        let sandboxDetail: string | undefined;
        try {
          for (const scenario of loaded.scenarios) {
            if (cancelled()) {
              stop = "cancel";
              break;
            }
            const exec: HoldoutExec = await runHoldoutScenario(scenario, deps.repoCwd, {
              bwrapPath: deps.guard?.bwrapPath,
              hiddenPaths: [holdoutStoreDir(deps.holdoutStoreDir)],
            });
            if ("sandboxUnavailable" in exec) {
              stop = "sandbox";
              sandboxDetail = exec.sandboxUnavailable;
              break;
            }
            holdResults.push(exec);
          }
        } finally {
          const restored = restoreWorktree(snap);
          snap.cleanup();
          if (!restored.ok) stop = stop ?? "sandbox";
          if (!restored.ok) sandboxDetail = "restore";
        }
        budget.msUsed += Math.max(0, now() - h0);
        if (sandboxDetail === "restore") {
          return finish(
            { status: "needs_you", reason: "evidence_unavailable" },
            "Hidden end-to-end checks changed the project tree and it could not be put back, so this round cannot pass.",
          );
        }
        if (stop === "cancel") return finish({ status: "needs_you", reason: "cancelled" });
        if (stop === "sandbox") {
          return finish({ status: "needs_you", reason: "evidence_unavailable" }, sandboxUnavailableNote(sandboxDetail));
        }
        const passed = holdResults.filter((r) => r.pass).length;
        rec.holdout = {
          ran: holdResults.length,
          passed,
          failed: holdResults.length - passed,
          results: holdResults.map((r) => (r.pass ? { id: r.id, pass: true } : { id: r.id, pass: false, reason: r.reason })),
        };
        touch();
      }
    }

    // reviewer: only open RUNNABLE items (passed items are locked, AC5)
    const openRunnable = checklist.items.filter((i) => {
      if (i.scopeGuard || i.kind === "MANUAL") return false;
      // a recheck re-verifies EVERY runnable item (the repo may have changed since an item passed)
      return resume ? true : results.get(i.id)?.verdict !== "pass";
    });
    for (const i of checklist.items.filter((x) => x.kind === "MANUAL")) {
      results.set(i.id, stampItemResult(i, { id: i.id, verdict: "unverified", evidence: "Needs a person to verify.", round }));
    }
    if (openRunnable.length) {
      if (cancelled()) return finish({ status: "needs_you", reason: "cancelled" });
      if (!resume && overBudget()) return finish({ status: "needs_you", reason: "budget_exceeded" });
      const capR = await capReason("reviewer");
      if (capR) return capStop("reviewer", capR);
      let models: string[] = [];
      try {
        models = await deps.availableModels();
      } catch {
        models = [];
      }
      const pick = pickReviewerModel({
        worker: deps.workerModel,
        setting: o.reviewerModel,
        preferDifferent: o.preferDifferentModel,
        available: models,
      });
      rec.reviewerModel = pick.model;
      report.reviewerModel = pick.model;
      if (pick.note) report.reviewerModelNote = pick.note;
      const rprompt = buildReviewerPrompt({
        originalPrompt: prompt,
        items: openRunnable,
        evidence: gitEvidence(deps.repoCwd, baseline, changed),
        evidenceTypes: o.evidence,
        strictness: o.strictness,
        round,
      });
      rec.reviewerPrompt = rprompt.slice(0, 24_000);
      touch();
      const r0 = now();
      const review = await runGuardedReview({
        repoCwd: deps.repoCwd,
        reviewerAgent: deps.roles.reviewerAgent,
        prompt: rprompt,
        model: pick.model,
        guard: {
          ...(deps.guard ?? {}),
          hiddenPaths: [holdoutStoreDir(deps.holdoutStoreDir), ...(deps.guard?.hiddenPaths || [])],
        },
        jobId: "job",
        round,
        workRoot: deps.workRoot,
        signal: deps.signal,
        checkRemote: deps.checkRemote,
        extraIgnore: deps.extraIgnore,
      }).catch((e: unknown) => ({
        ok: false as const,
        text: "",
        error: e instanceof Error ? e.message : String(e),
        commandLog: [],
        blockedAttempts: 0,
        worktreeChanged: false,
        sourceChanged: false,
        differences: [] as string[],
        linkedPaths: [] as string[],
        removedLinks: [] as string[],
        sandboxUnavailable: false,
        sandboxReason: undefined as string | undefined,
        durationMs: 0,
      }));
      rec.reviewerMs = now() - r0;
      budget.msUsed += rec.reviewerMs;
      rec.commandLog = review.commandLog;
      rec.blockedAttempts = review.blockedAttempts;
      rec.guardChecks = {
        worktreeChanged: review.worktreeChanged,
        sourceChanged: review.sourceChanged,
        differences: review.differences,
      };
      touch();
      if (cancelled()) return finish({ status: "needs_you", reason: "cancelled" });
      if (review.sandboxUnavailable) {
        rec.reviewerError = review.sandboxReason;
        return finish(
          { status: "needs_you", reason: "evidence_unavailable" },
          `Runners were NOT run (fail closed): ${review.sandboxReason || "no sandbox available"}. Install bubblewrap (bwrap) with user namespaces on the Home Base host to enable test/build checks.`,
        );
      }
      if (review.worktreeChanged || review.sourceChanged) {
        return finish({ status: "needs_you", reason: "scope_violation" }, `Reviewer guard check failed: ${review.differences.slice(0, 5).join("; ")}`);
      }
      if (!review.ok) {
        rec.reviewerError = review.error;
        return finish({ status: "needs_you", reason: "evidence_unavailable" }, `Reviewer failed: ${review.error}`);
      }
      const parsed = parseReviewerVerdicts(review.text, checklist.items, new Set(openRunnable.map((i) => i.id)));
      rec.rejected = [
        ...parsed.rejectedExtra.map((x) => `reviewer tried to add item "${x}" (ignored)`),
        ...parsed.rejectedManualPass.map((x) => `reviewer tried to pass MANUAL item ${x} (rejected)`),
      ];
      if (parsed.parseError) {
        rec.reviewerError = parsed.parseError;
      }
      for (const i of openRunnable) {
        const v = parsed.results.get(i.id);
        results.set(
          i.id,
          stampItemResult(
            i,
            v
              ? { id: i.id, verdict: v.verdict, evidence: v.evidence, blockedNeededWrite: v.blockedNeededWrite, round }
              : { id: i.id, verdict: "unverifiable", evidence: parsed.parseError || "reviewer returned no verdict for this item", round },
          ),
        );
      }
      syncResults();
    }
    rec.items = checklist.items.map((i) => ({ ...results.get(i.id)! }));
    touch();

    // decide
    const runnable = checklist.items.filter((i) => !i.scopeGuard && i.kind === "RUNNABLE");
    const failed = runnable.filter((i) => results.get(i.id)?.verdict === "fail");
    const unverifiable = runnable.filter((i) => results.get(i.id)?.verdict === "unverifiable");
    const manual = checklist.items.filter((i) => i.kind === "MANUAL");
    const holdoutFailed = (rec.holdout?.results || []).filter((h) => !h.pass);

    if (unverifiable.some((i) => results.get(i.id)?.blockedNeededWrite)) {
      return finish({ status: "needs_you", reason: "guard_blocked_needed_write" });
    }

    if (failed.length === 0 && holdoutFailed.length === 0) {
      if (unverifiable.length) {
        return o.strictness === "lenient"
          ? finish({ status: "needs_you", reason: "manual_items_open" }, "Lenient: runnable items the reviewer could not verify are left open, never counted as passed.")
          : finish({ status: "needs_you", reason: "evidence_unavailable" });
      }
      if (manual.length) return finish({ status: "needs_you", reason: "manual_items_open" });
      return finish({ status: "pass" });
    }

    if (resume) {
      const parts: string[] = [];
      if (failed.length) parts.push(`${failed.length} item(s) still fail`);
      if (holdoutFailed.length) parts.push(`${holdoutFailed.length} hidden end-to-end check(s) failed`);
      return finish(
        { status: "needs_you", reason: "max_rounds" },
        `Re-run check: ${parts.join("; ")}. No new worker run was started (a re-run only re-checks); edit the checklist, or send a follow-up to the agent.`,
      );
    }
    // some failed: stuck / max rounds / go again
    const failedIds = new Set<string>([
      ...failed.map((i) => i.id),
      ...holdoutFailed.map((h) => `holdout:${h.id}`),
    ]);
    if (o.stuckRule) {
      // Same item failing in `stuckThreshold` consecutive reviews.
      const repeat = [...failedIds].some((id) => prevFailedIds.has(id));
      if (o.stuckThreshold <= 2 && repeat) return finish({ status: "needs_you", reason: "stuck" });
      if (o.stuckThreshold > 2) {
        const streak = failStreak(report.rounds, [...failedIds]);
        if (streak >= o.stuckThreshold) return finish({ status: "needs_you", reason: "stuck" });
      }
    }
    prevFailedIds = failedIds;
    if (round >= maxRounds) return finish({ status: "needs_you", reason: "max_rounds" });
    if (budget.roundsUsed >= budget.roundsAllowed) {
      return finish({ status: "needs_you", reason: explicitRoundBudget ? "budget_exceeded" : "max_rounds" });
    }
    followUp = {
      failed: [
        ...failed.map((i) => ({ id: i.id, text: i.text, evidence: results.get(i.id)?.evidence || "" })),
        ...holdoutWorkerNotes(holdoutFailed),
      ],
    };
  }
  // unreachable (the loop always returns), but never end silently
  return finish({ status: "needs_you", reason: "max_rounds" });
}

function holdoutWorkerNotes(failed: Array<{ reason?: string }>): Array<{ id: string; text: string; evidence: string }> {
  if (!failed.length) return [];
  const n = failed.length;
  const timedOut = failed.some((h) => h.reason === "timeout");
  return [
    {
      id: "holdout",
      text: n === 1 ? "A hidden end-to-end check failed" : `${n} hidden end-to-end checks failed`,
      evidence: timedOut
        ? "At least one check timed out. The check itself is not shown."
        : "The check did not pass. The check itself is not shown.",
    },
  ];
}

function failStreak(rounds: RoundRecord[], ids: string[]): number {
  let streak = 0;
  for (let i = rounds.length - 1; i >= 0; i--) {
    const r = rounds[i]!;
    const failedHere = new Set(r.items.filter((x) => x.verdict === "fail").map((x) => x.id));
    for (const h of r.holdout?.results || []) if (!h.pass) failedHere.add(`holdout:${h.id}`);
    if (ids.some((id) => failedHere.has(id))) streak++;
    else break;
  }
  return streak;
}
