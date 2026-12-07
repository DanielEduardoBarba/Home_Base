# Cloud Agents QA

- QA branch: `qa/cloud-agents-tests`
- Head tested: `e4d246baa687d03fc9549ec43a6e9c2ad8fedd15` (merge of `376627f` into `2e9ffb8`)
- Product version: **1.27.2**
- Cursor base: local mock. No call to `api.cursor.com`. The production URL is the constant `https://api.cursor.com`; tests redirect it with `_setCloudAgentFetchForTests`.
- Developer file `server/test/unit/cloud_agents.test.ts`: **19 pass**. Those tests stub Cursor as `{ agents: [...] }`.
- Independent suite `qa/cloud-agents/ca.test.ts` talks to that same server through a mock of the public API (`items`, `nextCursor`, run `result`). Playwright: 390 and 1280 pass.

## CA table

| CA | Result | Evidence |
|---|---|---|
| CA1 | PASS | `aiProvider: grok` makes `GET /api/cloud-agents` 404 and drops the five `homebase_cloud_agent_*` tools. Settings stay 200. Restoring `cursor` exposes the route again. |
| CA2 | PASS | After a launch whose prompt contained the qa key marker, `/api/health`, activity, runtime logs, and mock request records did not contain it. |
| CA3 | PASS | Skipped check, HTTP 401, and a dropped socket all leave `keyCheck: fail` and refuse launch and follow-up with no further mock calls. A 200 list check calls `GET /v1/agents?limit=1` and `GET /v1/me`. |
| CA4 | PASS | `branch`, `branchName`, `head`, `targetBranch` set to development, development_grok, main, or master, and `workOnCurrentBranch: true`, return `protected_branch` with zero mock calls. `startingRef: main` is accepted as a base and does not send `autoCreatePR` or `branchName`. |
| CA5 | PASS | Approved bot and MCP creates sent `autoCreatePR: false` and `workOnCurrentBranch: false`. No merge request was recorded. |
| CA6 | PASS | Empty allowlist and a URL off the list return `repo_not_allowed` with zero mock calls. |
| CA7 | PASS | Follow-ups carrying `mcpServers`, `mode`, `delivery`, `env`, `repoUrl`, `startingRef`, or `autoCreatePR` are HTTP 400 `scope_pinned` and the tool returns the same code. Zero mock calls. A prompt-only follow-up sends `{ prompt: { text } }` only. |
| CA8 | PASS | Missing cookie 401. Missing CSRF 403 `csrf`. Bad Origin 403 `csrf_origin`. Any Authorization 403 `bearer_forbidden`. Zero mock calls. |
| CA9 | PASS | The session cookie can raise caps. An MCP bearer on `PUT /api/cloud-agents/settings` is 403 and the stored cap is unchanged. `updateCloudAgentSettings(..., "bot")` throws. No settings tool is registered. |
| CA10 | PASS | Default `maxConcurrent` is 0. A bot launch is `concurrency_cap` before any mock call and before a card. With the cap at 1 and a bot run `RUNNING`, a second bot/MCP launch is refused the same way. Dan's `POST /api/cloud-agents` still returns 201. |
| CA11 | PASS | Default `maxPerDay` is 0 and refuses before a card. After one approved bot launch, the next bot launch and follow-up are `daily_cap`. Cancel leaves `spentToday` at 1. A human launch does not spend. The counter is 0 on the next UTC day. |
| CA12 | PASS | `policy: auto` still parks a card. Denying it records zero mock calls. Approving a bot card calls `POST /v1/agents` once. A human launch opens no card. |
| CA13 | FAIL | A registered bot secret is rewritten to `[bot secret QA_TOKEN]`. `GET` of an archived foreign agent is `status: ARCHIVED`, `statusLabel: Archived`, `archived: true`, and `CloudAgentsTab` renders the word Archived. Foreign detail and log still return the planted `sk-` / `ghp_` / `AKIA` text from the run `result`. `scrubCloudText` does not treat those shapes as secrets. |
| CA14 | PASS | One row each for key check, settings, denial, launch, follow-up, and cancel. The key-check detail is `httpStatus`, `ok`, `keyKind` only (no key, no email). MCP `GET /api/activity` is 403. |
| CA15 | PASS | Playwright phone 390: list visible, detail hidden until the row is opened, then detail and log, Back returns to the list. Desktop 1280: list and detail side by side, list width 380, log visible. Archived label visible. This drives the CSS `CloudAgentsTab` injects. |
| CA-A | PASS | Dan's UI launch with both caps at 0 returns 201, parks no card, still needs a passing key check and an allowlisted repo, and sends `autoCreatePR: true` when the base is not protected. |
| CA16 | FAIL | Bot and MCP list/status/follow-up/cancel see only agents Home Base launched. A foreign id is `not_found` and the planted strings are not in that response. Dan's follow-up and cancel of a foreign id are 403 `not_homebase_agent` with zero further mock calls. Dan's `GET /api/cloud-agents` did **not** include the foreign agents. The mock returned them under `items`. `pageRemoteAgents` reads `data.agents` and otherwise uses an empty list. |

## Developer tests vs the acceptance criteria

The 19 tests pass. They do not each prove the live contract:

- **CA16** is not proven. `account list is cookie-only` and `human list labels archived agents` stub `{ agents: remote }`. The public list body is `items`. Against that body, Dan's list drops every remote agent.
- **CA13** is only partly proven. `status shows scrubbed result` covers a registered bot secret and the test key. It does not put `sk-` / `ghp_` / `AKIA` strings in a run result. Those come back on detail and log.
- **CA3** proves launch refusal for an unknown, 401, and network-failed check. It does not call follow-up. The independent follow-up refusal passed.
- **CA5** and the single allowed `POST /v1/agents` are assertions inside `daily cap blocks the second`, not a test named for that criterion. The assertions themselves hold.
- **CA14** checks that the six kinds exist and that the key string is absent. It does not look at the key-check detail. That detail is `httpStatus`, `ok`, and `keyKind`.
- **CA15** in-repo is a source/CSS assertion (`cloudAgentsLayout.test.ts`), not a browser. The Playwright spec is the one that measured 390 and 1280.

## Findings

### High

1. **Account list ignores the public `items` array** (`server/src/cloud_agents.ts`, `pageRemoteAgents`). The published list response is `{ items, nextCursor }`. The client reads `data.agents` and treats a missing array as no remote agents. Dan's scene therefore cannot show agents the account list actually returns, including archived ones. Bot/MCP isolation still holds, because those surfaces never needed the remote array to hide foreign ids. The developer tests pass only because their stub uses `agents`.

### Medium

2. **Run `result` text is copied into detail and log with only bot-secret and key scrubbing.** A foreign run whose `result` contains credential-shaped `sk-`, `ghp_`, and `AKIA` strings is returned by `GET /api/cloud-agents/:id` and `GET /api/cloud-agents/:id/log`. Registered bot secrets and the server key are redacted.

### Low

3. **The key-check activity row stores `keyKind` as well as `httpStatus` and `ok`.** It does not store the key, the email, or the response body.
4. **`build.sh` `ensure_bun_server` is frozen-lockfile only.** The homevisitor install tries `--frozen-lockfile` and then falls back to a plain `bun install`.
5. **The Cursor origin is not configurable in production.** QA reaches the mock only through `_setCloudAgentFetchForTests`.

## Release checks on e4d246b

| Check | Result |
|---|---|
| `@cursor/sdk` in `server/package.json` | exactly `1.4.2` (not a range) |
| `server/bun.lock` | resolves `@cursor/sdk@1.4.2` only; no `1.5.5` and no `1.3.1` |
| Installed package | `1.4.2` |
| Cloud Agents and the SDK | Cloud Agents does not import `@cursor/sdk`. It uses REST (`fetch` to `/v1/agents` and `/v1/me`). The SDK is the local bot runtime (`cursor.ts`, `sdk_agent_options.ts`). |
| `build.sh` | server install uses `--frozen-lockfile` and refuses a missing lockfile |
| `GET /api/health` | `cloudAgents.keyCheck` is `unknown`, `cursorSdk` is `1.4.2`, `botApprovalHook` is present, `version` is `1.27.2` |
| `server/src/app.ts` | no conflict markers; `botApprovalHook: getBotHookPublicStatus()` is still on `/api/health` and `/api/version` next to `cloudAgents` and `cursorSdk`; `entry.ts` still runs `selfCheckBotHooks`; bot runs still install the project hook |
| VERSION | `1.27.2` |

## UNTESTED

- A real Cursor key against `api.cursor.com`, including whether agents that were not started through this API appear in `GET /v1/agents`. The mock's `items` list is the stand-in. Do not treat that live question as answered.
- The logged-in Next.js page at `/cloud-agents` in a built SPA. CA15 measured the scene CSS and markup `CloudAgentsTab` ships.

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
