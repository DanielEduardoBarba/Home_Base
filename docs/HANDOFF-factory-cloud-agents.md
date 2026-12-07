# Factory 1.28.0 and Cloud Agents 1.29.0

Public release note. No keys, host names, addresses, or private paths.

## Heads

Feature heads before this note. VERSION is unchanged by this commit.

| Role | SHA | VERSION |
| --- | --- | --- |
| factory_phase1 | `cc1938c90895abd8a5f3fb9ab8f59cdc3cdc4c60` | 1.28.0 |
| cloud_agents (merge of that factory head) | `793a6f79a04a2be7639967c5ba76e0b72bebf2bf` | 1.29.0 |
| 1.28.0 RC | `10e4f4a2794fd53b060d6dbfd4b6350a4b420dcb` | 1.28.0 |
| 1.29.0 RC | `1dcfd1deb07de72e53f0a6f776c352b54faca565` | 1.29.0 |
| Spec second-run fix | `161df8e5732fe7c99c6d274a319b7eab7fc5f6e9` | |
| New Floor refetches `/api/projects` on open | `cc1938c90895abd8a5f3fb9ab8f59cdc3cdc4c60` | |

`cc1938c90895abd8a5f3fb9ab8f59cdc3cdc4c60` is both the New Floor refetch and the 1.28.0 factory head. `793a6f79a04a2be7639967c5ba76e0b72bebf2bf` merges that head into the 1.29.0 RC. This note is committed on `factory_phase1` and then merged into `cloud_agents`.

## Passed

QA PASS on `10e4f4a2794fd53b060d6dbfd4b6350a4b420dcb`, on `1dcfd1deb07de72e53f0a6f776c352b54faca565` (QA harness `726f2011b735924ab5dc1ee44becaffb9310b477` on `qa/cloud-agents-tests`), and on `cc1938c90895abd8a5f3fb9ab8f59cdc3cdc4c60`. Ops READY as release candidates.

Gate parity with bwrap: 2 pass, 0 fail, three times, on `1dcfd1deb07de72e53f0a6f776c352b54faca565`.

This run, on the cloud agents merge `793a6f79a04a2be7639967c5ba76e0b72bebf2bf`:

| Check | Result |
| --- | --- |
| server `bun test test/unit` | 1162 pass, 157 skip, 0 fail. 7600 expects. 1319 tests, 158 files |
| `factory_*` | 104 pass, 0 fail. 1330 expects. 104 tests, 15 files |
| `cloud_agents.test.ts` | 21 pass, 0 fail. 279 expects. 21 tests, 1 file |
| `factory_gate_parity.test.ts` | 2 pass, 0 fail. 49 expects. 2 tests, 1 file |
| web `tsc --noEmit` | exit 0 |
| web `bun test` | 292 pass, 0 fail. 974 expects. 292 tests, 47 files |
| Playwright factory UX spec | 2 passed (phone and desktop) |

`factory_phase1` was not re-run in this session.

## Still open

- Live real-key checks via `scripts/live-checks/run.sh`. That path does not exist. The closest real script is `scripts/selfqa/run.sh`.
- Live `GET /v1/agents` with a real key.
- The Factory real-key run.
- QA retest of the New Floor refetch on the merged heads.
- Syncing the Home Base host checkout to the exact shipped commit so Dan only runs `./build.sh --deploy`.
- `registerItems` human-only gating, as a phase-2 item.

## Deploy order

Dan deploys 1.28.0 (`factory_phase1` head) first, then 1.29.0 (`cloud_agents` head). Rollback is to `safe-fallback-1.26.6`. Only Dan deploys.

## Standing rules

- No merges to `development_grok`, `development`, or `main` without Dan's yes.
- No deploys from this note.
- No force-push.
- No deletes.
- `@cursor/sdk` stays pinned at exactly `1.4.2`, with a frozen lockfile. The lockfile has no `1.5.5`.
- Cursor API keys are never in chat or the repo. Use a limited key, revoked after the live run, if a cloud VM is used.
