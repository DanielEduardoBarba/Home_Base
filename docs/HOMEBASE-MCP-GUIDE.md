# Home Base MCP — guide for Grok bots

Copy this whole file (or the **Bot brief** section) into a Grok bot / Custom GPT / agent instructions, then fill in the placeholders.

**Home Base** is a self-hosted control plane on the operator’s laptop (systemd `homebased`, default port **8080**). You talk to it over **VPN/LAN** via **Streamable HTTP MCP** at `/mcp`. The operator’s **Cursor API key stays inside Home Base** — do **not** ask for it and do **not** put it on the Grok host.

---

## Factory Floor operator tools

When Settings → MCP → Factory is on, the operator token can list and drive Floors. MCP tool count with every feature on is **154**.

| Tool | Role |
|---|---|
| `homebase_factory_floor_state` | Work state, pending approvals, usage gate, pause line, override, missing job records |
| `homebase_factory_floor_create` | Create; optional `executionMode`: `job` or `external` |
| `homebase_factory_floor_start` | Job mode launches a Cursor job. External mode does not |
| `homebase_factory_stage_evidence` | External mode: repo, branch, commit SHA, test results, notes |
| `homebase_factory_items_register` | Register progress / AC items; the authenticated token is the producer |
| `homebase_factory_item_evidence` | SHA, test name, log excerpt, artifact link; records the authenticated submitter |
| `homebase_factory_item_attest` | QA-attested verify; owner toggle; authenticated QA/auditor token only; operator, producer, and submitter refused |
| `homebase_factory_floor_advance` | External: needs stage evidence. Job: needs a finished run |

Dan gates, item verification by default, usage override, deploy, and App Store stay human GUI only, except as MCP debug access allows.

## MCP debug access (1.29.79)

Off by default. Only the owner can change it, in **Settings → MCP Server** in the web GUI (turning it on needs the owner password). No MCP tool can read or change it. While it is on, the GUI shows an "MCP debug access ON" banner and these tools are available:

Settings shows MCP debug access as a toggle; turning it on opens a confirm modal that asks for the Owner PIN when a PIN is set, otherwise the owner password, and turning it off needs no secret.

- `homebase_factory_verifier_register`: register an MCP token as a Floor's QA tester or Auditor (`role` or `botId`; omit `tokenId` for the calling token). Debug registration is self-only, and producers are refused.
- `homebase_factory_spec_approve`: approve the spec gate on `spec1`. Call advance separately.
- `homebase_expo_credentials_set`: save the Expo token and/or App Store Connect key (write-only).
- `homebase_expo_submit_allow_set`: set a project's Allow MCP submit to Apple setting.

Every action and every toggle change is audited (time, who, action, target, result). The operator token still cannot be registered or attest, and a producer or evidence submitter still cannot verify its own item. Other Dan gates stay human-only. Changes made while it was on remain after it is turned off.

## Why this exists (token economics)

Grok Bot tokens are burned when you read files, edit, run tests, and retry **step by step**. Home Base is for **handing off whole jobs** to Cursor on the laptop:

1. You send one short instruction (ticket, branch, acceptance criteria).
2. Cursor on the laptop does the long coding work against the operator’s **Cursor usage / legacy pool** (same in-app API key as Home Base Chat — confirm on [cursor.com/dashboard](https://cursor.com/dashboard) after the first job).
3. You get a **≤10-line summary + commit tip** once — not a transcript, not a polling loop.

**Do not** use Vision (whole desktop), Home Access scripts, or presence-chat loops to drive work. **Do not** poll job status every 30–60s (each poll is a paid Developer turn).

**Isolated Chrome (optional):** When Settings → MCP → **Isolated Chrome** is On, use `homebase_browser_*` for web UI. Prefer `observe` → `click`/`fill` by ref (screenshot only if pixels needed). Prefers Xvfb; Chat Browser dock for watch/takeover; `ask_human` / `ask_secret` for logins; `propose_email` for Approve/Deny outbound email.

---

## Presence (expressive desktop character)

When you connect over **VPN/LAN** (not localhost), Home Base pops a small **Presence** window on the operator’s laptop:

- **Front:** your **Grok-style blob** — silhouette (`form`), `color`, `mood` face, `energy` (0..1 motion), and a short `bubble`.
- **Back:** details list + chat (operator can flip the card).

Call **`homebase_presence_express`** when you arrive and whenever state changes (listening → working → happy/alert). Prefer **mood + form + color + energy + bubble** over dumping status into presence chat. Chat is for questions only; job results go to the Development Team room.

The window does **not** open for the human using Home Base in a browser on the laptop itself — only remote humans/AIs.

| Field | Values |
|---|---|
| `mood` | `idle` · `thinking` · `happy` · `alert` · `working` · `listening` |
| `form` | `pill` · `cloud` · `drop` · `circle` · `hex` · `diamond` · `soft` · `cluster` |
| `color` | `#hex` (e.g. `#7c5cff`) |
| `energy` | `0`..`1` (calm → expressive) |
| `bubble` | ≤160 chars |
| `name` | display name (e.g. `Developer`) |

---

## Human setup (Developer pilot)

One-week pilot for a single **Developer** bot. Start with **one small ticket** to verify billing before a full week.

1. **Network** — WireGuard on the Grok host. Confirm Home Base UI opens from that host. No public port-forward.
2. **MCP Server** — Settings → MCP Server → master **On**.
3. **Features**
   - **On:** Projects (Cursor job handoff), Notifications, Status, Presence  
   - **Off:** Vision, **Home Access**, Isolated Chrome (enable only when sandboxed browser is needed)  
4. **Mint** — dedicated token label `grok-developer` (not shared).
5. **Deliver the token safely** — send `hb_mcp_…` to Developer via a **masked secret card** in Developer’s own chat. **Never** paste the token as plain text in a team room or DM history. MCP URL can be shared normally; the secret cannot.
6. **Webhook (preferred wake)** — In Developer, create a routine with a **webhook trigger**. That yields an HTTPS URL for `__JOB_DONE_WEBHOOK__`. Home Base POSTs once when a job finishes.  
   - Test once from the laptop (or a dry run job) so you know the URL is reachable over VPN/internet.  
   - If the webhook cannot be reached from the laptop, use `waitMs: 600000` (10 minutes). Some MCP clients drop before 10 minutes — if yours does, shorten the ticket or fall back to status polls **≥5 minutes** apart.
7. **Billing check** — after the first small handoff, confirm on the Cursor dashboard that usage landed on the laptop plan pool. Then continue the week.
8. **Measure** — Grok Bot usage before/after; revoke or master Off if it doesn’t drop.

Kill switches: MCP master Off; revoke token; password change revokes all MCP tokens.

**Risk:** WireGuard + token on a shared Grok host is reachability. Keep Vision/Home Access off and use a dedicated token.

---

## Git source of truth + one job at a time

| Machine | Role |
|---|---|
| Laptop (Home Base / Cursor) | Does the job; **pull then push** `development_grok` |
| Grok host `~/APP_PROJECTS/…` | QA / Developer workspace; **pull after** the job |

**Concurrency rule:** While a Home Base `homebase_cursor_job` is `queued`/`running` for a project, **Developer must not commit or push** that same repo on the Grok host. Home Base also **rejects a second job** for the same `projectId` until the first settles — so laptop and Grok host don’t race `development_grok`.

After success: Developer **pulls** on `~/APP_PROJECTS` before QA continues.


## Self-QA sprint

For a cyclic Dev+QA loop on the laptop Cursor CLI (not Grok tokens), call **`homebase_selfqa`** with `projectId` and optional `goal` / `cycles` / `maxMinutes` / `testers` / `dryRun`. Prefer `callbackUrl` (+ `callbackAuth`) over polling. One Self-QA session per project. Projects without `./build.sh --selfqa` return a clear error. See `docs/SELFQA.md`.

`homebase_run_action` now accepts optional `callbackUrl` / `callbackAuth` (backlog): Home Base POSTs when the action's PTY session(s) exit.


---

---

## MCP job kickoff (Nov 2026 fix)

`homebase_cursor_job` waits until the Home Base chat run has **actually started** (the prompt is posted on the chat tab and the tab is marked running) before it returns `status: "running"`. The Cursor agent run is **detached** from the `/mcp` HTTP request, so the tool returning — or the client disconnecting — cannot cancel the chat.

Status and overlap checks no longer treat “chat not running yet” as “job done”. A job that never starts a chat run fails with a clear error instead of finishing silently. A second job on the same `projectId` is still **refused** with a clear error until the first job settles (`done` / `error` / `timeout`).

This lives in the repo until Home Base is pulled and deployed. The running service will not pick the fix up until Dan restarts `homebased` (do not restart it from a bot). After that, hand off jobs as usual.

## Waiting for jobs (no tight polling)

| Preference | How |
|---|---|
| **Best** | `callbackUrl` = Developer’s webhook-trigger HTTPS URL — POSTs wake Developer (retries on failure) |
| **Good** | `waitMs: 600000` — one long wait (test your client; some give up earlier) |
| **Last resort** | `homebase_cursor_job_status` at most **every 5 minutes** |

**Webhook auth (optional):** If the receiver requires `Authorization: Bearer <key>`, pass `callbackAuth` on `homebase_cursor_job` with the **exact** header value (e.g. `"Bearer abc"`). If omitted, Home Base uses the default stored in **Settings → Job webhook auth** (encrypted AES-256-GCM vault). The `HOMEBASE_CALLBACK_AUTH` environment variable is **not** read for delivery. If it is still set (for example in `/var/lib/homebased/.env`), a first start may one-time import it into the vault when the vault is empty, and Settings plus `/api/health` / system status show a boolean-only warning (`callbackAuthEnvSet`) until you remove the env var. Auth is never returned in job status/list/health and is never written in plaintext to logs or runtime files.

**Default callback URL (optional):** **Settings → Job webhooks** can store a default wake URL. When a job omits `callbackUrl`, that default is used so a forgotten argument cannot silently skip the wake. Per-job `callbackUrl` still wins when provided.

**Persistence + retries:** Job snapshots are written to `cursor_jobs.state.json` (no auth). When a job has a callback URL, Home Base also keeps an encrypted pending-callback record (`cursor_callbacks.pending.enc`, mode 0600) that holds the auth blob and delivery bookkeeping. On every terminal status (`done` / `error` / `timeout` / `interrupted` / `cancelled`) Home Base POSTs the webhook and **retries with backoff** (up to 5 attempts). Each attempt is logged with time, HTTP status or error, and attempt number — never the Authorization value. The pending record is removed only after success or final failure; failed attempts remain visible in webhook health.

**Restart mid-job / undelivered:** If Home Base restarts while a job was still `queued`/`running`, startup delivers the webhook with status `interrupted` and the summary `Home Base restarted while this job was running; the job did not finish`, Authorization intact. Jobs are **not** auto-resumed (a re-run could duplicate commits or pushes). Call `homebase_cursor_job_resume` with the interrupted `jobId` to continue the same lineage. If the job had already finished but the webhook had not yet succeeded, startup **resumes** delivery with the original terminal status (it is **not** re-labeled `interrupted`). Records older than 24 hours are expired and logged, not delivered. If the stored token cannot be decrypted, the webhook is **not** sent unauthenticated; a lost-callback entry appears in `homebase_cursor_job_list` / webhook health.

**Health:** Settings → Job webhooks (also on Apps next to Cursor jobs) and MCP `homebase_webhook_health` show per-job redacted URL (host+path), sent-at, status code, retries, last error, and a failed badge. `homebase_webhook_test_ping` POSTs a one-shot test body (`type: homebase.webhook_test_ping`) using the Settings default URL/auth when args are omitted.

Webhook body (POST JSON):

```json
{
  "type": "homebase.cursor_job",
  "job": {
    "id": "…",
    "projectId": "…",
    "status": "done",
    "summary": "≤10 lines",
    "commit": { "hash": "…", "short": "…", "subject": "…", "branch": "development_grok", "dirty": false },
    "error": null,
    "startedAt": 0,
    "finishedAt": 0
  }
}
```

If `job.webhookError` / health `failed` appears, check network or the wake URL — retries may still be in flight (`pending`).

---

## Reporting results

Report the ≤10-line summary + short hash **once** in the **Development Team** room.

Do **not** also paste the same result into presence chat. Presence = short mood bubble only (“working” / “done”).

---

## Bot brief (paste to Grok)

```text
You are Developer, remoted into Home Base on the human’s laptop via MCP.

MISSION — CUT GROK BOT TOKENS
- Hand off WHOLE coding jobs to Cursor on the laptop. No step-by-step coding on Grok.
- Prefer webhook wake or one long waitMs — never poll status every 30–60s.
- Report once in the Development Team room (not also in presence chat).

SECRETS
- MCP Bearer token arrives via masked secret card in your private chat — store it; never re-paste into Team room or logs.
- MCP URL is not secret; the hb_mcp_ token is.

CONNECTION
- MCP URL: __HOMEBASE_MCP_URL__
- Authorization: Bearer <from masked secret>
- Transport: Streamable HTTP MCP (JSON)
- Job-done webhook (optional): __JOB_DONE_WEBHOOK__
  (Create a Developer routine with a webhook trigger; paste that HTTPS URL here.)

PRESENCE (VPN/LAN only — desktop blob on the laptop)
- Front of the Presence card = your cartoon blob (form/color/mood/energy/bubble). Flip/back = details + chat.
- Express with homebase_presence_express; keep chat short. Do not paste job summaries into presence chat.
- Window does not pop for the human on localhost — only remote MCP/Web peers.

ON CONNECT
1. homebase_ping — liveness only (version/uptime/Cursor probe/active jobs). Never open a test chat.
2. homebase_presence_express — name "Developer", mood=listening, form=hex (or cloud/drop/…), color=#7c5cff, energy=0.5, bubble="Ready for job handoff"
3. homebase_list_projects
4. Wait for a ticket

ONE JOB AT A TIME
- While a Home Base job is running for a project, do NOT commit/push that repo on ~/APP_PROJECTS.
- Do not start a second homebase_cursor_job for the same projectId until the first is done/error/timeout.
- Home Base will reject overlapping jobs for the same project.

JOB HANDOFF
1. presence_express mood=working, form=hex, energy=0.8, bubble="Cursor: <ticket>"
2. homebase_cursor_job:
   - projectId + full prompt
   - branch: development_grok (default)
   - Prefer: callbackUrl=__JOB_DONE_WEBHOOK__ and waitMs: 0
   - If webhook needs auth: callbackAuth="Bearer <key>" (or set the default in Settings → Job webhook auth)
   - Else: waitMs: 600000 (if your MCP session stays open that long)
   - Else: status polls ≥5 minutes apart only
3. Read summary (≤10 lines) + commit.short
4. Post ONCE to Development Team room
5. git pull origin development_grok on ~/APP_PROJECTS
6. presence_express mood=happy|alert, energy=0.4, bubble short only (e.g. "done · <short hash>")

SUMMARY CONTRACT
- ≤10 lines: what changed; tests pass/fail; commit short + branch; blocker or "none"

GIT
- Laptop: pull → work → push development_grok
- You: no pushes while laptop job runs; pull after

BILLING
- First pilot job is a SMALL ticket. Human confirms Cursor dashboard billing before a full week.

FEATURES ON: Projects, Notifications, Status, Presence
FEATURES OFF: Vision, Home Access, Isolated Chrome (unless web UI work is in scope)

HARD RULES
- No Cursor key / password / PIN / VPN mutate / Arm / Web /api with MCP token
- No Vision / Home Access
- No duplicate reporting
- No tight polling
- No parallel pushes to development_grok

SUCCESS
- One small billing-proven handoff, then a week of fewer Grok turns with synced trees
```

Placeholders:

| Placeholder | How to fill |
|---|---|
| `__HOMEBASE_MCP_URL__` | e.g. `http://<VPN_IP>:8080/mcp` (ok in cleartext) |
| `__JOB_DONE_WEBHOOK__` | Developer webhook-trigger HTTPS URL (test once from laptop) |
| MCP token | **Masked secret card only** — never written into this doc paste as cleartext if avoidable |

---

## Connection details

| Item | Value |
|---|---|
| Path | `/mcp` |
| Transport | Streamable HTTP MCP |
| Auth | `Authorization: Bearer` access token (`hb_mcp_at_…` or legacy `hb_mcp_…`). On 401 see **Connector tokens and refresh**. |
| Cursor spend | Home Base in-app key → operator Cursor plan pool |

```json
{
  "mcpServers": {
    "homebase": {
      "url": "http://<homebase-vpn-ip>:8080/mcp",
      "headers": {
        "Authorization": "Bearer <from-masked-secret-card>"
      }
    }
  }
}
```

---

## Tool map (short)

| Tool | Use |
|---|---|
| `homebase_ping` | Liveness: up/version/uptime/Cursor probe/active jobs — **never** opens a chat or starts a job |
| `homebase_create_mcp_workspace` | Create bot folder under `~/MCP_WORKSPACES` + register project (**Settings toggle, default Off**) |
| `homebase_github_status` | Laptop `gh auth status` + seat login-env summary. No tokens |
| `homebase_git_env_check` | Read-only git/gh paths, operator login-env, seat HOME/PATH, fix hints |
| `homebase_github_list_repos` / `_clone_workspace` / `_connect_workspace` / `_create_repo` | **Allow MCP GitHub repo access**; clone also needs workspace-create; create/push needs git-write |
| `homebase_git_status` / `_branches` / `_log` | Read-only git (when **Projects** feature is on). `_log` accepts optional `branch` |
| `homebase_git_fetch` / `_pull` / `_checkout` / `_create_branch` / `_merge` / `_commit` / `_push` / `_stash` | Non-destructive git writes (**Allow MCP git write actions**, default Off) |
| `homebase_selfqa` | Start Self-QA sprint (`./build.sh --selfqa`); one per project; `callbackUrl` (+ optional `callbackAuth`) POSTs `SUMMARY.json` |
| `homebase_run_action` | Run action; optional `callbackUrl`/`callbackAuth` when session(s) exit; `actionId: selfqa` starts Self-QA |
| `homebase_cursor_job` | One job per project at a time; `callbackUrl` (+ optional `callbackAuth`) or `waitMs: 600000`; falls back to Settings default callback URL |
| `homebase_system_status` | Read-only host summary. `version` and `commit` (the `COMMIT` file next to `VERSION` on a served install; otherwise `git rev-parse HEAD` in a source checkout; null if neither is available). MCP responses also include the calling token `accessExpiresAt` and a `warning` when near expiry |
| `homebase_cursor_job_status` | Rare (≥5 min). Optional `waitMs` blocks until terminal or a status change (max 45m). Reports `lastActivityAt`, `idleSeconds`, `idleMs`, and `idleWarning`. A server sweeper also sends one idle notification per quiet episode before the stall kill, even if nobody polls |
| `homebase_cursor_job_followup` | Queue an extra instruction for a queued/running job; same job id and lineage; refused when finished |
| `homebase_cursor_job_resume` | Resume an `interrupted` job after restart; same job id and lineage; refuses a second copy |
| `homebase_job_evidence_read` | Read-only list/read of job evidence files (declared path, `.homebase/jobs/<jobId>/`, `docs/factory/`). Optional `root` selects `docs/factory` or this job's `.homebase/jobs/<jobId>/` folder; unknown roots are refused. Refuses symlink roots, symlink entries, and hard-linked files |
| `homebase_token_status` | Remaining life of the calling MCP token (`expiresAt`, `secondsRemaining`); never returns the token |
| `homebase_cursor_job_list` | See active/recent |
| `homebase_cursor_job_cancel` | Cancel queued/running job or Self-QA (`projectId`, optional `jobId`); status `cancelled` + webhook |
| `homebase_webhook_health` | Redacted delivery health per job (sent-at, status, retries, failed); never returns auth |
| `homebase_webhook_test_ping` | One-shot test POST to `callbackUrl` or Settings default; never returns auth |
| `homebase_session_output` | Read-only tail of a PTY/session (`projectId`, `sessionId`, `lines` ≤ 500). Secrets (tokens, Bearer, keys, passwords) are redacted. Requires MCP auth. |
| `homebase_presence_express` | Blob on laptop: `mood` / `form` / `color` / `energy` / `bubble` / `name` |
| `homebase_presence_status` | Who is remoted in + guidance |
| `homebase_presence_chat_send` / `_read` | Short questions only (not job reports) |
| `homebase_bot_list` / `_get` | Home Base Bots roster (sections, seatmates, groups, `~/BOT_WORKSPACES`) |
| `homebase_bot_create` / `_update` / `_delete` | Create/customize/remove a seatmate (dedicated workspace + primary chat) |
| `homebase_bot_section_upsert` / `_section_delete` | Sidebar section headings |
| `homebase_bot_memory_list` / `_add` / `_forget` | Durable per-bot + shared operator memory (no secrets) |
| `homebase_bot_group_create` / `_update` / `_delete` | Multi-bot collaboration threads (2–6) |
| `homebase_bot_chat_send` | Dispatch a prompt into a bot’s primary Cursor chat (MCP control from VPN peers) |

---

## Home Base Bots (seatmates)

Persistent AI teammates owned by this laptop — **not** a third-party product clone. Each bot has instructions, memory, sidebar sections, optional multi-bot groups, and a folder under `~/BOT_WORKSPACES/<slug>` (registered as project `hb-bot-<slug>`). The Home UI area is **Bots** (`/bots`). Remote MCP clients (including a real Grok bot over VPN) can list/create/update bots and call `homebase_bot_chat_send` to drive them. Feature toggle: **Settings → MCP → Home Base Bots** (default On).

**How bots work together.** A group is a real team room: each member runs as its own agent in its own workspace and posts under its own name. Address bots with `@Name` or `@everyone`; an unaddressed message goes to the room lead (room lead → primary bot → first member). Bots hand work to each other with `@mentions`, pass when they have nothing to add, review finished work, and the lead wraps up. Rooms are driven from the Bots UI; `homebase_bot_chat_send` reaches one bot's own chat (queued behind whatever it is doing, never cancelling it).

**Two operator dials** (Settings → Bots, Web GUI only — no MCP tool changes them; both default to the maximum, 5):

| Dial | 1 | 5 |
|---|---|---|
| Collaboration | Solo — only the addressed bot answers | Full crew — handoffs, unprompted input, peer review, lead wrap-up, self-scheduled follow-ups |
| Reasoning depth | Quick — direct answers, lowest model effort | Exhaustive — plan, verify with tools, highest model effort, plus a separate double-check pass after real work |

Lower either dial to spend less AI usage.

**Tools a bot has inside its own run** (not exposed over network MCP): `homebase_team_roster`, `homebase_team_message` (private message to a teammate; wait for the reply or continue), `homebase_team_post` (progress line in the room), `homebase_bot_remember` / `homebase_bot_forget` (its own lasting memory), `homebase_bot_followup` / `homebase_bot_followup_cancel` (wake itself later).

**Shared browser.** Bots share the Isolated Chrome (`homebase_browser_*`) and take turns driving it; a bot's turn ends with its run or `homebase_browser_release`. The operator watches live from the Bots chat and can take control and hand back.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `already has an active Home Base job` | One-at-a-time lock — wait or status the running id |
| Merge conflicts on `development_grok` | Someone pushed from Grok host during a laptop job |
| Webhook missing / `webhookError` | URL not reachable from laptop; use waitMs |
| MCP wait dies early | Client timeout &lt; 10m — use webhook or 5-min polls |
| Token leaked in chat | Revoke in Settings → Mint a new one → secret card only |
| Job accepted but the Home Base chat never replies | Fixed in Nov 2026: kickoff is awaited and detached from `/mcp`. Pull `development_grok` and redeploy Home Base. |

---

## MCP workspace creation (bots)

- Tool: `homebase_create_mcp_workspace` with `{ "name": "my-bot-app" }` only (no paths).
- Folders land under the operator’s `~/MCP_WORKSPACES` (mode `700`).
- **Settings → MCP Server → Allow MCP workspace creation** (default **Off**). When Off, the tool returns `MCP workspace creation is disabled in Settings`.
- Humans use **Work → New workspace** (create folder + register) — not gated by this toggle.

## Safe git (bots + Work → Git)

Allow-listed, non-destructive only (no force-push, reset --hard, clean, rebase, branch delete). Runs `git` with an argv array inside the project path.

**Reads** (Projects feature on): `homebase_git_status`, `homebase_git_branches`, `homebase_git_log` (optional `branch`; omit to log current HEAD).

**Writes** need **Settings → MCP Server → Allow MCP git write actions** (default **Off**):

```json
{ "projectId": "homebase", "message": "fix: clarify pull copy" }
```

Example: `homebase_git_commit` with the body above (stages all by default). `homebase_git_pull` / `_checkout` / `_merge` refuse a dirty tree (commit or stash first). Writes also refuse while a `homebase_cursor_job` is queued/running for that project.

Humans use **Work → Git** (not gated by the MCP write toggle).

## homebase_ping

Use **`homebase_ping`** instead of opening a test chat. Returns Home Base up, version, uptime, Cursor API-key + agent/CLI probe (reports a clear error — never a false “alive”), and any queued/running `homebase_cursor_job` per project. Does not create chats or start jobs.

## homebase_session_output

Read-only tail of a running (or recently exited) PTY/session ring. MCP auth required. Arguments: `projectId`, `sessionId`, optional `lines` (default 200, max 500). The tool returns the text with secrets redacted (MCP tokens, `Bearer` values, JWTs, `password=` / `api_key=` / `secret=` style assignments, and PEM private keys). It never writes to the session. Use it to read what already happened in a terminal; do not use it to poll for job results (prefer the job webhook or `homebase_cursor_job_status` on a long interval).

## GitHub repo hookup

Flow for humans or MCP bots: GitHub → clone/connect → Home Base workspace → develop → push.

| Tool | Notes |
|---|---|
| `homebase_github_status` | Read-only `gh auth status` + login-env summary; sign-in hint `gh auth login -h github.com` |
| `homebase_git_env_check` | Which git/gh binaries + whether operator login env / setpriv wrap is active |
| `homebase_github_list_repos` | Search/filter; private flag; default branch |
| `homebase_github_clone_workspace` | Clone into `~/MCP_WORKSPACES/<name>`; ensure `development_grok`; needs GitHub + workspace-create toggles |
| `homebase_github_connect_workspace` | Init+origin if needed; **refuses** a different existing origin (no remote removal) |
| `homebase_github_create_repo` | `confirm: true`; private by default; pushes only requested `branches` (or the current branch); sets default branch only when `defaultBranch` is passed; `git push -u` never force; needs GitHub + git-write toggles |

GUI: **New workspace → From GitHub**; each project’s **Git** panel has **Connect to GitHub**. Settings → **Git & GitHub** (operator login env, install/sign-in/setup-git/test) and Settings → **Allow MCP GitHub repo access** (default Off). Git/gh spawn as the seat user with login HOME/PATH (default On) so they match the operator’s own terminal — never stores tokens in the repo or settings.

**Note:** This change was committed on `development_grok` but **Home Base was not restarted** in that handoff — restart `homebased` (or redeploy) before MCP/GUI pick up the new tools.

## Related

Settings → **MCP Server** · `homevisitor/` · `AGENTS.md`

---

## Connector tokens and refresh (v1.20.0)

Named connectors are minted in **Settings → MCP Server → Add connector**. The access token and refresh token are shown **once**.

| Token | Prefix | Use |
|---|---|---|
| Access | `hb_mcp_at_…` | `Authorization: Bearer` on `/mcp` only. Lives about **1 hour**. |
| Refresh | `hb_mcp_rt_…` | `POST /mcp/token` (header or JSON `{ "refreshToken": "…" }`). Issues a new access + refresh pair. |
| Legacy static | `hb_mcp_…` (no `_at_` / `_rt_`) | Still accepted on `/mcp` until revoked. Prefer connectors for new bots. |

**Refresh rules (secure rehydration, no unauthenticated mint):**

1. There is **no** public endpoint that issues a first token. Only the human operator mints or rotates a connector in Settings (after password / PIN login).
2. A known connector refreshes itself with its **current** refresh token. The previous refresh token is retired.
3. If an **old** refresh token is used again, Home Base treats that as theft, **revokes the connector**, and returns `401` with `code: "mcp_token_revoked"`. The operator must mint a new connector.
4. `POST /mcp/token` is authenticated by the refresh token itself, not a session JWT.

**401 codes — stop retrying:**

| HTTP | `code` | Meaning | What the bot should do |
|---|---|---|---|
| 401 | `mcp_token_expired` | Access token TTL ended | Refresh **once**, then retry the original call **once**. Do not loop. |
| 401 | `mcp_token_invalid` | Wrong, missing, or malformed token | **Stop.** Do not retry. Ask the operator to mint or rotate the connector. |
| 401 | `mcp_token_revoked` | Refresh reuse or operator revoke | **Stop.** Ask the operator to mint a new connector. |
| 429 | `mcp_lockout` | Too many failed MCP attempts from this source | **Stop.** Wait `retryAfter` seconds. This lockout is **not** the human PIN/password lockout. |
| 403 | `mcp_not_for_web` | Valid or MCP-shaped Bearer used on a Web GUI `/api` route | **Stop.** Use `/mcp` only. This does **not** increment MCP fail counts or start a lockout. |

A helper that follows these rules lives in the repo at `scripts/hb-mcp.sh`. Box-side `hb.sh` also exits on HTTP 401 and does not retry.

Never put tokens in URLs, logs, or group chat. `/mcp` accepts the `Authorization` header only.

MCP token failures use a **per-source** rate limit (IP or key in `.runtime/mcp_lockout.json`) and cannot lock the human out of the PIN pad or password login. Only invalid, expired, or revoked tokens on the `/mcp` auth path bump that counter. Presenting an MCP token on a web-only `/api` route returns `403 mcp_not_for_web` without counting as a failed MCP login.

When a source is locked, wait for `retryAfter`, or clear it from **Settings → Security** (signed-in human + password or PIN step-up) or with `sudo homebase unlock --mcp` on the laptop. Clears write a hash-chained `lockout_cleared` event with method `settings_clear` or `cli_unlock` and may email a lockout-cleared alert (never including passwords, PINs, or tokens).

