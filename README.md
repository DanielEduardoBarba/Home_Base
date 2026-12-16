<p align="center">
  <img src="docs/assets/home-base-lakeside.svg" width="100%" alt="A signal rises from a lakeside cabin under the stars.">
</p>

<h1 align="center">Home Base</h1>

<p align="center">
  <img src="https://img.shields.io/badge/API-Bun-176b70?labelColor=172e49" alt="API: Bun">
  <img src="https://img.shields.io/badge/UI-Next.js-245a89?labelColor=172e49" alt="UI: Next.js">
  <img src="https://img.shields.io/badge/MCP-Streamable_HTTP-485587?labelColor=172e49" alt="MCP: Streamable HTTP">
  <img src="https://img.shields.io/badge/License-MIT-95512c?labelColor=172e49" alt="License: MIT">
</p>

## Key features

1. **Harness engineering** — Factory floors for multi-agent runs with claims and proving (UI: `/factory`; some late proving steps are settings-gated).
2. **Home Base Bots** — Self-hosted teammate AI bots with their own workspaces, group rooms, and scheduled routines.
3. **Work** — Project control plane in the Work dock: apps, shell, files, git, and agent chat.
4. **Agent chats & Cursor jobs** — Talk to local Cursor agents; hand off longer jobs from Chat, MCP, or Self-QA.
5. **MCP server** — Streamable HTTP at `/mcp` for remote AI clients (Bearer tokens; mint in Settings).
6. **View / Vision** — Linux desktop capture and optional armed control (X11 / XWayland).
7. **Remote access** — Tailscale (preferred), WireGuard, or Cloudflare Tunnel from Settings — do not expose plain HTTP publicly.

<p align="center">
  <strong>Home Base is a self-hosted control plane for your laptop.</strong><br>
  From a phone or another machine on your network, we (DevCon1) help you run project apps, a terminal, files, git, and Cursor agent chats — plus optional remote AI clients over MCP.
</p>

<div align="center">

**License:** MIT · [DevCon1 Solutions](https://devcon1solutions.com)<br>
**Legal:** [Terms of Use](docs/TERMS.md) · [Privacy Policy](docs/PRIVACY.md) — the app blocks use until you accept.

</div>

> [!WARNING]
> **Use at your own risk.** Home Base can control shell, files, and screen. Provided AS IS with no liability.

## Quick start

**Need:** a Linux laptop for always-on production (recommended). macOS works for local try-out. Install [Bun](https://bun.sh) and [Node.js](https://nodejs.org) (npm builds the Next.js UI).

```bash
./build.sh --onboarding
```

| Platform | What happens | Open |
|----------|----------------|------|
| **Linux** | `--setup` + seed project `homebase` + `--deploy` (systemd) | `http://localhost:8080/` (or `HOMEBASE_PORT` from `.env`) |
| **macOS** | `--setup` + seed only (deploy is Linux-only) | then `./build.sh --run` → `http://localhost:3081/` |

1. Create a password and finish in-app setup (PIN, Cursor API key, remote access).
2. Open **Work → Chat** — the **Home Base** project is already registered.
3. Add more apps with **New workspace**, MCP (`homebase_project_upsert`), or `./build.sh --add-project`.

> [!TIP]
> Safe to re-run `--onboarding` / `--setup`; they do not wipe other projects.

### Phone / remote access (in the app)

Prefer **Settings → Remote Access** (Tailscale MagicDNS). Alternatives:

| Choice | Notes |
|--------|--------|
| **Tailscale** | Sign in from Settings; use `http://<magicdns>:8080` (or the HTTPS serve URL if shown) |
| **WireGuard** | UDP **51820**; set a public endpoint in settings before client QR/config |
| **Cloudflare Tunnel** | Paste a tunnel token; put Access in front of any public HTTPS name |

> [!WARNING]
> Do **not** port-forward Home Base’s HTTP port to the open internet.

## Features

### Workspaces

- **Projects / workspaces** — register repos (this checkout seeds as `homebase`); run configured actions and ports
- **Shell, Files, Git** — PTY terminal, file browser/editor, git status and ops in the Work dock
- **View / Vision** — Linux desktop capture and optional armed control (X11 / XWayland)

### Agents & automation

- **Agent chats & Cursor jobs** — talk to local Cursor agents; hand off longer jobs via Chat, MCP, or Self-QA
- **MCP server** — Streamable HTTP at `/mcp` for remote AI clients (Bearer tokens; not session JWTs)
- **Bots** — persistent seatmate agents with their own workspaces under `~/BOT_WORKSPACES`
- **Factory** — multi-agent floor runs with claims and proving (UI: `/factory`)

### Access & settings

- **Remote access** — Tailscale (preferred), WireGuard, or Cloudflare Tunnel — do not expose plain HTTP publicly
- **Home Access** — optional house widgets (off by default)
- **Logs & Settings** — session logs, PIN, Cursor key vault, Git/GitHub, MCP, security audit

## Usage

### Projects

- First setup registers **this repo** as project id `homebase`.
- Registry: `config/projects.json` (gitignored). Presets: `config/presets/` (`homebase`, `example`, `unity`).
- MCP workspaces live under `~/MCP_WORKSPACES` when created from tools.

```bash
./build.sh --add-project --preset example --path /path/to/your-repo
./build.sh --add-project --path /path/to/repo --id myapp --name "My App"
```

### Work dock (Homework)

Bottom dock: **Apps**, **Shell**, **Files**, **Chat**; plus **Git**, **View**, **Logs** (or under **More** on narrow screens).

| Area | Purpose |
|------|---------|
| **Home** | Dashboard |
| **Work / Homework** | Control plane for a selected project |
| **Agent** | Lightweight project chat |
| **Bots** | Persistent bots and team rooms |
| **Factory** | Floor runs and proving |
| **Vision** | Desktop look / armed control (Linux) |
| **Home Access** | Advanced widgets — enable under Settings → Appearance |
| **Settings** | Theme, PIN, Cursor key, remote access, MCP, Git/GitHub, security, About |

### Cursor jobs & Self-QA

Hand off a whole coding job to Cursor on the laptop (Chat tools, MCP `homebase_cursor_job`, or UI). Prefer a webhook callback over tight status polling.

Self-QA sprint: `./build.sh --selfqa` (options: `--goal`, `--goal-file`, `--cycles`, `--max-minutes`, `--testers`, `--dry-run`). Docs: [docs/SELFQA.md](docs/SELFQA.md).

### MCP server

Settings → Remote access → **MCP Server**. Streamable HTTP at `/mcp`. Mint revocable Bearer tokens in the UI — session JWTs are not accepted on `/mcp`, and MCP tokens are rejected on `/api`. Guide: [docs/HOMEBASE-MCP-GUIDE.md](docs/HOMEBASE-MCP-GUIDE.md).

### Git & GitHub

Settings → **Git & GitHub**: git/gh run in the operator login-shell env by default so pushes match your own terminal. Home Base does not store GitHub tokens.

### Remote access

Tailscale is the path that works without router changes. WireGuard and Cloudflare Tunnel are available in Settings. Details: [docs/REMOTE-ACCESS.md](docs/REMOTE-ACCESS.md).

### Auth (short)

- Terms + Privacy must be accepted before continued use
- Password (set/change on localhost) → JWT (**24h** TTL)
- Optional App PIN
- Share QR: one-time redeem (**20s**) → JWT (never embeds the password)
- Same-origin API only (`/api`, `/ws`)

## Configuration

`--setup` / `--onboarding` create `.env` when missing (no Cursor key — set that in the app). On Linux they also set View display vars.

| Variable | Role |
|----------|------|
| `HOMEBASE_PORT` | Listen port (default `8080` in production; `--run` forces API `8081`) |
| `HOMEBASE_HOST` | Bind address (default `0.0.0.0`) |
| `HOMEBASE_HOME` | State root (checkout in dev; `/var/lib/homebased` in production) |
| `HOMEBASE_RUNTIME` | Runtime dir (default `$HOMEBASE_HOME/.runtime`) |
| `HOMEBASE_PROJECTS` | Projects registry path (default `config/projects.json`) |
| `HOMEBASE_JWT_SECRET` | Optional JWT HMAC override (else `.runtime/jwt_secret`) |
| `HOMEBASE_TRUSTED_PROXIES` | Comma/space IPs or CIDRs allowed to set `X-Forwarded-For` |
| `HOMEBASE_CALLBACK_AUTH` | **Deprecated for delivery.** One-time import into Settings → Job webhook auth if the vault is empty; remove from `.env` afterward |
| `CURSOR_MODEL` | Default model (`auto` in generated `.env`; code fallback `composer-2.5` if unset) |
| `CURSOR_API_KEY` | Optional override — prefer the in-app encrypted vault |
| `HOMEBASE_DISPLAY` / `HOMEBASE_XAUTHORITY` | Linux View (X11) only |
| `HOMEBASE_HTTPS_PORT` | Local TLS listen port (default `8443`; `0`/`off` disables) |
| `HB_WG_DIR` | Test-only override of `/etc/wireguard` |

## Deploy

Linux production only:

```bash
./build.sh --deploy              # compile binary → install + systemd
./build.sh --deploy --presenceapp  # also force-rebuild Home Visitor (Tauri)
./build.sh --bin                 # compile dist/homebase only
./build.sh --service             # install homebased.service only
```

> [!NOTE]
> If `--deploy` runs inside the live `homebased` process (e.g. Chat Shell), it schedules a **detached** systemd oneshot and returns so restart cannot kill the deploy.

| Path | Role |
|------|------|
| `/usr/share/homebased/homebase` | Active binary |
| `/usr/share/homebased/homebase.bak` | Last known-good |
| `/usr/bin/homebase` | Wrapper (self-test → exec, else backup) |
| `homebased.service` | systemd unit → `/usr/bin/homebase` |
| `/var/lib/homebased` | `HOMEBASE_HOME` — `.env`, config, `.runtime` |
| `dist/homevisitor` | Optional Tauri presence window |

```bash
sudo systemctl status homebased
sudo systemctl restart homebased
```

### Other `./build.sh` commands

```bash
./build.sh --setup                 # Bun server + web (Next) deps, JWT, seed homebase, agent CLI
./build.sh --run                   # Dev: API :8081 + Next :3081 (proxies /api + /ws)
./build.sh --clean                 # Wipe caches (.env + projects kept)
./build.sh --clean --setup         # Clean then reinstall deps
./build.sh --selfqa [options]      # Self-QA sprint
./build.sh -h|--help
```

## Troubleshooting

| Symptom | Try |
|---------|-----|
| Can’t reach from phone | Tailscale up? Tunnel running? Prefer MagicDNS or Cloudflare HTTPS — not open HTTP |
| Chat says key missing | Settings → Cursor API key |
| Session expired | Sign in again (24h JWT TTL or password changed) |
| Deploy on Mac fails | Expected — use `./build.sh --run`; deploy on Linux |
| View / Vision blank | Linux X11 (or XWayland); check `HOMEBASE_DISPLAY` / `HOMEBASE_XAUTHORITY` |

### Tests

```bash
cd server && bun run typecheck && bun test
HOMEBASE_SELF_TEST=1 bun run server/src/entry.ts
cd web && npm run typecheck && npm run build
```

## Project layout

| Path | Role |
|------|------|
| `server/` | Bun TypeScript API, MCP, jobs, bots |
| `web/` | Next.js UI (static export → `web/dist`) |
| `homevisitor/` | Optional Tauri presence mini-app |
| `config/` | Presets + local `projects.json` (gitignored) |
| `packaging/` | systemd unit and `/usr/bin/homebase` wrapper |
| `scripts/` | Helpers (Self-QA, homevisitor build, …) |
| `docs/` | Guides (MCP, remote access, Self-QA, legal) |
| `build.sh` | Setup, run, deploy, add-project, Self-QA |
| `VERSION` | Release version string |

Agent-oriented notes: [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE) · [Terms](docs/TERMS.md) · [Privacy](docs/PRIVACY.md)
