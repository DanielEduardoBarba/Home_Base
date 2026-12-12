# Factory efficiency and code quality

Dan approves this once. Each Factory job uses fewer runs, and it is not marked done until Code Quality has read that job's diff.

**Hard constraint.** No recursion. No recursive mode, no sub-agents, no job that starts a job. `defaultForNewChats` stays `false`. This plan does not flip that flag or call the recursive engine.

## Problem

A Factory job can spend several model runs, and the Floor shows bot-window spend rather than that job's cost. `done` means the assistant wrote text. Nothing reads the diff for slop or secrets first.

## Baseline

- Usage is already stored. `usageFromCliResult` (`server/src/cursor_job_usage.ts:49`) reads `run.wait()` `usage.inputTokens`, `outputTokens`, `totalTokens`, and `model`. The runner calls it from `noteCliUsage` (`server/src/cursor.ts:4398`, at `cursor.ts:4907`). The field is `CursorJob.usage` (`server/src/cursor_jobs.ts:205`) via `recordCursorJobUsage` (`cursor_jobs.ts:1448`). A missing CLI field stays null.
- The Floor ignores it. `floorSpend` (`server/src/factory/routes.ts:125`) sums `getBotSpend` for seat bots.
- `done` is text-only. `evaluateIdleJobOutcome` (`cursor_jobs.ts:990`) returns `done` when there is no error and the summary is non-empty. `finishIdleJob` (`cursor_jobs.ts:1013`) calls `finishJob`, which stores `gitTip` (`cursor_jobs.ts:963`) and does not scan it.
- Extra runs still exist. An omitted mode becomes `recursive` when `defaultForNewChats` is true (`cursor_jobs.ts:1186`), which runs checklist, worker, and reviewer (`cursor_jobs.ts:2321`). The install default is off (`server/src/recursive/settings.ts:58`). The Auditor may request a fix twice (`server/src/factory/auditor.ts:29`). One project, one active job (`cursor_jobs.ts:1173`).
- No Code Quality role. Stages are `server/src/factory/routes.ts:40`. Special roles are `floor_manager` and `auditor` (`server/src/factory/bots.ts:25`). The Auditor is outside the 12 seats (`server/src/bots.ts:887`).

## Design

No new process, port, or service. One `run.wait()` on the existing cursor-job path.

**Efficiency.** A job whose project is a Floor bot (`factoryFloorId` set) always runs as `agent`, even if the caller passed `recursive` or the settings flag would select it. That start does not call `launchRecursiveJob`. Floor cost is the sum of those jobs' `usage`. A null total stays null and is left out of the sum. Existing `spend` is unchanged. Optional `maxTokensPerJob` (unset means no cap) flags a finished job whose `totalTokens` is a number over the cap. Null is not over. The flag does not start a run.

**Code Quality.** One hidden `code_quality` bot per Floor, created with the Floor, excluded from the 12 seats like the Auditor. It does not edit the repo and does not start a Cursor run. The check runs in `finishIdleJob` only for a Floor-bot project whose outcome would be `done`.

One diff: `git diff` from `startingSha` (`git rev-parse HEAD` at start, same owner rules as `gitTip`) to the tree at finish. `gitleaks` reads that diff only (temp patch under the runtime dir, mode `0600`, removed in `finally`). A local scan of added lines flags debug prints (`console.log`, `print(`, `debugger`), empty `catch` bodies, new tests that only assert `true`, and a block copied twice in the diff. Those are the only slop rules.

Secret, slop, or a missing `gitleaks` binary stores the report and finishes `needs_you`. An empty or clean diff finishes `done`. A human (Factory cookie, CSRF, same-origin) may `POST` slop finding ids. A secret id is refused. Accepting the last open slop id sets `done` and starts no job. The bot chat gets one system note and no model turn.

## Data and API

- `CursorJob.startingSha?: string`.
- `CursorJob.codeQuality?: { ok: boolean; reason: "pass" | "empty" | "secret" | "slop" | "gitleaks_missing"; secrets: Finding[]; slop: Finding[]; at: number }`. `Finding` is `{ id, path, line, rule, text }`, scrubbed and capped. No secret value is stored.
- `FloorSettings.codeQualityEnabled` defaults to `true` (`false` skips the gate). `maxTokensPerJob?: number` stays unset.
- Floor GET adds `jobUsage: { jobs: Array<{ id, status, usage }>; inputTokens; outputTokens; totalTokens; complete }`. `complete` is false if any job total is null. Nulls are not stored as `0`.
- Job status and `homebase_cursor_job_status` also return `codeQuality` and `startingSha`.
- `POST /api/projects/:projectId/cursor-jobs/:jobId/code-quality/accept` body `{ ids: string[] }`.

## Phases

1. Force `agent` on Floor starts. Save `startingSha`. Add `jobUsage`. `done` unchanged.
2. Diff gate in `finishIdleJob`. Create the bot. `needs_you` on secret, slop, or a missing binary.
3. Show `usage` and `codeQuality` on the existing job card. Add the accept POST.

## Acceptance

1. A Floor-bot `startCursorJob` with mode omitted, `recursive`, or `defaultForNewChats: true` does one agent run, `job.mode === "agent"`, and no recursive state.
2. `job.usage` matches the CLI result. No `usage` object stores all four fields as null.
3. Floor `jobUsage.totalTokens` sums numeric totals only. A null total sets `complete` false and is not added.
4. A gitleaks hit, `console.log`, or empty `catch` in the diff finishes `needs_you` with `reason` `secret` or `slop`, not `done`.
5. A clean diff finishes `done` with `codeQuality.ok`. No `gitleaks` binary finishes `needs_you` / `gitleaks_missing`.
6. Accepting slop ids, then the last one, yields `done`. A secret id returns 400 and stays `needs_you`.
7. A non-Floor job with `console.log` in the diff still finishes `done` and has no `codeQuality`.
8. The gate and the accept route start zero cursor jobs. `defaultForNewChats` stays false.

## Tests

Call `startCursorJob` and `finishIdleJob`. Stub only `run.wait()` and the `gitleaks` argv. Assert with `getCursorJob`, `homebase_cursor_job_status`, and the Floor GET. One test uses a temp git repo and expects `needs_you`. One test expects `deps.runner` to be called once.

## Risks

A dirty tree at start includes work the job did not do, so the scan is limited to `startingSha`. Gitleaks false positives block `done` until the diff changes. The slop rules miss judgment calls and can flag a deliberate log. `needs_you` is reused and does not start the recursive loop.

## Out of scope

Recursive mode, sub-agents, and a job starting a job. Changing `defaultForNewChats`. An LLM review or an auto-fix. Auditor retries. Files outside the job diff. A new service, daemon, or port. Inventing tokens when the CLI sent null. Uploading diffs or storing secret values. Counting `code_quality` toward the 12 seats. Cloud Agents.
