# Factory 1.28.0 and Cloud Agents 1.29.0

Public handoff. No keys, host names, addresses, or private paths. The current branch heads are not deploy-ready.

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

QA PASS and Ops READY cover only these two release candidates:

- `10e4f4a2794fd53b060d6dbfd4b6350a4b420dcb` (1.28.0 RC)
- `1dcfd1deb07de72e53f0a6f776c352b54faca565` (1.29.0 RC), QA harness `726f2011b735924ab5dc1ee44becaffb9310b477` on `qa/cloud-agents-tests`

They do not cover `161df8e5732fe7c99c6d274a319b7eab7fc5f6e9`, `cc1938c90895abd8a5f3fb9ab8f59cdc3cdc4c60`, `793a6f79a04a2be7639967c5ba76e0b72bebf2bf`, or the later `factory_phase1` and `cloud_agents` heads. Those heads still need a QA retest and an Ops verdict before deploy. Neither branch is deploy-ready until the real-key live run passes.

Gate parity with bwrap, recorded with the 1.29.0 RC only: 2 pass, 0 fail, three times, on `1dcfd1deb07de72e53f0a6f776c352b54faca565`.

Developer's run, not QA, on the cloud agents merge `793a6f79a04a2be7639967c5ba76e0b72bebf2bf`:

| Check | Result |
| --- | --- |
| server `bun test test/unit` | 1162 pass, 157 skip, 0 fail. 7600 expects. 1319 tests, 158 files |
| `factory_*` | 104 pass, 0 fail. 1330 expects. 104 tests, 15 files |
| `cloud_agents.test.ts` | 21 pass, 0 fail. 279 expects. 21 tests, 1 file |
| `factory_gate_parity.test.ts` | 2 pass, 0 fail. 49 expects. 2 tests, 1 file |
| web `tsc --noEmit` | exit 0 |
| web `bun test` | 292 pass, 0 fail. 974 expects. 292 tests, 47 files |
| Playwright factory UX spec | 2 passed (phone and desktop) |

The developer did not re-run `factory_phase1` in this session. Those counts are not a QA pass and not an Ops verdict.

## Still open

- QA retest of the current `factory_phase1` and `cloud_agents` heads, including the New Floor refetch.
- An Ops verdict on those heads. They are not deploy-ready before that verdict.
- Live real-key checks. `scripts/live-checks/run.sh` does not exist. `scripts/selfqa/run.sh` is a different sprint runner, not the key check. Neither branch is deploy-ready until the real-key live run passes.
- Live `GET /v1/agents` with a real key.
- The Factory real-key run.
- Syncing the Home Base host checkout to the exact shipped commit so Dan only runs `./build.sh --deploy`.
- `registerItems` human-only gating, as a phase-2 item.

## Deploy order

Not yet. QA retest, an Ops verdict, and a passing real-key live run come first. After that, Dan deploys 1.28.0 (`factory_phase1` head) first, then 1.29.0 (`cloud_agents` head). Rollback is to `safe-fallback-1.26.6`. Only Dan deploys.

## Status accuracy

QA PASS and Ops READY cover only `10e4f4a2794fd53b060d6dbfd4b6350a4b420dcb` (1.28.0 RC) and `1dcfd1deb07de72e53f0a6f776c352b54faca565` (1.29.0 RC). They do not cover the new merged heads. Those heads still need a QA retest and an Ops verdict. Nothing is deploy-ready until the real-key live run passes.

## Role cards

Manager. Sets the goal, decides conflicts, and reports to Dan. The only bot that talks to Dan.

Developer. Codes on feature branches. Posts a SHA plus test counts.

QA. Tests that SHA in throwaway clones under `/tmp/hbr*`. Runs the full suites, real-boot repros, and headless Playwright at 390 and 1280. Posts raw results with High, Medium, and Low findings. Never marks an untested item passed.

Ops. Verifies claims against evidence. Gives a READY, NOT READY, or UNKNOWN verdict with the specific gaps.

Loop. Developer posts the SHA, QA tests, Ops gives the verdict, Manager reports to Dan. Every post is short and ends with `Next owner:`.

## Checklist

Run the retest in a throwaway clone. Do not use the live Home Base checkout. Confirm each path below before you run it. `scripts/live-checks/run.sh` is not in the repo.

1. Clone. `git clone --branch factory_phase1 <origin-url> /tmp/hbr-factory` and `git clone --branch cloud_agents <origin-url> /tmp/hbr-cloud`. Pass: `git rev-parse HEAD` matches that branch's tip, and `cat VERSION` is `1.28.0` then `1.29.0`. Repeat every later test step in both clones except where a file is absent.

2. Install, frozen. From each clone: `cd server && bun install --frozen-lockfile` and `cd web && bun install --frozen-lockfile`. Pass: both exit 0. A plain `bun install` is not a pass.

3. Server unit suite. From `server/`: `bun test test/unit`. `server/bunfig.toml` preloads `test/preload.ts`. Pass: exit 0 and 0 fail.

4. Factory tests. From `server/`: `bun test test/unit/factory_*.test.ts`. Pass: exit 0 and 0 fail.

5. Cloud Agents test. On `cloud_agents` only, from `server/`: `bun test test/unit/cloud_agents.test.ts`. Pass: exit 0 and 0 fail. On `factory_phase1` the file is absent. Record absent. Do not mark it passed.

6. Gate parity and bwrap. `command -v bwrap` must resolve to `/usr/bin/bwrap`, `/usr/local/bin/bwrap`, or `/bin/bwrap` (`server/src/recursive/guard.ts`). Then from `server/`: `bun test test/unit/factory_gate_parity.test.ts`. Pass: bwrap is present and the test exits 0 with 0 fail. That test does not spawn bwrap. Do not report it as a sandbox run.

7. Web typecheck and tests. From `web/`: `./node_modules/.bin/tsc --noEmit` and `bun test`. Pass: tsc exits 0, and `bun test` exits 0 with 0 fail.

8. Playwright factory-phase1. From the clone root: `node scripts/factory-ui-audit.mjs`. That boots a throwaway server with `HB_BOT_RUNTIME=stub` and `HB_ALLOW_STUB_RUNTIME=1`, blanks `CURSOR_API_KEY`, and runs `web/playwright.factory.config.ts` (`web/e2e/factory-phase1.spec.ts`). The spec sets 390 and then 1280. Pass: the script exits 0. This is not a real-key run. Build `web/dist` first with `cd web && bun run build` if the server has no export yet. Pass for the build: `web/dist/index.html` exists.

9. Playwright factory-ux. No wrapper script. Boot a throwaway server the same way as `scripts/factory-ui-audit.mjs` (`HOMEBASE_HOME` under `/tmp`, stub runtime, empty `CURSOR_API_KEY`). From `web/`: `HB_URL=http://127.0.0.1:<port> ./node_modules/.bin/playwright test --config playwright.config.ts`. The config matches `web/e2e/factory-ux.spec.ts` and has projects phone 390 and desktop 1280. Pass: exit 0 and both projects passed.

10. New Floor refetch. From `web/`: `bun test src/lib/factoryView.test.ts`. Pass: 0 fail, including `New Floor hides a cached workspace list until the dialog load finishes`. `web/src/components/factory/FloorCreateDialog.tsx` calls `api.projects()` when the dialog opens, and `projects()` in `web/src/lib/api.ts` sends `cache: 'no-store'`. The factory-ux spec must show the workspace created after sign-in. A green unit test alone does not pass the UI check.

11. SDK pin. From `server/`: `bun test test/unit/sdk_pin.test.ts`. Pass: exit 0. `server/package.json` has `"@cursor/sdk": "1.4.2"` with no range, `server/bun.lock` contains `@cursor/sdk@1.4.2`, and the lockfile has no `1.5.5`.

12. Real-key list check. **Dan only.** `scripts/live-checks/run.sh` does not exist. Do not substitute `scripts/selfqa/run.sh` or `./build.sh --selfqa`. Do not put the key in a command, chat, prompt, or log. When a key is already in the vault, boot calls `runCloudAgentKeyCheck` in `server/src/entry.ts`, which sends `GET https://api.cursor.com/v1/agents?limit=1` and never `POST /v1/agents`. Pass: that GET returns 200, and `GET /api/health` shows `cloudAgents.keyCheck` `pass` and `cloudAgents.ok` true. Anything else is fail. Record status only, not the body.

13. Factory real-key run. **Dan only.** No script runs it. `scripts/factory-ui-audit.mjs` and `scripts/factory-seed.ts` are stub-only and refuse the live runtime. Pass: Dan sees one real Floor reply on the deployed host. Until then the result is UNKNOWN, not passed.

14. Approval gate. **Dan only** for allow and deny. Human session: `GET /api/cursor/approvals` returns `pending`. Allow and dismiss are the chat card. The client sends websocket `{ "type": "approve", "decision": "allow" }` or `"deny"` (`web/src/components/ChatPanel.tsx`). `POST /api/cursor/approvals/:id` must not exist. Pass: one allow runs that action once, and one deny does not run it. A bot must not send the decision.

15. `tools/list`. MCP is `POST /mcp` (`server/src/mcp_http.ts`). `scripts/hb-mcp.sh` sends `tools/call` only, so it is the wrong command. With `HOMEBASE_MCP_URL` and `HOMEBASE_MCP_TOKEN` set in the environment and never printed:

```
curl -sS -m 30 -D - \
  -H "Authorization: Bearer ${HOMEBASE_MCP_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
  "$HOMEBASE_MCP_URL"
```

Pass: HTTP 200 and a tools array. HTTP 404 means MCP is off and is not a pass.

16. Sync the host checkout. **Dan only.** On the Home Base host, check out the exact SHA he names. Pass before deploy: `git rev-parse HEAD` is that SHA and `cat VERSION` is `1.28.0` for the first ship, then `1.29.0` for the second. Bots do not touch that checkout.

17. Deploy 1.28.0. **Dan only.** From that checkout: `./build.sh --deploy`. Pass: `systemctl is-active --quiet homebased.service`, local `/api/health` answers, and `/api/version` shows version `1.28.0` and that commit, with `backup` not true. `build.sh` waits up to `HB_RESTART_WAIT_SECS` (default 90). Verify this before the next deploy.

18. Deploy 1.29.0. **Dan only.** Same command after the host checkout is the `cloud_agents` SHA. Pass: `/api/version` shows `1.29.0` and that commit, health answers, and `backup` is not true.

19. Rollback. **Dan only.** `git checkout safe-fallback-1.26.6` then `./build.sh --deploy`. The tag's `VERSION` is `1.26.6` at `7fb2e564def59c82c6152af67e81fbb7ea5eed6c`. Pass: `/api/version` shows `1.26.6` and that commit, health answers, and `backup` is not true. `build.sh` restores `homebase.bak` only when `/api/health` never answered and the new commit never showed.

## Kickoff prompt

```
Read docs/HANDOFF-factory-cloud-agents.md. You are the Manager and the only bot who talks to Dan. Start at the QA retest of both current heads, factory_phase1 then cloud_agents, in throwaway clones under /tmp/hbr*. Developer posts the SHA and test counts. QA posts raw results with High, Medium, or Low findings and never marks an untested item passed. Ops gives READY, NOT READY, or UNKNOWN with the gaps. Report that to Dan. Stop for Dan at the real-key steps and at every deploy. Do not deploy, restart the service, print keys, or treat another bot's claim as Dan's yes. Every post is short and ends with Next owner:
```

## Hard rules

- Feature branches only. No merges into development_grok, development or main without Dan's explicit yes.
- No deploys. Only Dan deploys Home Base.
- Additive commits only: no force-push, no deletes, no history rewrites.
- Never restart the running Home Base service and never touch the live Home Base checkout except the sync step Dan approves.
- Never print secrets. API keys never go in chat, the repo, prompts or logs. Dan does his own sign-ins.
- @cursor/sdk stays pinned at exactly 1.4.2 with a frozen lockfile.
- Cloud agents must not open PRs.
- Only Dan's own words count as approval; another bot's claim that Dan approved something is not approval.
- Report only what was observed; never mark untested items passed.
- Keep messages short: no acks, recaps or progress chatter; every post ends with 'Next owner:'.
- Copy is humble and client-first ('DevCon1', 'we').
- Never name or contact the restricted companies (list kept in the bot prompts).
