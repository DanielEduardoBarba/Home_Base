# Factory efficiency and code quality

Dan approves this once. Each Factory job uses fewer runs, and it is not marked done until Code Quality has read that job's diff, including new untracked files.

**Hard constraint.** No recursion. No recursive mode, no sub-agents, no job that starts a job. `defaultForNewChats` stays `false`. This plan does not flip that flag or call the recursive engine.

The Code Quality bot Dan asked for became a step with no model, which Dan approves at sign-off.

## Problem

A Factory job can spend several model runs, and the Floor shows bot-window spend rather than that job's cost. `done` means the assistant wrote text. A plain `git diff` also misses untracked files, so a new file with a secret never enters the check.

## Baseline

- Usage is already stored. `usageFromCliResult` (`server/src/cursor_job_usage.ts:49`) reads `run.wait()` `usage.inputTokens`, `outputTokens`, `totalTokens`, and `model`. The runner calls it from `noteCliUsage` (`server/src/cursor.ts:4398`, at `cursor.ts:4907`). The field is `CursorJob.usage` (`server/src/cursor_jobs.ts:205`) via `recordCursorJobUsage` (`cursor_jobs.ts:1448`). A missing CLI field stays null.
- The Floor ignores it. `floorSpend` (`server/src/factory/routes.ts:125`) sums `getBotSpend` for seat bots.
- `done` is text-only. `evaluateIdleJobOutcome` (`cursor_jobs.ts:990`) returns `done` when there is no error and the summary is non-empty. `finishIdleJob` (`cursor_jobs.ts:1013`) calls `finishJob`, which stores `gitTip` (`cursor_jobs.ts:963`) and does not scan it.
- Extra runs still exist. An omitted mode becomes `recursive` when `defaultForNewChats` is true (`cursor_jobs.ts:1186`), which runs checklist, worker, and reviewer (`cursor_jobs.ts:2321`). The install default is off (`server/src/recursive/settings.ts:58`). One project, one active job (`cursor_jobs.ts:1173`).
- No Code Quality step. Stages are `server/src/factory/routes.ts:40`. `factory/bots.ts` and the 12-seat cap stay as they are (`server/src/bots.ts:887`).

## Coding standard

Slop rules point here. Style: match the surrounding file, and do not paste the same block twice. Error handling: no swallowed errors and no catch-all that hides the failure. No debug prints.

## Design

No new process, port, service, or bot. One `run.wait()` on the existing cursor-job path. `factory/bots.ts` and the seat count do not change.

**Efficiency.** A job whose project is a Floor bot (`factoryFloorId` set) always runs as `agent`, even if the caller passed `recursive` or the settings flag would select it. That start does not call `launchRecursiveJob`. Floor cost is the sum of those jobs' `usage`. A null total stays null and is left out of the sum. Existing `spend` is unchanged. Optional `maxTokensPerJob` (unset means no cap) flags a finished job whose `totalTokens` is a number over the cap. Null is not over. The flag does not start a run.

**Code Quality.** A plain function, called from `finishIdleJob` only for a Floor-bot project whose outcome would be `done`. It does not start a Cursor run. The job chat gets one system note with the same report and no model turn. The Floor shows a visible Code Quality step: `pass`, or `needs_you` with the reasons.

The diff includes untracked files that are not ignored, and it never touches the real index. Copy `.git/index` to a temp file, set `GIT_INDEX_FILE` to that copy, run `git add -N` only there on untracked paths that are not ignored, diff that index, and delete the temp file in `finally`. Do not run `git add -N` on the real index. Ignored files stay out. The range is `startingSha` (`git rev-parse HEAD` at start, same owner rules as `gitTip`) to the tree at finish. `gitleaks` reads that diff only (temp patch under the runtime dir, mode `0600`, removed in `finally`).

Added lines are checked against the standard: debug prints (`console.log`, `print(`, `debugger`), a swallowed error (empty `catch`, or a catch-all that drops the error), a new test that only asserts `true`, and 6 or more identical added lines.

Secret, slop, or a missing `gitleaks` binary stores the report and finishes `needs_you`. An empty or clean diff finishes `done` and the step shows `pass`. A human (Factory cookie, CSRF, same-origin) may `POST` slop finding ids. A secret id is refused. Accepting the last open slop id sets `done`. That POST starts no job.

## Data and API

- `CursorJob.startingSha?: string`. `CursorJob.codeQuality?: { ok: boolean; reason: "pass" | "empty" | "secret" | "slop" | "gitleaks_missing"; secrets: Finding[]; slop: Finding[]; at: number }`. `Finding` is `{ id, path, line, rule, text }`, scrubbed and capped. No secret value is stored.
- `FloorSettings.codeQualityEnabled` defaults to `true` (`false` skips the gate). `maxTokensPerJob?: number` stays unset.
- Floor GET adds `jobUsage` (per-job `usage`, numeric totals only, `complete: false` when any total is null) and `codeQuality: { status: "pass" | "needs_you"; reasons: string[] }` for the step. Nulls are not stored as `0`.
- Job status and `homebase_cursor_job_status` also return `codeQuality` and `startingSha`.
- `POST /api/projects/:projectId/cursor-jobs/:jobId/code-quality/accept` body `{ ids: string[] }`.

## Phases

1. Force `agent` on Floor starts. Save `startingSha`. Add `jobUsage`. `done` unchanged.
2. Call the check from `finishIdleJob`, using the temp index only. `needs_you` on secret, slop, or a missing binary. System note on the job chat.
3. Show the Code Quality step, `usage`, and the accept POST on the Floor and the existing job card.

## Acceptance

1. A Floor-bot `startCursorJob` with mode omitted, `recursive`, or `defaultForNewChats: true` does one agent run, `job.mode === "agent"`, and no recursive state.
2. `job.usage` matches the CLI result. No `usage` object stores all four fields as null. Floor `jobUsage` sums numeric totals only.
3. A new untracked file that is not ignored, containing a planted fake key, is included in the diff and finishes `needs_you` with `reason` `secret`. `git status --porcelain` is identical before and after the check.
4. `console.log`, an empty `catch`, or 6 identical added lines finishes `needs_you` with `reason` `slop`. Five identical added lines do not trip the duplicate rule.
5. A clean diff finishes `done` and the Floor step is `pass`. No `gitleaks` binary finishes `needs_you` / `gitleaks_missing`.
6. Accepting the last slop id yields `done`. A secret id returns 400. A non-Floor job with `console.log` still finishes `done` and has no `codeQuality`.
7. The check and the accept route start zero cursor jobs. `factory/bots.ts` and the seat cap are unchanged. `defaultForNewChats` stays false.

## Tests

Call `startCursorJob` and `finishIdleJob`. Stub only `run.wait()` and the `gitleaks` argv. Assert with `getCursorJob`, `homebase_cursor_job_status`, and the Floor GET. One test writes an untracked file with a fake key in a temp repo, expects `needs_you` / `secret`, and expects `git status --porcelain` unchanged. One test expects `deps.runner` once.

## Risks

A dirty tree at start includes work the job did not do, so the scan is limited to `startingSha` plus untracked non-ignored files in the temp index. Gitleaks false positives block `done` until the diff changes. The slop rules can flag a deliberate log. `needs_you` is reused and does not start the recursive loop.

## Out of scope

Recursive mode, sub-agents, and a job starting a job. Changing `defaultForNewChats`. A Code Quality bot, a new seat, or any edit to `factory/bots.ts`. An LLM review or an auto-fix. Files that gitignore already excludes. A new service, daemon, or port. Inventing tokens when the CLI sent null. Uploading diffs or storing secret values. Cloud Agents.
