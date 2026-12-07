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
