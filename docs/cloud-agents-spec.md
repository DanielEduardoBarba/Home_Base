# Cloud Agents

Home Base launches and manages Cursor Cloud Agents (public beta, `https://api.cursor.com`) beside local Cursor jobs. It is not part of cursor jobs or recursive mode. There is no Factory module.

Displayed and stored text is scrubbed with `scrubAllInjectedSecretValues` (`server/src/bot_secrets.ts`) and then `redactSecrets` (`server/src/redact.ts`). Do not call `scrubText`. Docs: [endpoints](https://cursor.com/docs/cloud-agent/api/endpoints), [auth and limits](https://cursor.com/docs/api). v1 may change before GA.

**Key scope is UNKNOWN** until Home Base is back and a real list check returns 200. This environment has no server key. The key lives on Home Base (`loadCursorApiKey()` in `server/src/secrets_vault.ts`: env override, else the encrypted vault). No list call was made. Do not treat the key as valid for Cloud Agents. Never print the key, the Authorization header, or `userEmail`.

**Whether agents started outside this API show up in `GET /v1/agents` is UNVERIFIED** until a real-key call. The scene still pages that list and shows whatever it returns, merged with local rows. Do not claim those agents are included.

## First build step (once Home Base is back)

Read-only check, before any other Cloud Agents code calls Cursor: `GET https://api.cursor.com/v1/agents?limit=1` with the server key (`Authorization: Basic` of `key + ":"`, or `Bearer`). Never `POST /v1/agents` to test. Record only HTTP status, `ok`, and `keyKind` (`user` if a later `GET /v1/me` has `userEmail`, `service` if that 200 omits it, `unauthorized` on 401). A non-200, a network error, or a skipped check means **fail**. Launches stay refused until a real 200 is on disk. `GET /v0/me` is **UNVERIFIED** and is not used.

## Cursor API

Same key as `@cursor/sdk` `Agent.create({ apiKey })`. That is a Cursor user API key, which the Cloud Agents docs accept. Admin keys are a different product.

The API has no `branchName` field. The start ref is `repos[0].startingRef`. The output branch is read from the run's `git.branches[].branch`. Those are the only branch fields this feature sends or reads.

`GET /v1/agents` defaults to `includeArchived=true`. Home Base sends that flag on the scene list. The scene labels `ARCHIVED` agents as Archived.

| Use | Method and path | Body / notes | Limit |
|---|---|---|---|
| Key check | `GET /v1/agents?limit=1` | Read-only. First build step. Not a launch | 200/min, 4,000/hr |
| Launch | `POST /v1/agents` | `prompt.text`, `repos[0].url`, `repos[0].startingRef`. Always `workOnCurrentBranch: false`. Bot/MCP: `autoCreatePR: false`. Human: `autoCreatePR: true` only when `startingRef` is not protected. Optional `model.id`. No `branchName`. 201 `{agent, run}` | 100/min, 1,000/hr |
| List | `GET /v1/agents` | `limit` ≤100, `cursor`, `includeArchived=true`. Items omit repos. `nextCursor` absent when done. Outside-API agents in this list are **UNVERIFIED** | 200/min, 4,000/hr |
| Status | `GET /v1/agents/{id}` | `ACTIVE` / `IDLE` / `ARCHIVED`, `repos`, `latestRunId`, `url`, `createdAt`. Prompt and model are not in this body | 300/min, 6,000/hr |
| Run | `GET …/runs/{runId}` | Terminal runs: `result`, `durationMs`, `git.branches[]` `{repoUrl, branch, prUrl}` | 300/min, 6,000/hr |
| Follow-up | `POST …/runs` | `{prompt:{text}}` only. No model, repo, branch, `mcpServers`, `mode`, or `delivery` | 30/min, 300/hr |
| Stop | `POST …/runs/{runId}/cancel` | Terminal run → `409 run_not_cancellable` | 100/min, 1,000/hr |
| Logs | `GET …/runs/{runId}/stream` | Server-side SSE only. `410` → use run `result` | 20/min, 600/hr |
| Models | `GET /v1/models` | Cache. Omit `model` on create for Cursor's default | 30/min, 1,800/hr |

`429`: `error.code = rate_limit_exceeded`. Do not poll `GET /v1/repositories`. v1 has no conversation resource. `GET /v0/agents/{id}/conversation` is **UNVERIFIED** and unused.

## Routes

Module `server/src/cloud_agents.ts`. Store `.runtime/cloud_agents.json` (0600): settings plus one row per Home Base launch (Cursor ids, repo URL, `startingRef`, scrubbed prompt, model or `"default"`, `createdAt`, actor). Output branches are stored from `git.branches[]` when a run is read. There is no `branchName` column.

Human writes: `hb_session` cookie, `X-CSRF-Token` = `hb_csrf` (`assertCsrf`), `assertSameOrigin`. Any `Authorization` header → 403. Do not use `requireHumanApprovalsAuth`. MCP bearers already die on `/api/*`.

| Route | Auth | Behavior |
|---|---|---|
| `GET /api/cloud-agents` | Session cookie | Every agent the list returns, plus local rows. Provider off → 404 |
| `GET /api/cloud-agents/:id` | Session cookie | Detail. Unknown → 404 |
| `GET /api/cloud-agents/:id/log` | Session cookie | Scrubbed `result` and a short server-side snapshot |
| `POST /api/cloud-agents` | Cookie + CSRF + same-origin, no bearer | Human launch. No cap. No approval card |
| `POST /api/cloud-agents/:id/followup` | Same | Prompt only. Human follow-up does not spend a cap |
| `POST /api/cloud-agents/:id/cancel` | Same | Cancel `latestRunId`. Not a refund |
| `GET /api/cloud-agents/settings` | Session cookie | Caps, allowlist, protected extras, provider, key-check status. No key |
| `PUT /api/cloud-agents/settings` | Cookie + CSRF + same-origin, no bearer | Only way to loosen a cap or edit the allowlist |
| `GET /api/health` `cloudAgents` | Existing health | `{ok, keyCheck: "unknown"\|"pass"\|"fail", keyKind}`. No key |

Provider not `cursor` → agent routes 404. Settings stay available so the provider can be set back to `cursor`. Tool and MCP calls 403 `provider_not_cursor`. Key check not `pass` → launches and follow-ups 403 `key_unverified`.

Agents Home Base did not launch are read-only in the scene. Follow-up and cancel routes for those ids return 403 `not_homebase_agent`.

## Bot tool and MCP

Both surfaces in `buildHomebaseTools`. Feature id `cloudAgents`, present only when the provider is `cursor`. No settings tool. Cap and allowlist edits stay in `HUMAN_ONLY_CAPABILITIES`.

Bot and MCP list, status, follow-up, cancel, and log see only agents Home Base launched. Any other id is `not_found` and the response has no prompt, log, or summary. Only the session cookie sees the full account list (`GET /api/cloud-agents` and the scene).

| Tool | Params | Returns | Errors |
|---|---|---|---|
| `homebase_cloud_agent_launch` | `repoUrl`, `startingRef`, `prompt`, optional `model`, `name` | `{ok, id, runId, url, status}` | `provider_not_cursor`, `key_unverified`, `repo_not_allowed`, `protected_branch`, `concurrency_cap`, `daily_cap`, `approval_denied`, `cursor_unauthorized`, `rate_limited` |
| `homebase_cloud_agent_list` | optional `limit` | `{agents:[…]}` | provider, key |
| `homebase_cloud_agent_status` | `id` | status, model, scrubbed prompt, scrubbed `result`, runtime, output branch, `prUrl` | `not_found` |
| `homebase_cloud_agent_followup` | `id`, `prompt` | `{ok, runId, status}` | launch errors; extra fields → `scope_pinned` |
| `homebase_cloud_agent_cancel` | `id` | `{ok, runId}` | `run_not_cancellable`, `not_found` |

Bot and MCP launch and follow-up call `requestApproval` with `kind: "cloud_agent"`, `unattended: true`, and must not take the `policy === "auto"` allow. That parks a 24h card. Order: provider → key check pass → allowlist and branch → both caps → approval → re-check caps → Cursor. A full cap never calls Cursor and never opens a card. Reads and cancel are not approval-gated. Every outbound string is scrubbed.

## Scene

Area `cloud-agents`, path `/cloud-agents`. Hidden when the provider is not `cursor`. Component `CloudAgentsTab.tsx`. Phone-first, safe-area.

**390:** list (name, status, repo, runtime). `ARCHIVED` is labeled Archived. Tap pushes detail: repo, starting ref, output branch (`git.branches[].branch`), status, model, start, runtime, PR link, scrubbed prompt, scrubbed log. Back returns. Launch is a bottom `+`.

**1280:** list about 380px, detail fills the rest, log open.

Agents Home Base did not launch have no follow-up or cancel controls.

## Provider

`BotsSettings.aiProvider` in `.runtime/bots.json`, default `"cursor"`. Any other value hides the card, the route, the bot tools, and the MCP tools.

## Settings (caps never default open)

Shipped defaults refuse every bot and MCP launch until a human raises them. Human UI launches are not covered by these numbers. “Loosen” means raising either number. Bots and MCP cannot.

| Field | Default | Who |
|---|---|---|
| `maxConcurrent` | **0** (max 10) | Human `PUT` only. Counts non-terminal agents launched by a bot or MCP. Human launches do not count |
| `maxPerDay` | **0** (UTC day, max 50) | Human `PUT` only. Each bot or MCP launch or follow-up costs 1. Human launches and human follow-ups do not count. Denials and cancels do not |
| `repoAllowlist` | `[]` fail closed | Human `PUT` only. Lowercase host, strip `.git` and trailing slash |
| `protectedBranches` | `development`, `development_grok`, `main`, `master` plus extras | Human `PUT` only |
| `aiProvider` | `cursor` | Human `PUT` only |
| `keyCheck` | `unknown` | Written only by the list check. Never edited from the client |

Settings UI: one hub row in `SettingsTab.tsx`.

## Spend gate

Bot and MCP launch and follow-up use the approval gate (human yes per call) and both caps. A full cap never calls Cursor and never opens a card. Human UI launch and follow-up skip the card and do not spend either cap. They still need a passing key check, an allowlisted repo on launch, and a non-protected head. Only a human cookie write can set a cap above 0 or above the stored value. A `PUT` that raises either cap without that guard is 403.

## Repo allowlist and scope pin

`repoUrl` must be listed. The server sends `workOnCurrentBranch: false`. `startingRef` may be a protected name as the base. Refuse a protected head (`workOnCurrentBranch: true`, or a requested head such as `branch` / `branchName` / `head` / `targetBranch` in the protected set) with no Cursor call. Those head fields are never forwarded. The API has no `branchName`.

Bot/MCP: `autoCreatePR: false`. Human: `autoCreatePR: true` only when `startingRef` is not protected. No merge API.

Follow-up body is `{prompt:{text}}`. Any `repoUrl`, `startingRef`, `autoCreatePR`, `env`, `mcpServers`, `mode`, or `delivery` field → `400 scope_pinned`.

## Secret scrubbing and audit

Store and every scene, tool, and MCP string go through `scrubAllInjectedSecretValues` then `redactSecrets`. `recordActivity` kinds: `cloud_agent_launch`, `cloud_agent_followup`, `cloud_agent_cancel`, `cloud_agent_settings`, `cloud_agent_denied`, `cloud_agent_key_check`. The key-check row stores status only. Activity stays off MCP.

## Acceptance criteria

1. **CA1.** Provider not `cursor`: no Home card, no route, `GET /api/cloud-agents` is 404, the five tools are absent.
2. **CA2.** No response, activity row, or log contains the key. A planted key in a prompt is redacted.
3. **CA3.** Before a recorded list-check 200, launch and follow-up return `key_unverified` and do not call `POST /v1/agents`. Stubbing `GET /v1/agents?limit=1` to 401 or a thrown network error leaves the check `fail`.
4. **CA4.** A protected head (`development`, `development_grok`, `main`, `master`, or a settings extra) or `workOnCurrentBranch: true` is refused with no Cursor call. `startingRef` may still name a protected base. No `branchName` is sent.
5. **CA5.** Bot/MCP create body has `autoCreatePR: false` and `workOnCurrentBranch: false`. No merge call exists.
6. **CA6.** A URL not on the allowlist is refused. An empty allowlist refuses every launch.
7. **CA7.** A follow-up that includes `repoUrl`, `startingRef`, `autoCreatePR`, `mcpServers`, `mode`, or `delivery` returns `400 scope_pinned`. The outbound body is the prompt only.
8. **CA8.** `POST /api/cloud-agents` with a bearer, missing CSRF, or bad Origin is 403. Cookie + CSRF + same-origin is the only write path.
9. **CA9.** A bot token or MCP bearer on `PUT` settings is 403. A human cookie can raise either cap. A later attempt to raise a cap as a bot is 403 and the file is unchanged.
10. **CA10.** Concurrency applies to bot and MCP launches only. Default `maxConcurrent` is 0: one bot or MCP launch is refused and Cursor is not called. After the cap is 1, a second bot or MCP launch while a bot or MCP run is `RUNNING` is refused. The test uses local rows. A human UI launch does not count and is not refused.
11. **CA11.** The daily cap applies to bot and MCP launches and follow-ups only. Default `maxPerDay` is 0: one bot or MCP launch is refused. After the cap is 1, the second bot or MCP launch or follow-up that UTC day is refused. The counter resets the next UTC day. Cancel does not refund. A human UI launch or follow-up does not count and is not refused.
12. **CA12.** A bot or MCP launch whose approval card is denied does not call Cursor. A bot or MCP launch whose card is allowed, with key check `pass` and both caps open, calls `POST /v1/agents` once. `policy: "auto"` still parks a card. Human UI launches do not open a card.
13. **CA13.** Scene and status show repo, starting ref, output branch, status, scrubbed prompt, model, start, runtime, PR link, and scrubbed summary. `ARCHIVED` is labeled Archived. A planted bot secret in `result` shows as `[bot secret …]`.
14. **CA14.** Launch, follow-up, cancel, settings change, denial, and key check each append one activity row. Activity stays off MCP.
15. **CA15.** Width 390 is list then detail. Width 1280 is list plus detail, list about 380px, log open.
16. **CA16.** Bot and MCP list, status, and log return only agents Home Base launched. Any other id is `not_found` and exposes no prompt, log, or summary. Only the session cookie sees every agent returned by the account list, in the scene and in `GET /api/cloud-agents`.

## Out of scope

v0 as the primary API, assuming the key works, launching to probe the key, steering, archive/delete, artifacts, pools, `envVars`, inline MCP, webhooks, auto-merge, PRs that use a protected branch as the head, and changes to cursor jobs.
