# Home Base — agent guide

Generic control plane. **Production** port from `HOMEBASE_PORT` in `.env` (default **`:8080`**, systemd as root). **Dev API `:8081`**, **Next `:3081`** (proxies `/api` + `/ws`) — can sit beside prod. Projects are configured in **gitignored** `config/projects.json` — nothing is hardcoded until added via CLI.

**Backend is Bun** (`server/`). **Frontend is Next.js** static export (`web/` → `web/dist`).

## Tests

`cd server && bun test test/unit` · `cd web && bun test`. Run server tests from `server/`: its `bunfig.toml` preloads `test/preload.ts`, which points `HOMEBASE_RUNTIME` / `HOMEBASE_PROJECTS` / `HOMEBASE_BOT_WORKSPACES_ROOT` at a throwaway dir. Without it, suites that upsert projects or reset stores write into this checkout's `config/projects.json` and `.runtime/` — and `--deploy` merges `config/projects.json` into production. In a test file, set env **before** a dynamic `await import("../../src/…")`; static imports are hoisted above the assignments.

## Self-QA

`./build.sh --selfqa` · MCP `homebase_selfqa` · UI Self-QA sprint panel. Prompts in `scripts/selfqa/prompts/`. Docs: `docs/SELFQA.md`.

## Setup

```bash
./build.sh --onboarding            # Recommended: setup + seed Home Base project + deploy (Linux)
./build.sh --setup                 # Bun + Next deps + seed this repo as homebase project
./build.sh --clean                 # Drop leftovers, .runtime, setup/build caches
./build.sh --add-project --preset example --path /path/to/your-repo
./build.sh --run                   # Dev: Bun API + Next (proxied on :3081)
```

`--onboarding` / `--setup` auto-register this checkout as the **Home Base** project so Chat works immediately. Prefer `./build.sh --onboarding` for new installs (Linux deploys; Mac falls back to setup + `--run`).

Presets never embed a default filesystem path — always pass `--path` when adding other apps. UI: Work **New workspace** (create folder, **Link folder** in place, or From GitHub). Agents: `homebase_list_presets` / `homebase_project_upsert` / `homebase_folder_search` / `homebase_project_link_folder` / `homebase_project_delete` (delete unregisters only — disk untouched); bots may use `homebase_create_mcp_workspace` when Settings → MCP **Allow MCP workspace creation** is On (default Off; folders only under `~/MCP_WORKSPACES`). Link allow roots: `HOMEBASE_FOLDER_LINK_ROOTS` (default seat home / APP_PROJECTS / MCP_WORKSPACES).

Open the UI at the URL printed by onboarding (`:8080` prod by default, or `:3081` in dev). Cursor API key is set in-app (encrypted at rest); `.env` is created on setup when missing.

MIT · DevCon1 Solutions · https://devcon1solutions.com · daniel@devcon1solutions.com — use at your own risk.

## Same-origin client API

SPA fetch/WebSocket paths are always relative (`/api/...`, `/ws/...` via `location.host`). Dev and prod use the same client code — Next’s `scripts/dev.mjs` proxies those paths to the API in development; the Bun backend serves SPA + API together in production.

## UI areas (after login)

**Home** dashboard → **Home Agent** · **Homework** (Work) · **Home Access** · **Vision** · **Usage** · **Contingency** · **Settings**.

### Homework tabs

Bottom dock: Apps · Shell · Files · Chat · **More** (Git · **View** · Logs). One-row top bar: Home · workspace picker with inline **+** · status chip (tap for host/VPN/Cursor/version) · Alerts bell. **Settings** is its own Home dashboard card (not in the Work dock).

- **Work** — switch Apps / Shell / Files in one workspace with a bottom-right chat dock (Cursor-like). File/shell present is click-to-open only (no auto-jump while the agent runs).
- **Chat** — full-page agent; same engine as the Work dock; can jump into Work to show Apps/Shell/Files.
- **Shell** — standalone PTY + session attach. Under systemd root, Shell/Run/Expo PTYs `setpriv` to the seat user and load that user’s login+interactive env (nvm/pnpm/cargo) so they match a native laptop terminal.
- **View** — JWT-gated live laptop screen (`/ws/view`) with pointer/keyboard; Bun seat-user `--view-worker` (libX11 `XGetImage` + XTest via `bun:ffi`). Root systemd uses setpriv/runuser to the seat owner (cannot open the user display as root). Explicit Connect/Disconnect; maximize mode; adaptive JPEG. Capture runs only while connected.
- Alerts bell in the thin top status bar opens a top→bottom near-full inbox; History is a right drawer. Chat supports English speech→text; Cursor done pings toast/sound and optional browser notifications. Home → **Usage** mirrors [cursor.com/dashboard/spending](https://cursor.com/dashboard/spending) for the Cursor account signed in on this laptop (plan reset, Cursor Models, Other Models, Grok Bot weekly usage, on-demand). Home → **Settings** is a hub of grouped rows (Appearance, PIN, Sudo vault, Cursor key, WireGuard / Cloudflare / MCP Server, Storage, About/legal, etc.); **AI usage** there opens the Usage area.

### Home Agent

Minimal Work+Chat: pick project → folder (app / recent / browse) → chat list → full-screen agent. Same Cursor engine as Homework Chat. Present→shell/files is a bare scene with only ← Chat. Mic **talk mode** dictates + green Confirm send + speaks replies (TTS) while armed.

### Factory Floor (MCP operator)

Operator MCP can drive a Floor. Default **job** mode launches a Cursor job per stage. **External operator** mode (Floor settings, or `executionMode: "external"` at create) is for Grok bots working outside Home Base: start/advance do not launch Cursor jobs; the operator submits stage evidence and AC evidence. Advance in external mode needs that evidence; job mode needs a finished run. Verification stays human-only unless Auditor or QA-attested is on. Dan gates, deploy, and App Store stay owner-only.

### Home Access

Panel of **button / toggle / slider / gauge** widgets backed by `/api/home-access*` and `homebase_access_*` tools. Hooks: `script` · `http` · `websocket` · `static`. State in `.runtime/home_access.json`. Floating Chat dock helps wire IoT/scripts. Prefer adding widgets over rewriting the framework (see `.cursor/rules/home-access.mdc`).

### Bots

Home area **Bots** (`/bots`): persistent seatmates, each with its own workspace (`~/BOT_WORKSPACES/<slug>`, project `hb-bot-<slug>`), instructions, model, and memory. Driven by the local Cursor SDK — every bot turn is a real agent run.

- **One-to-one chat:** one message per bot turn with a folded activity trail (labels only — never tool payloads). Sends are confirmed (`clientId` → `send-ack`); typing while a bot works queues or redirects it; **Stop** cancels.
- **Team rooms (2–6 bots):** `server/src/bot_team.ts`. Each member is its own agent in a private *seat* chat inside its own project; the room transcript lives in the host tab. `@Name` / `@everyone` / Reply address bots; an unaddressed message goes to the lead (room lead → primary bot → first member). Bots hand off with `@mentions`, answer `[[pass]]` when they have nothing to add, review each other's finished work, and the lead wraps up. Seat chats are never sent to clients.
- **Two dials** (Settings → Bots, 1–5, both default **3**): **Collaboration** (who may wake whom, turn budget per operator message, peer review, wrap-up, follow-ups) and **Reasoning depth** (work protocol in the prompt, model effort, and at 5 a separate double-check pass). Depth governs real work only: at every level a simple question gets a short, direct answer. Policy lives in `server/src/bot_levels.ts`. Settings stay human-only — no tool changes them.
- **Seatmate tools** (only inside a bot's own run): `homebase_team_roster` · `homebase_team_message` (private, wait or async) · `homebase_team_post` · `homebase_bot_remember` / `_forget` (own memory + work log) · `homebase_bot_followup` / `_cancel` (state in `.runtime/bot_team.json`).
- **Shared browser:** all bots use the one Isolated Chrome below, one driver at a time (lease, released when the run ends or via `homebase_browser_release`). The Bots chat has a live viewer: Watching by default → **Take control** → **I'm done, continue**. Secrets go through `ask_secret` cards, never chat.
- A bot run that goes silent for `HOMEBASE_BOT_STALL_MS` (default 20 min) is stopped and reported instead of hanging the chat.

### Vision

Live laptop screen (same `/ws/view` worker) plus a Chat dock. **Arm** (JWT, default 15m) unlocks AI mouse/keyboard via `homebase_vision_*` tools; disarmed is look-only (screenshot/status). Linux X11, or Wayland via XWayland (Ubuntu 26+) — not on Mac. Chat cwd is seat-user `~/.homebase` (created on demand). Prefer GUI apps via Vision; use Shell/Files/CLI when that is clearly better. Screenshots under `.runtime/vision/`. See `.cursor/rules/vision.mdc`.

### Isolated Chrome (MCP browser)

Dedicated Chromium/Chrome with `--user-data-dir=.runtime/browser/profile` (one shared Home Base env — not the operator’s personal browser). MCP feature **`browser`** (default Off). Tools: `homebase_browser_status` · `_open` · `_close` · `_navigate` · `_observe` · `_screenshot` · `_click` · `_fill` · `_type` · `_key` · `_hotkey` · `_scroll` · `_wait` · `_ask_human` · `_ask_secret` · `_propose_email`. Control is CDP (view + mouse/keyboard inside the tab); no Vision Arm and no whole-desktop XTest.

**Agent loop (token-cheap):** `observe` → `click`/`fill` by **ref** → `observe` again. Use `_screenshot` only when pixels matter. `_fill({ref|label,text})` beats click+type. `_wait` instead of blind sleeps. Humans: Take control → click field → type card. `ask_human` / `ask_secret` for login; `propose_email` for Approve/Deny outbound mail (never click Send yourself). Prefer this for web UI; Vision for real desktop apps.

### Usage

Home area **Usage** (`/usage`): the Cursor Spending view for the IDE login on this laptop — plan and reset, Cursor Models, Other Models, Grok Bot weekly usage, and on-demand. Reads the Cursor IDE session from the seat user's `state.vscdb` (including `cursor-safe-storage` / libsecret unlock). Settings → AI usage opens the same area.

**Doodle** was removed from Home Base; the kid mascot/pad lives in a separate project codebase (not this control plane). Old `/doodle` bookmarks redirect home.

### Contingency

Human Web GUI hazard scene only — **no MCP**, **no `homebase_*` tools**, no AI. Yellow/black nuclear UI: App PIN (when enabled) → short-lived ticket → press · full-circle spin · arm · final press. Runs bash (default `echo c > /proc/sysrq-trigger`) then always attempts reboot if the host is still up. Script is AES-GCM encrypted at rest (`.runtime/contingency.script.enc`); sessions may read it; editing requires Home Base password + App PIN when enabled.

### Chat persistence

Chat tabs/messages persist under `.runtime/chats/<projectId>.json` (survives `--deploy`). Saves run at send, debounced during streaming, on run end, and on SIGTERM/SIGINT. Only user tab-delete clears a chat.

### Chat errors and retries

Every chat/agent error names its source (`server/src/agent_errors.ts`): **Home Base error** (server, SDK worker process, or the pipe between them), **Cursor/model provider error** (only with an upstream HTTP status, provider code, or the run's own error report), **Network error** (with the hop), or **Timeout** (with the timer and its limit), plus a `[ref hb-xxxxxx]` that also appears in the server log. A turn that fails transiently **before streaming anything** is retried on a fresh SDK worker with backoff (`HOMEBASE_CHAT_RETRY_MAX`, default 2; `HOMEBASE_CHAT_RETRY_BASE_MS`, default 1500). Each turn's SDK worker is closed when the turn settles; a dead worker is reported with its exit code/signal and last stderr line.

## Config model

Each project entry:

- `path` — absolute repo path
- `ports[]` — `{ id, label, port, health? }`
- `actions[]` — button → `./script.sh` + `args[]`
  - `group`: `main` | `ship` | `hotkey` | custom
  - `type`: `script` (default) | `stop` | `restart` | `compose`
  - `compose`: `[actionId, …]` when `type` is `compose` (e.g. Run + Expo → two PTYs)
  - `kind`: `run` | `expo` | `ship` | `action` (PTY session kind)

Committed presets: `config/presets/example.json` and `config/presets/homebase.json`. Other presets under `config/presets/` are gitignored. Live registry: `config/projects.json` (ignored).

## Security

- Terms of Use + Privacy Policy (`docs/TERMS.md`, `docs/PRIVACY.md`, in-app) — install-level accept in `.runtime/legal.json`; UI blocks Login/app until current `LEGAL_DOC_VERSION` is accepted; bootstrap refuses without it
- Password (set/changed only on localhost) → JWT session (24h TTL) in `localStorage`
- Password stored as scrypt hash in `.runtime/auth.json`; JWT HMAC key in `.runtime/jwt_secret`
- `authEpoch` in `auth.json` is embedded in JWTs (`ae`); password rewrite bumps epoch and invalidates old sessions
- Share QR: one-time redeem id (20s) → 24h JWT (never embeds the password)
- Progressive lockout after 5 failures (10s … 1 day)
- Same-origin SPA only — no open CORS middleware
- Daily JSONL logs: `.runtime/logs/YYYY-MM-DD.log`
- Notifications capped at 2000 rows on disk; UI paginates
- In-memory Logs tab ring (`/api/trace`) capped at 300 lines — server + web console
- Stop kills PTY sessions, pidfile PIDs, **and** listeners on configured project ports
- Intended access model: VPN to laptop; do not public-port-forward
- Run/Expo PTYs inject `HOMEBASE_ADVERTISE_HOST` / `REACT_NATIVE_PACKAGER_HOSTNAME` plus `EXPO_PUBLIC_API_URL` / `NEXT_PUBLIC_API_URL` (native LAN / `192.168.x` preferred over WireGuard `10.x`) so Expo Go on Wi‑Fi hits the laptop; set `HOMEBASE_ADVERTISE_HOST` to force VPN if needed

## Files API

- Absolute paths (`/…`) may browse the host filesystem from Linux `/` (JWT required).
- Empty / relative paths stay scoped under the project root (Cursor cwd picker).
- Skip `node_modules`, `.git`, etc. unless `?all=1`.
- Work → Files manages files too: `POST …/fs/create|rename|delete`, `PUT …/fs/upload?dir=&name=[&overwrite=1]` (raw body, 100 MB cap), `GET …/fs/download?path=` (folders stream as `.tar.gz`, skip-list honored unless `all=1`). Delete/rename refuse `/`, top-level system folders, and the project root or its ancestors. New entries are chowned to the parent folder's owner when homebased runs as root.

## Deploy

```bash
./build.sh --deploy # Bun compile → dist/homebase → /usr/share/homebased + wrapper + systemd
```

- Active binary: `/usr/share/homebased/homebase` (previous known-good → `homebase.bak`)
- Wrapper `/usr/bin/homebase` (unit `homebased.service`) self-tests, then exec; on failure runs `.bak` with `HOMEBASE_RUNNING_BACKUP=1`
- Deploy syncs `CURSOR_API_KEY` from repo `.env` → `/var/lib/homebased/.env` (VPN/prod uses the latter)
- Version: repo `VERSION` file; status bar + `/api/version`. **Always increment** on code/behavior changes (patch by default).
- Deploy also syncs `CURSOR_MODEL` / `HOMEBASE_JWT_SECRET`. Cursor chat uses in-process `@cursor/sdk` (no separate Node bridge).

Writable state: `/var/lib/homebased` (`HOMEBASE_HOME`). Unit **homebased** runs as **root**; listen port from `HOMEBASE_PORT` in `.env` (default **8080**).

## Capabilities vs non-goals

- **Supports:** local Cursor agents (Home Base context + `homebase_*` in-process tools), optional network **MCP** at `/mcp` (master ON; feature groups incl. presence ON / vision OFF / isolated Chrome browser OFF; MCP tokens blocked from Web `/api`; Home Visitor desktop window (`homevisitor` binary) for VPN/LAN remotes only — Grok-style blob via `homebase_presence_express` mood/form/color/energy/bubble + presence chat; activity without expression shows active for 20s; human-only activity audit), project actions/PTY, Files, View, Vision (Armed), Isolated Chrome (`homebase_browser_*`), Tailscale (default remote path; `docs/REMOTE-ACCESS.md`), WireGuard/Cloudflare, Home Access, optional email alerts (suspicious auth + AI-away), durable chats under `.runtime/chats/`. Grok bot paste guide: `docs/GROK_MCP.md`.
- **Self-deploy / restart:** `./build.sh --deploy` from a Chat/Shell PTY under homebased schedules a detached systemd oneshot (not killed by `KillMode=control-group`). API `POST /api/system/restart/homebased` and tool `homebase_restart_homebased` use `systemd-run --on-active=1s` the same way. MCP/bot self-deploy (`homebase_self_deploy` / `homebase_run_action` deploy) is allowed only when Settings → Self-deploy is on. That switch installs a root-owned helper and a sudoers rule for that helper only — no reusable sudo password is stored. Default off. MCP cannot enable the switch.
- **Cloud Agents:** `/cloud-agents` launches Cursor Cloud Agents. Human cookie launches are not cap- or approval-gated. Bot and MCP launches are. Home Base chat stays on the local SDK.
- **Does not:** Cursor IDE buffer sync, public internet exposure, native PipeWire portal capture (Wayland uses XWayland)

## Do not

- Commit `.env`, `config/projects.json`, personal presets, or `dist/homebase`
- Use cloud Cursor agents (local only)
- Allow scripts outside the project directory
- Weaken auth/TTL or add open CORS for convenience
