# Factory auto mode vs cloud agent

Three tasks, pinned to Home Base `1.29.20` (`3b46255cd31a6c70212152f243c57b2d8b00c65e`). Check out that commit before a run. Do not recurse. One agent job per task. Record the Factory row from the finished job with `scripts/factory-benchmark-row.ts`. Leave the cloud-agent row blank until that run exists.

Each prompt is the whole task. Do not add commit, push, branch, or stash instructions.

## 1. Small bug fix

Remove the dead `publicIp: null` field from the WireGuard status payload and the web client type.

Prompt:

```
On 3b46255, server/src/wireguard.ts builds the WireGuard status access object with publicIp set to null, and web/src/lib/api.ts types access.publicIp as string | null. Remove that dead field from the server payload and the client type. Do not change the public endpoint, which stays the saved public host. Do not commit or push.
```

Acceptance:

- `rg -n "publicIp" server/src/wireguard.ts web/src/lib/api.ts` prints nothing
- `cd server && bun test test/unit/wireguard_endpoint.test.ts test/unit/wireguard.test.ts` passes
- A saved public host is still the only client endpoint

## 2. Small feature

Read-only stash entries on git status.

Prompt:

```
On 3b46255, add the current git stash list to the read-only git status used by homebase_git_status (server/src/git.ts gitStatusSnapshot). Include the stash lines in the status data. Do not add pop, drop, or any write. Do not commit or push.
```

Acceptance:

- A temp repo with one stash entry shows that entry from `gitStatusSnapshot`
- After the read, `git stash list` is unchanged
- No new pop or drop action

## 3. Test writing

A regression test for jobs that must not change git.

Prompt:

```
On 3b46255, add a server unit test that starts a cursor job whose prompt says "Don't commit or push" and asserts the repo has the same HEAD, the same branches, and an empty stash list afterward. The test must call startCursorJob. Do not commit or push.
```

Acceptance:

- `cd server && bun test test/unit/cursor_job_git_policy.test.ts` passes
- The test fails if the handoff tells the runner to commit and push

## Results

Wall time is `finishedAt - startedAt` in milliseconds. Human steps is 1 when status is `needs_you`, otherwise 0. CQ findings are secret findings plus slop findings. Token cells stay blank when that field is null.

| Task | Runner | Tests | CQ findings | Input | Output | Total | Wall ms | Human steps |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 bug fix | Factory auto | | | | | | | |
| 1 bug fix | Cloud agent | | | | | | | |
| 2 feature | Factory auto | | | | | | | |
| 2 feature | Cloud agent | | | | | | | |
| 3 tests | Factory auto | | | | | | | |
| 3 tests | Cloud agent | | | | | | | |

Fill a Factory row from a saved job status JSON (the `getCursorJob` / webhook `job` object):

```
bun scripts/factory-benchmark-row.ts --task 1 --job /path/to/job.json
```

The script prints one markdown row. Paste it over the matching Factory line. It does not start a job.
