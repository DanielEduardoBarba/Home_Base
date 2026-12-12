# Home Base

Control your laptop from your phone — run apps, shell, files, and chat with local Cursor agents.

**License:** MIT · [DevCon1 Solutions](https://devcon1solutions.com) · daniel@devcon1solutions.com  
**Use at your own risk.** Home Base can control shell, files, and screen. Provided AS IS with no liability.  
**Legal:** [Terms of Use](docs/TERMS.md) · [Privacy Policy](docs/PRIVACY.md) — the app blocks use until you accept.

---

## Get started

1. **Need:** a Linux laptop for always-on (recommended). Mac works to try it out.
2. Install [Bun](https://bun.sh) and [Node.js](https://nodejs.org) if you don’t have them.
3. Clone this repo, then run:

```bash
./build.sh --onboarding
```

4. Open the URL it prints (`http://localhost:8080/` by default on Linux, or follow the Mac tip for `--run`).
5. Create a password → finish the short in-app setup (PIN, Cursor key, phone access).
6. Open **Homework → Chat** — the **Home Base** project is already there. Start building.
7. Add more apps with **New workspace** in Work (create a folder or register an existing repo).

That’s it.

### Phone access (in the app)

Pick one during setup (or later in Settings):

| Choice | What you do |
|--------|-------------|
| **WireGuard** | Install on the laptop → forward one **UDP** port on your router → scan the phone QR |
| **Cloudflare Tunnel** | Install `cloudflared` → paste a tunnel token → open the HTTPS link on your phone |

Do **not** port-forward Home Base’s HTTP port to the public internet.

---

## What `--onboarding` does

1. `--setup` — install deps, JWT secret  
2. Seeds this repo as the **Home Base** project  
3. **Linux:** `--deploy` (binary + systemd; port from `HOMEBASE_PORT` in `.env`, default **8080**)  
4. **Mac:** setup only — then `./build.sh --run` for `http://localhost:3081/`

Safe to run again. It won’t wipe other projects.

### Other commands

```bash
./build.sh --setup          # deps + seed Home Base project
./build.sh --run            # dev API :8081 + Next :3081
./build.sh --deploy         # Linux production only
./build.sh --add-project --preset example --path /path/to/repo
./build.sh --clean          # wipe caches (.env + projects kept)
```

---

## After login

| Area | Purpose |
|------|---------|
| **Home** | Dashboard |
| **Home Agent** | Simple project chat |
| **Homework** | Full control plane (Apps, Work, Chat, Shell, Files, View, Logs) |
| **Settings** | Theme, PIN, Cursor key, WireGuard, Cloudflare, MCP Server, reset / erase, About |
| **Home Access** | Advanced (off by default) — house widgets; enable under Settings → Appearance |


---

## Projects

- First install registers **this repo** as project `homebase`.
- Add more with **New workspace** in Work, Chat tools (`homebase_project_upsert`), or:

```bash
./build.sh --add-project --preset example --path /path/to/your-repo
```

Registry: `config/projects.json` (gitignored). Presets live in `config/presets/`.

---

## Auth & security

- Terms of Use + Privacy Policy must be accepted (install-level) before bootstrap / continued use
- Password (localhost only to set/change) → JWT (24h)
- Optional App PIN (server-side lock)
- Cursor API key stored **encrypted** in `.runtime/` (set in the app)
- Share QR: one-time redeem (20s) → JWT — never embeds the password
- Same-origin API only (`/api`, `/ws`)
- **MCP Server** (Settings → Remote access, master default On): Streamable HTTP at `/mcp` for AI clients on VPN/LAN (e.g. Grok bots). Mint revocable Bearer tokens — session JWTs are not accepted on `/mcp`; MCP tokens are rejected on `/api` (Web GUI is humans-only via password + optional PIN). Feature toggles include presence (On) and vision (Off by default). Native **Tauri** Home Visitor mini-app (`homevisitor/`, binary `homevisitor`) pops up when remotes are active (`./scripts/build-homevisitor.sh`). Activity history (Settings → Security) audits Web + MCP for humans only.
- **Git & GitHub** (Settings): git/gh for MCP and the web GUI run in the operator’s login-shell env by default (seat user + HOME/PATH/keyring via `setpriv`), so pushes match your own terminal. Guided install / `gh auth login` / `gh auth setup-git` / connection test — Home Base never stores GitHub tokens.

---

## Production layout (Linux)

- Unit: `homebased.service` → `/usr/bin/homebase`
- Port: `HOMEBASE_PORT` in `/var/lib/homebased/.env` (default **8080** — change it and redeploy)
- State: `/var/lib/homebased`
- Prefer VPN or Cloudflare Tunnel — not public HTTP

```bash
sudo systemctl status|restart homebased
```

---

## Env

`--setup` / `--onboarding` create `.env` when missing (no Cursor key). On Linux it also sets `HOMEBASE_DISPLAY` / `HOMEBASE_XAUTHORITY` for View. Cursor key is set in the app.

| Var | Role |
|-----|------|
| `HOMEBASE_PORT` | Production listen port (default `8080`; honored on deploy) |
| `HOMEBASE_HOST` | Bind address |
| `HOMEBASE_JWT_SECRET` | Optional JWT HMAC override |
| `HOMEBASE_CALLBACK_AUTH` | **Deprecated for delivery.** One-time imported into Settings → Job webhook auth if the vault is empty. Remove from `.env`; `/api/health` reports `callbackAuthEnvSet` (boolean only) until it is gone. Per-job `callbackAuth` still overrides the vault default. |
| `CURSOR_MODEL` | Default model |
| `CURSOR_API_KEY` | Optional override (prefer in-app vault) |
| `HOMEBASE_DISPLAY` / `HOMEBASE_XAUTHORITY` | Linux View (X11) only |
| `HB_WG_DIR` | Test-only override of `/etc/wireguard` |

---

## Troubleshooting

| Symptom | Try |
|---------|-----|
| Can’t reach from phone | VPN up? Tunnel running? Prefer WireGuard IP or Cloudflare HTTPS URL |
| Chat says key missing | Settings → Cursor API key |
| Session expired | Sign in again (24h TTL or password changed) |
| Deploy on Mac fails | Expected — use `./build.sh --run` on Mac; deploy on Linux |

---

## Tests

```bash
cd server && bun run typecheck && bun test
HOMEBASE_SELF_TEST=1 bun run server/src/entry.ts
cd web && npm run typecheck && npm run build
```

---

## Factory

A Factory Floor keeps an append-only claims ledger at `.runtime/factory/claims/<floorId>.jsonl` (mode `0600`). Each row ends with a newline. If the file is non-empty and the last byte is not a newline, the next append writes that newline first so a torn last line is not glued onto the new row.

Final proving stays fail-closed. A missing ledger is an empty ledger. A ledger that is whitespace-only, torn on the last line, valid rows followed by a torn or garbage line, or a broken hash chain does not pass. The floor is **needs you** with the message `claims ledger damaged`.

The floor owner repairs it with `POST /api/factory/floors/:id/claims/repair` (cookie session and CSRF, same rule as other Floor writes) or the admin MCP tool `homebase_factory_claims_repair` (same operator gate as the other Factory tools). Repair keeps the longest valid prefix of rows and moves the bad tail into `<ledger>.damaged-<timestamp>` next to the ledger (mode `0600`). Those bytes are not deleted. It then checks the chain and, when final proving is on and a run already exists, proves that run again.

## Known limits

- **1.29.4:** `bindHost` defaults to `0.0.0.0` so Home Base is reachable on the LAN and VPN. The SDK host sandbox has no network of its own (`--unshare-net`, no slirp). Its only egress is a unix socket to a host proxy that allows the Cursor API hostnames and nothing else. A worker can still send Cursor API traffic through that proxy, because the SDK process holds the Cursor key, and nothing else. The proxy allows those Cursor hosts no matter which API key is presented, so a worker could send the throwaway project copy to a Cursor account it controls. DNS inside the sandbox fails because `resolv.conf` is not mounted. Host loopback and the host's LAN addresses are not reachable from the sandbox.
- **1.29.5:** the SDK worker calls `prctl(PR_SET_DUMPABLE, 0)` before it accepts the key frame, so a model shell cannot read that process's memory, environment, or attach with ptrace. Logged-out `GET /api/health` returns only `ok` and `version`.
- **1.29.6:** a failed signature never leaves the object. Git 2.43's ssh tag path (`sign_buffer_ssh`) returns a positive exit code, and `build_tag_object` only aborts when that call is negative, so `git tag -s` with `gpg.format=ssh` can exit 0 and keep an unsigned tag. Operator git deletes that new ref. Push names `refs/heads/<branch>:refs/heads/<branch>` from the caller's branch, and the protected-branch check uses that destination.
- **1.29.7:** publishing a GitHub repo may push `development` and `development_grok` only after `ls-remote` shows that this same create left the remote empty. `main` and `master` are not pushed. The branch names are those constants, not `HEAD`. Unsigned-object rollback only rewrites local `refs/heads` and `refs/tags`.
- **1.29.8:** generated WireGuard client configs use public DNS (`1.1.1.1, 8.8.8.8`) instead of the LAN router, so a remote device keeps internet access on the VPN. Settings remembers its last sub-scene in `localStorage` (`hb-settings-scene`) and reopens it after a PIN unlock or leaving the view.
- **1.29.9:** WireGuard state follows the runtime directory chosen before `config` is imported.
- **1.29.10:** a client download refreshed the endpoint and LAN CIDR from the public IP. **1.29.13** removes that lookup.
- **1.29.11:** Tailscale is the default remote path (MagicDNS). `wg0` keeps its server key and registers a peer before a client config is returned. Daemon start runs `wg syncconf`.
- **1.29.12:** Settings and `homebase remote tailscale login` show the sign-in link Tailscale prints, plus a QR, and poll until the node is running.
- **1.29.13:** Tailscale is the only off-LAN route. Public-IP lookup is deleted. A WireGuard endpoint is the tailnet name when Tailscale is up, and the LAN address otherwise. Tailscale, cloudflared, and WireGuard install from official apt/dnf repos through one helper.
- **1.29.14:** installer tests keep a real `wg` off `PATH`. Tailscale sign-in is the browser link only: the auth-key route, its stored file, and `--auth-key` are gone. The WireGuard handshake note lives in `docs/REMOTE-ACCESS.md` with documentation addresses only.
- **1.29.15:** the server WireGuard interface never sets `DNS=`, so `wg-quick` cannot replace the laptop resolver. A leftover `DNS=` line is stripped on enable.
- **1.29.16:** a WireGuard client DNS fallback to public resolvers is traced. A failed resolver-hook removal or config mode change is warned.
- **1.29.17:** chat SDK workers are not wrapped in bwrap when setpriv drops to the seat user, and the Settings Cursor key is preferred over a stale env key.
- **1.29.18:** askpass accepts the seat grant mode, a dropped user cannot read the vault files, and the Cursor key import script takes paths from flags or env and does not print a key fragment. Recursive stays off unless a caller opts in. A Cursor job stores the CLI token usage on the run and in the webhook (`usage.inputTokens`, `usage.outputTokens`, `usage.totalTokens`, and `model`).
- **1.29.19:** askpass tests use a group the runner belongs to and a private runtime, the key-import hint stores no key characters, and a boot-replayed callback still carries token usage.
- **1.29.20:** a WireGuard client Endpoint is only the public hostname or address saved in settings. The panel shows the live LAN address separately and does not cache it. No client config or QR is issued until that public endpoint is set, and Home Base does not look up a public IP.
- Production / WireGuard host / View (X11) are **Linux-first**
- View/Vision: X11 on older Ubuntu; Ubuntu 26+ Wayland via XWayland (same worker)
- Intended access: VPN or Cloudflare — not open internet without a password

Full agent notes: [AGENTS.md](AGENTS.md)


## Self-QA

Cyclic Dev+QA sprint on the Cursor agent CLI: `./build.sh --selfqa` (UI: Work → Apps → Self-QA sprint; MCP: `homebase_selfqa`). See `docs/SELFQA.md`.
