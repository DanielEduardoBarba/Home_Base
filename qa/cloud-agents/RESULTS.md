# Cloud Agents QA

- QA branch: `qa/cloud-agents-tests`
- Head tested: `2ce66f36fe5f7747e2b1ce4debc444abe596410f`
- Product version: **1.27.2**
- Cursor base: local mock of the public API (`items`, `nextCursor`). No call to `api.cursor.com`.
- Developer `server/test/unit/cloud_agents.test.ts`: **21 pass** (the original 19 plus list paging and foreign credential redaction).
- Independent `qa/cloud-agents/ca.test.ts`: **16 pass**. Mock unit tests **6 pass**. Playwright 390 and 1280 **pass**. Release checks **5 pass**.

## CA table

| CA | Result | Evidence |
|---|---|---|
| CA1 | PASS | `aiProvider: grok` makes `GET /api/cloud-agents` 404 and drops the five tools. Settings stay 200. |
| CA2 | PASS | The qa key marker is absent from health, activity, runtime logs, and mock records. |
| CA3 | PASS | Skipped, 401, and network-failed checks refuse launch and follow-up with no further mock calls. A pass calls `GET /v1/agents?limit=1` and `GET /v1/me`. |
| CA4 | PASS | Protected heads and `workOnCurrentBranch: true` are `protected_branch` with zero mock calls. `startingRef: main` is a base and does not send `autoCreatePR` or `branchName`. |
| CA5 | PASS | Approved bot and MCP creates send `autoCreatePR: false` and `workOnCurrentBranch: false`. No merge. |
| CA6 | PASS | Empty allowlist and a URL off the list are `repo_not_allowed` with zero mock calls. |
| CA7 | PASS | `mcpServers`, `mode`, `delivery`, `env`, `repoUrl`, `startingRef`, and `autoCreatePR` are 400 `scope_pinned` with zero mock calls. Prompt-only follow-up sends `{ prompt: { text } }`. |
| CA8 | PASS | Missing cookie 401. Missing CSRF 403. Bad Origin 403. Any Authorization 403. Zero mock calls. |
| CA9 | PASS | Only the session cookie raises caps. MCP bearer and a bot write are 403 and the stored cap is unchanged. No settings tool. |
| CA10 | PASS | Default `maxConcurrent` is 0 and refuses a bot launch before Cursor and before a card. A second launch while one bot run is `RUNNING` is refused. Dan's launch still returns 201. |
| CA11 | PASS | Default `maxPerDay` is 0. After one bot launch, the next launch and follow-up are `daily_cap`. Cancel does not refund. A human launch does not spend. The next UTC day resets. |
| CA12 | PASS | `policy: auto` still parks a card. Deny records zero mock calls. Approve calls `POST /v1/agents` once. Dan's launch opens no card. |
| CA13 | PASS | Foreign detail, log, and status do not contain planted `sk-`, `ghp_`, `AKIA`, PEM, or JWT text. A registered bot secret is `[bot secret QA_TOKEN]`. Archived agents are labeled Archived. |
| CA14 | PASS | Key check, settings, denial, launch, follow-up, and cancel each append a row. The key-check detail is only `httpStatus` and `ok`. MCP cannot read activity. |
| CA15 | PASS | Playwright 390: list, then detail and log. 1280: list and detail side by side, list width 380, log open. Archived label visible. |
| CA-A | PASS | Dan's UI launch with both caps at 0 returns 201, parks no card, still needs the key check and allowlist, and can send `autoCreatePR: true`. |
| CA16 | PASS | The mock list body is `items` plus `nextCursor`. Home Base follows `nextCursor` onto a second page, and Dan's list includes an agent that existed only on that page, plus foreign agents, read-only. Bot and MCP list, status, follow-up, and cancel do not see foreign ids. |

## Extra checks

| Check | Result |
|---|---|
| List paging | PASS. Mock `GET /v1/agents?limit=100` returns `items` and `nextCursor`. The server issues a second request with `cursor` and Dan's list contains `bc-page-qa-0000`. |
| Secret shapes | PASS on foreign detail, log, and status for `sk-`, `ghp_`, `AKIA`, PEM, and JWT. |
| Key-check row | PASS. Detail keys are exactly `httpStatus` and `ok`. |
| homevisitor install | PASS. `build.sh` and `scripts/build-homevisitor.sh` use `bun install --frozen-lockfile` and have no unfrozen fallback. |
| `@cursor/sdk` | exactly `1.4.2` in `server/package.json`, `server/bun.lock`, and the installed package. No `1.5.5` or `1.3.1`. Cloud Agents does not import the SDK. |
| Boot health | `cloudAgents.keyCheck` is `unknown`, `cursorSdk` is `1.4.2`, `botApprovalHook` is present. |
| `app.ts` | No conflict markers. `botApprovalHook` remains on `/api/health` and `/api/version`. |
| VERSION | `1.27.2` |

## Findings

None.

## UNTESTED

A real Cursor key against `api.cursor.com`, including whether agents that were not started through this API appear in a live `GET /v1/agents`. The mock's `items` pages are the stand-in.

## Re-run against a new SHA

```bash
git fetch origin <sha>
git checkout qa/cloud-agents-tests
git merge --no-edit <sha>          # local only; do not push cloud_agents
cd server && bun install --frozen-lockfile && cd ..
HOMEBASE_HOME=$(mktemp -d) bun test server/test/unit/cloud_agents.test.ts
QA_CLOUD_AGENTS_RUN=1 bun test qa/cloud-agents/ca.test.ts qa/cloud-agents/mock/cursor-api.test.ts
bun test qa/cloud-agents/release-checks.test.ts
bun -e 'import { cloudAgentsFixtureHtml } from "./web/src/components/cloudAgentsLayout.ts"; await Bun.write("/tmp/qa-cloud-agents-scene.html", cloudAgentsFixtureHtml())'
cd qa/cloud-agents && bun install && QA_SCENE_HTML=/tmp/qa-cloud-agents-scene.html bunx playwright test
```

## Retest 1dcfd1d (Factory 10e4f4a merged into 2ce66f3)

- Head: `1dcfd1deb07de72e53f0a6f776c352b54faca565`
- VERSION: **1.29.0**
- Not merged into this branch. The suite ran in a detached worktree of that commit.
- No call to `api.cursor.com`.

### CA table

| CA | Result |
|---|---|
| CA1–CA16, CA-A | PASS |

Same evidence as the 2ce66f3 run: caps, approval, scope pin, scrub of `sk-` / `ghp_` / `AKIA` / PEM / JWT, key-check detail only `httpStatus` and `ok`, list `items` plus a followed `nextCursor`, Dan's uncapped launch. Playwright 390 and 1280 passed.

### Merge regression

| Check | Result | Evidence |
|---|---|---|
| Cloud Agents routes and tools | PASS | `GET`/`POST /api/cloud-agents` and settings are mounted. All five `homebase_cloud_agent_*` tools execute on the bot surface and the MCP surface. |
| AC24 weights | PASS | Two verified Build items, weights 1 and 99, report `percentVerified` 35, not 100. |
| Phase-1 hard-off | PASS | `autoMergeDevelopmentMain`, `autoStoreSubmit`, `spendWithoutAsking`, and `newPaidAccounts` PATCH with `confirmRestricted: true` return 403 and stay false. |
| autoMergeDevelopmentGrok | PASS | PATCH without confirm returns 409 and stays false. |
| Hidden Floor Manager | PASS | `GET /api/bots/<manager id>` returns 404. |
| Home dashboard | PASS | Chromium render of `HomeDashboard` shows Factory and Cloud Agents. Console errors: none. |

### Suites

| Suite | Result |
|---|---|
| Server unit (`bun test server/test/unit`) | 1075 pass, 197 skip, 43 fail |
| Factory unit (inside that run, plus the regression file) | PASS except `factory_gate_parity` “same shell hook payload”, which dies on the trusted-git path |
| `cloud_agents.test.ts` | PASS (included in the server run and the focused run) |
| Web (`bun test web/src`) | 291 pass |
| `tsc --noEmit` server and web | PASS |
| `@cursor/sdk` | exactly `1.4.2`. `server/bun.lock` has no `1.5.5` and no `1.3.1` |
| `build.sh` | server and homevisitor use `--frozen-lockfile` with no unfrozen fallback |
| Boot health | `version` 1.29.0, `cursorSdk` 1.4.2, `cloudAgents` present, `botApprovalHook` present |
| `app.ts` | no conflict markers |

The 43 server failures match base `328f638` on the checks that exist there: `bot_hooks` refuses because `git` is `/usr/bin/git` rather than the trusted-bin link, and “port already in use” does not throw. The other failures are git-command timeouts and the same trusted-git path. No new Cloud Agents or Factory assertion failed outside that environment class.

### Findings

None in the product. The server-unit failures are the expected bwrap / trusted-git / port environment.

### UNTESTED

A live `GET /v1/agents` with a real Cursor key, including agents that were not started through this API.
