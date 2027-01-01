#!/usr/bin/env bash
# =============================================================================
# Home Base · build.sh — setup, project config, run, binary, service, deploy
# =============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"
# Toolchain lookup for root self-deploy (secure_path, HOME=/root).
# shellcheck source=scripts/hb-deploy-toolchain.sh
source "$ROOT/scripts/hb-deploy-toolchain.sh"

DO_SETUP=false
DO_RUN=false
DO_BIN=false
DO_SERVICE=false
DO_DEPLOY=false
DO_CLEAN=false
DO_HELP=false
DO_SELFQA=false
SELFQA_ARGS=()
DO_ONBOARDING=false
# Force rebuild of Home Visitor (presence) Tauri app even when version unchanged.
FORCE_PRESENCE_APP=false
# Set when a detached systemd unit is already running deploy (avoid re-schedule loop).
FROM_DETACHED=false
# Runtime: Bun TypeScript server (server/) + Next.js static SPA (web/).
ADD_PRESET=""
ADD_PATH=""
ADD_ID=""
ADD_NAME=""

OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
IS_LINUX=false
[[ "$OS_NAME" == "Linux" ]] && IS_LINUX=true

# Portable helpers (GNU + BSD / macOS)
sed_inplace() {
  local expr="$1" file="$2"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    sed -i '' "$expr" "$file"
  else
    sed -i "$expr" "$file"
  fi
}

stat_owner() {
  local path="$1"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    stat -f '%Su' "$path" 2>/dev/null || echo ""
  else
    stat -c '%U' "$path" 2>/dev/null || echo ""
  fi
}

lan_ip_guess() {
  if command -v ip >/dev/null 2>&1; then
    ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -1
    return 0
  fi
  if command -v ifconfig >/dev/null 2>&1; then
    ifconfig 2>/dev/null | awk '/inet / && $2 != "127.0.0.1" { print $2; exit }'
    return 0
  fi
  hostname -I 2>/dev/null | awk '{print $1}' || true
}

require_linux() {
  local feature="$1"
  if [[ "$IS_LINUX" != true ]]; then
    echo "Error: ${feature} requires Linux (this host is ${OS_NAME})." >&2
    echo "  On Mac: ./build.sh --setup && ./build.sh --run" >&2
    return 1
  fi
  return 0
}

BIN_OUT_DIR="$ROOT/dist"
# Binary + /usr/bin wrapper are homebase; systemd unit stays homebased.service.
BIN_NAME="homebase"
BIN_PATH="$BIN_OUT_DIR/$BIN_NAME"
INSTALL_SHARE="/usr/share/homebased"
INSTALL_BIN_REAL="$INSTALL_SHARE/homebase"
INSTALL_BIN_BAK="$INSTALL_SHARE/homebase.bak"
# Older deploys used homebased as the share binary / wrapper name
LEGACY_SHARE_BIN="$INSTALL_SHARE/homebased"
LEGACY_SHARE_BAK="$INSTALL_SHARE/homebased.bak"
LEGACY_WRAPPER="/usr/bin/homebased"
INSTALL_WRAPPER="/usr/bin/homebase"
WRAPPER_SRC="$ROOT/packaging/homebased-wrapper.sh"
# Back-compat name used in messages
INSTALL_BIN="$INSTALL_WRAPPER"
SERVICE_NAME="homebased.service"
SERVICE_SRC="$ROOT/packaging/homebased.service"
SERVICE_DST="/etc/systemd/system/$SERVICE_NAME"
HOMEBASE_VAR="/var/lib/homebased"
VERSION_FILE="$ROOT/VERSION"
# Pre-homebased unit name (removed on deploy)
LEGACY_SERVICE="homebase.service"
LEGACY_VAR="/var/lib/homebase"
HB_SEAT_BUILD_DIR=""

if [[ "${HOMEBASE_SELF_DEPLOY_TEST:-}" == "1" && -n "${HOMEBASE_TEST_INSTALL_ROOT:-}" ]]; then
  INSTALL_SHARE="${HOMEBASE_TEST_INSTALL_ROOT}/usr/share/homebased"
  INSTALL_BIN_REAL="$INSTALL_SHARE/homebase"
  INSTALL_BIN_BAK="$INSTALL_SHARE/homebase.bak"
  LEGACY_SHARE_BIN="$INSTALL_SHARE/homebased"
  LEGACY_SHARE_BAK="$INSTALL_SHARE/homebased.bak"
  LEGACY_WRAPPER="${HOMEBASE_TEST_INSTALL_ROOT}/usr/bin/homebased"
  INSTALL_WRAPPER="${HOMEBASE_TEST_INSTALL_ROOT}/usr/bin/homebase"
  INSTALL_BIN="$INSTALL_WRAPPER"
  SERVICE_DST="${HOMEBASE_TEST_INSTALL_ROOT}/etc/systemd/system/$SERVICE_NAME"
  HOMEBASE_VAR="${HOMEBASE_TEST_INSTALL_ROOT}/var/lib/homebased"
  LEGACY_VAR="${HOMEBASE_TEST_INSTALL_ROOT}/var/lib/homebase"
fi

# Ports: prod defaults to HOMEBASE_PORT from .env (8080). Dev sits beside prod.
DEV_API_PORT=8081
DEV_WEB_PORT=3081
DEFAULT_PROD_PORT=8080
PROD_PORT="$DEFAULT_PROD_PORT"

# Read HOMEBASE_PORT from a .env file (first match), else default.
read_homebase_port() {
  local env_file="${1:-}"
  local raw=""
  if [[ -n "$env_file" && -f "$env_file" ]]; then
    raw="$(grep -E '^HOMEBASE_PORT=' "$env_file" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d ' ' || true)"
  fi
  if [[ -z "$raw" && -f "$ROOT/.env" ]]; then
    raw="$(grep -E '^HOMEBASE_PORT=' "$ROOT/.env" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d ' ' || true)"
  fi
  if [[ "$raw" =~ ^[0-9]+$ ]] && [[ "$raw" -ge 1 && "$raw" -le 65535 ]]; then
    echo "$raw"
  else
    echo "$DEFAULT_PROD_PORT"
  fi
}

# Refresh PROD_PORT from repo or prod .env (call before deploy/service checks).
refresh_prod_port() {
  if [[ -f "$HOMEBASE_VAR/.env" ]]; then
    PROD_PORT="$(read_homebase_port "$HOMEBASE_VAR/.env")"
  else
    PROD_PORT="$(read_homebase_port "$ROOT/.env")"
  fi
}

# Create .env when missing: from .env.example, no CURSOR_API_KEY; View vars on Linux only.
write_default_env() {
  local dest="${1:-$ROOT/.env}"
  if [[ -f "$dest" ]]; then
    return 0
  fi
  echo "  creating $dest (defaults · no Cursor key)"
  local seat_user seat_home xauth
  seat_user="${SUDO_USER:-$(id -un)}"
  if [[ "$seat_user" == "root" ]]; then
    seat_home="/root"
  else
    seat_home="$(getent passwd "$seat_user" 2>/dev/null | cut -d: -f6 || echo "/home/$seat_user")"
  fi
  xauth="${seat_home}/.Xauthority"

  {
    echo "# Home Base — generated by ./build.sh --setup / --onboarding"
    echo "# Cursor API key: set in the app (encrypted). Do not put CURSOR_API_KEY here."
    echo ""
    echo "HOMEBASE_HOST=0.0.0.0"
    echo "HOMEBASE_PORT=${DEFAULT_PROD_PORT}"
    echo "CURSOR_MODEL=auto"
    if [[ "$IS_LINUX" == true ]]; then
      echo ""
      echo "# View (X11) — Linux only"
      echo "HOMEBASE_DISPLAY=:0"
      echo "HOMEBASE_XAUTHORITY=${xauth}"
    fi
  } > "$dest"
  chmod 600 "$dest" 2>/dev/null || true
}

bun_server_dir() {
  echo "$ROOT/server"
}

usage() {
  cat <<EOF
Home Base · build.sh

USAGE
  ./build.sh --onboarding         Recommended: setup + seed Home Base project + deploy (Linux)
                                  On Mac: setup + seed, then use --run
  ./build.sh --setup              Install Bun server + web (Next) + homevisitor deps,
                                  JWT secret, seed project; install Cursor agent CLI if missing;
                                  build Tauri homevisitor binary when possible
  ./build.sh --clean              Remove Python/Nuitka leftovers, .runtime, build + setup caches
  ./build.sh --run                Dev: Bun API + Next (hotkeys r/a/w/q/h)
  ./build.sh --add-project --preset NAME --path /abs/or/rel/path
  ./build.sh --add-project --path /abs/or/rel/path [--id ID] [--name NAME]
  ./build.sh --bin                Bun compile → dist/homebase (+ presence only if version changed)
  ./build.sh --bin --presenceapp  Also force-rebuild Tauri Home Visitor (presence)
  ./scripts/build-homevisitor.sh [--install]
                                  Tauri Home Visitor mini-app → dist/homevisitor
  ./build.sh --service            Install homebased.service (Linux only)
  ./build.sh --deploy             --bin → install + systemd (Linux only). Skips presence
                                  rebuild when homevisitor/VERSION matches last deploy
                                  (pass --presenceapp to force)
  ./build.sh --deploy --presenceapp
                                  Force presence Tauri rebuild during deploy
  ./build.sh --deploy --from-detached
                                  Internal: already scheduled outside homebased cgroup
  ./build.sh --selfqa [options]  Self-QA sprint (scripts/selfqa/run.sh)
                                  --goal|--goal-file|--cycles|--max-minutes|--testers|--dry-run
  ./build.sh -h|--help

  --clean keeps .env and config/projects.json. Pair with --setup to rebuild deps:
    ./build.sh --clean --setup

Self-deploy: if --deploy runs inside homebased (e.g. Chat Shell), it schedules a
detached systemd oneshot and returns — stop/restart cannot kill the deploy.

Projects live in config/projects.json (gitignored). Presets are templates
(actions/ports only) — always pass --path for where the repo lives.
--onboarding / --setup auto-adds this repo as the Home Base project.

Deployed layout:
  /usr/share/homebased/homebase       active binary (root:root 755)
  /usr/share/homebased/homebase.bak   last known-good
  /usr/share/homebased/homevisitor  optional Tauri presence window
  /usr/bin/homebase                   wrapper (self-test → exec, else backup)
  homebased.service                   systemd unit → /usr/bin/homebase
  HOMEBASE_HOME=/var/lib/homebased    .env / config / runtime (root:root)
  dist/homebase                       always reclaimed to the workspace user
  dist/homevisitor              Tauri presence (when Rust/webkit deps available)
Safe as you (sudo) or root — ownership is normalized each deploy.
Production binds HOMEBASE_PORT from .env (default ${DEFAULT_PROD_PORT}).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --onboarding) DO_ONBOARDING=true; shift ;;
    --setup) DO_SETUP=true; shift ;;
    --clean) DO_CLEAN=true; shift ;;
    --run) DO_RUN=true; shift ;;
    --bin) DO_BIN=true; shift ;;
    --service) DO_SERVICE=true; shift ;;
    --deploy) DO_DEPLOY=true; shift ;;
    --presenceapp|--presence-app|--homevisitor)
      FORCE_PRESENCE_APP=true
      shift
      ;;
    --from-detached|--detached) FROM_DETACHED=true; shift ;;
    --add-project) shift ;;
    --preset) ADD_PRESET="${2:-}"; shift 2 ;;
    --path) ADD_PATH="${2:-}"; shift 2 ;;
    --id) ADD_ID="${2:-}"; shift 2 ;;
    --name) ADD_NAME="${2:-}"; shift 2 ;;
    --selfqa)
      DO_SELFQA=true
      shift
      SELFQA_ARGS=("$@")
      break
      ;;
    -h|--help) DO_HELP=true; shift ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

# If only --preset/--path without other actions, treat as add-project
if [[ "$DO_SETUP" == false && "$DO_RUN" == false && "$DO_HELP" == false \
   && "$DO_BIN" == false && "$DO_SERVICE" == false && "$DO_DEPLOY" == false \
   && "$DO_CLEAN" == false && "$DO_ONBOARDING" == false && "$DO_SELFQA" == false ]]; then
  if [[ -n "$ADD_PRESET" || -n "$ADD_PATH" ]]; then
    :
  else
    DO_HELP=true
  fi
fi

if [[ "$DO_HELP" == true ]]; then
  usage
  exit 0
fi

# Privilege model: ONE sudo password for the whole install/deploy.
# Never use pkexec here — each pkexec call re-prompts (30+ times on --service).
PRIV_MODE="" # root | sudo | (empty until ensure_priv_session)
_SUDO_KEEPALIVE_PID=""

have_controlling_tty() {
  { true </dev/tty; } 2>/dev/null
}

# Home Base Chat/PTY injects SUDO_ASKPASS (+ REQUIRE=1 / HOMEBASE_CHAT_SUDO=1).
# Those sessions still have a PTY /dev/tty — do NOT use a classic TTY password
# prompt there, or the human never sees the Chat sudo card.
chat_askpass_ready() {
  # Need an executable askpass the seat can actually run (ACL mask matters).
  [[ -n "${SUDO_ASKPASS:-}" && -x "${SUDO_ASKPASS}" ]] || return 1
  local _secret
  _secret="$(dirname "${SUDO_ASKPASS}")/hook_secret"
  [[ -r "$_secret" && -s "$_secret" ]] || return 1
  [[ "${SUDO_ASKPASS_REQUIRE:-}" == "1" || "${HOMEBASE_CHAT_SUDO:-}" == "1" ]]
}

# Prod runtime only — NEVER fall back to a git-checkout .runtime askpass.
# Checkout helpers write pending/secret under APP_PROJECTS while live homebased
# polls /var/lib/homebased — UI shows no sudo card and deploy looks "stuck".
discover_chat_askpass() {
  local _ask _secret _home
  _home="${HOMEBASE_HOME:-/var/lib/homebased}"
  for _ask in \
    "${_home}/.runtime/sudo-askpass" \
    "/var/lib/homebased/.runtime/sudo-askpass"; do
    [[ -x "$_ask" && -r "$_ask" ]] || continue
    _secret="$(dirname "$_ask")/hook_secret"
    [[ -r "$_secret" && -s "$_secret" ]] || continue
    export SUDO_ASKPASS="$_ask"
    export SUDO_ASKPASS_REQUIRE=1
    return 0
  done
  return 1
}

# If an agent/shell pointed SUDO_ASKPASS at a checkout helper, force prod.
prefer_prod_askpass() {
  local prod="/var/lib/homebased/.runtime/sudo-askpass"
  local prod_secret="/var/lib/homebased/.runtime/hook_secret"
  [[ -x "$prod" && -r "$prod_secret" && -s "$prod_secret" ]] || return 0
  case "${SUDO_ASKPASS:-}" in
    */APP_PROJECTS/*/.runtime/sudo-askpass|*/home_base/.runtime/sudo-askpass)
      echo "  ${C_DIM}note: ignoring checkout askpass; using ${prod}${C_RESET}"
      export SUDO_ASKPASS="$prod"
      export SUDO_ASKPASS_REQUIRE=1
      ;;
  esac
}

ensure_priv_via_chat_askpass() {
  local why="$1"
  prefer_prod_askpass
  export HOMEBASE_SUDO_FOR="$why"
  echo ""
  echo "  ${C_BOLD}Administrator access${C_RESET} needed (${why})."
  echo "  ${C_DIM}→ Approve in the Home Base sudo card (Allow saved / type password).${C_RESET}"
  echo "  ${C_DIM}→ askpass=${SUDO_ASKPASS:-unset}${C_RESET}"
  echo ""
  if ! sudo -A -v; then
    echo "Error: sudo authentication failed for $why" >&2
    echo "    Unlock sudo in the Home Base card, then retry." >&2
    echo "    If no card appeared: askpass wrote to the wrong runtime (checkout vs /var/lib/homebased)." >&2
    exit 1
  fi
  echo "  ${C_GREEN}✓${C_RESET} sudo ok (Chat askpass)"
  PRIV_MODE="sudo"
}

ensure_priv_session() {
  local why="${1:-homebased install}"
  if [[ "${PRIV_MODE}" == "root" || "${PRIV_MODE}" == "sudo" ]]; then
    return 0
  fi
  if [[ "$(id -u)" -eq 0 ]]; then
    PRIV_MODE="root"
    return 0
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    echo "Error: sudo is required for $why" >&2
    exit 1
  fi

  if sudo -n true 2>/dev/null; then
    PRIV_MODE="sudo"
  else
    prefer_prod_askpass
    # Work/Chat/agent already inject SUDO_ASKPASS + HOMEBASE_CHAT_SUDO — use card.
    # If askpass is unreadable (ACL mask stuck), fall through to a real TTY when
    # one exists so bootstrap deploys are not hard-blocked.
    if ! chat_askpass_ready && [[ "${HOMEBASE_CHAT_SUDO:-}" == "1" || "${SUDO_ASKPASS_REQUIRE:-}" == "1" ]]; then
      discover_chat_askpass || true
      prefer_prod_askpass
    fi
    if chat_askpass_ready; then
      ensure_priv_via_chat_askpass "$why"
    elif have_controlling_tty; then
      unset SUDO_ASKPASS SUDO_ASKPASS_REQUIRE HOMEBASE_SUDO_FOR HOMEBASE_CHAT_SUDO || true
      echo ""
      echo "  ${C_BOLD}Administrator access${C_RESET} needed (${why})."
      echo "  ${C_DIM}Enter your laptop password — cached for this run.${C_RESET}"
      echo "  ${C_DIM}(Chat askpass unavailable or ACL blocked — terminal fallback)${C_RESET}"
      echo ""
      if ! sudo -v </dev/tty 2>/dev/tty; then
        echo "  ${C_RED}✗${C_RESET} sudo authentication failed" >&2
        exit 1
      fi
      echo "  ${C_GREEN}✓${C_RESET} sudo ok"
      PRIV_MODE="sudo"
    else
      discover_chat_askpass || true
      prefer_prod_askpass
      if chat_askpass_ready; then
        ensure_priv_via_chat_askpass "$why"
      else
        echo "Error: no TTY and no usable sudo askpass under /var/lib/homebased/.runtime" >&2
        echo "    Fix ACL (setfacl -m m::rx on sudo-askpass) or run from a terminal:" >&2
        echo "    ./build.sh --deploy" >&2
        exit 1
      fi
    fi
  fi
  # Keep the sudo timestamp alive until we exit (install can take minutes).
  (
    while true; do
      sleep 50
      sudo -n true 2>/dev/null || exit 0
    done
  ) &
  _SUDO_KEEPALIVE_PID=$!
}

_stop_sudo_keepalive() {
  if [[ -n "${_SUDO_KEEPALIVE_PID:-}" ]]; then
    kill "${_SUDO_KEEPALIVE_PID}" 2>/dev/null || true
    wait "${_SUDO_KEEPALIVE_PID}" 2>/dev/null || true
    _SUDO_KEEPALIVE_PID=""
  fi
}

run_priv() {
  if [[ "$(id -u)" -eq 0 || "${PRIV_MODE}" == "root" ]]; then
    "$@"
    return
  fi
  if [[ "${PRIV_MODE}" != "sudo" ]]; then
    ensure_priv_session "$*"
  fi
  sudo "$@"
}

# Repo / dist owner: SUDO_USER when elevated, else filesystem owner of ROOT, else self.
workspace_owner() {
  if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
    echo "$SUDO_USER"
    return
  fi
  if [[ "$(id -u)" -eq 0 ]]; then
    local o
    o="$(stat_owner "$ROOT")"
    echo "${o:-root}"
    return
  fi
  id -un
}

workspace_group() {
  local u
  u="$(workspace_owner)"
  id -gn "$u" 2>/dev/null || echo "$u"
}

# Ensure dist/ is writable for the current build; leave it owned by the workspace user
# so root deploys do not brick the next non-root ./build.sh --bin.
ensure_dist_writable() {
  local owner group
  owner="$(workspace_owner)"
  group="$(workspace_group)"
  if [[ ! -d "$BIN_OUT_DIR" ]]; then
    mkdir -p "$BIN_OUT_DIR" 2>/dev/null || run_priv mkdir -p "$BIN_OUT_DIR"
  fi
  if [[ ! -w "$BIN_OUT_DIR" ]] || { [[ -e "$BIN_PATH" ]] && [[ ! -w "$BIN_PATH" ]]; }; then
    echo "    reclaiming $BIN_OUT_DIR → ${owner}:${group}"
    run_priv chown -R "${owner}:${group}" "$BIN_OUT_DIR"
  fi
}

claim_dist_to_workspace() {
  local owner group
  owner="$(workspace_owner)"
  group="$(workspace_group)"
  [[ -d "$BIN_OUT_DIR" ]] || return 0
  if [[ "$(id -u)" -eq 0 ]]; then
    chown -R "${owner}:${group}" "$BIN_OUT_DIR"
  elif [[ -e "$BIN_PATH" ]] && [[ ! -O "$BIN_PATH" ]]; then
    run_priv chown -R "${owner}:${group}" "$BIN_OUT_DIR"
  fi
  if [[ -e "$BIN_PATH" ]]; then
    chmod 755 "$BIN_PATH" 2>/dev/null || run_priv chmod 755 "$BIN_PATH"
  fi
}

# Installed system paths always root:root so both user (sudo) and root deploys converge.
secure_install_ownership() {
  run_priv bash -c "
    set -e
    mkdir -p $(printf %q "$INSTALL_SHARE")
    chown root:root $(printf %q "$INSTALL_SHARE")
    chmod 755 $(printf %q "$INSTALL_SHARE")
    for f in \
      $(printf %q "$INSTALL_BIN_REAL") \
      $(printf %q "$INSTALL_BIN_BAK") \
      $(printf %q "$INSTALL_WRAPPER") \
      $(printf %q "$INSTALL_SHARE/VERSION") \
      $(printf %q "$INSTALL_SHARE/COMMIT") \
      $(printf %q "$INSTALL_SHARE/.running-backup"); do
      [[ -e \"\$f\" ]] || continue
      chown root:root \"\$f\"
    done
    [[ -e $(printf %q "$INSTALL_BIN_REAL") ]] && chmod 755 $(printf %q "$INSTALL_BIN_REAL")
    [[ -e $(printf %q "$INSTALL_BIN_BAK") ]] && chmod 755 $(printf %q "$INSTALL_BIN_BAK")
    [[ -e $(printf %q "$INSTALL_WRAPPER") ]] && chmod 755 $(printf %q "$INSTALL_WRAPPER")
    [[ -e $(printf %q "$INSTALL_SHARE/VERSION") ]] && chmod 644 $(printf %q "$INSTALL_SHARE/VERSION")
    [[ -e $(printf %q "$INSTALL_SHARE/COMMIT") ]] && chmod 644 $(printf %q "$INSTALL_SHARE/COMMIT")
    [[ -e $(printf %q "$INSTALL_SHARE/BUILD_INFO") ]] && chmod 644 $(printf %q "$INSTALL_SHARE/BUILD_INFO")
    true
  "
}

secure_var_ownership() {
  run_priv bash -c "
    set -e
    mkdir -p \
      $(printf %q "$HOMEBASE_VAR/config") \
      $(printf %q "$HOMEBASE_VAR/.runtime/logs")
    chown -R root:root $(printf %q "$HOMEBASE_VAR")
    chmod 755 \
      $(printf %q "$HOMEBASE_VAR") \
      $(printf %q "$HOMEBASE_VAR/config") \
      $(printf %q "$HOMEBASE_VAR/.runtime") \
      $(printf %q "$HOMEBASE_VAR/.runtime/logs") || true
    [[ -f $(printf %q "$HOMEBASE_VAR/.env") ]] && chmod 600 $(printf %q "$HOMEBASE_VAR/.env")
    if [[ -f $(printf %q "$HOMEBASE_VAR/config/projects.json") ]]; then
      chmod 644 $(printf %q "$HOMEBASE_VAR/config/projects.json")
      # Drop leftover ACLs (mask can make user:rw- effective r-- only).
      command -v setfacl >/dev/null && setfacl -b $(printf %q "$HOMEBASE_VAR/config/projects.json") || true
    fi
    for secret in jwt_secret auth.json; do
      f=$(printf %q "$HOMEBASE_VAR/.runtime")/\$secret
      [[ -f \"\$f\" ]] && chmod 600 \"\$f\" || true
    done
  "
}

# Probe must work as the invoking user (sudo deploy) or as root. Temp HOME + TMPDIR
# keep jwt/runtime and binary self-test unpack off /var/lib and /usr/share.
probe_bin() {
  local target="$1"
  local tmp rc
  [[ -x "$target" ]] || return 1
  tmp="$(mktemp -d /tmp/homebased-probe.XXXXXX)"
  # Point BUNDLE_ROOT at the repo when probing dist/homebase so VERSION/SPA
  # resolution does not pick a stale installed /usr/share/homebased.
  set +e
  TMPDIR="$tmp" HOMEBASE_SELF_TEST=1 HOMEBASE_HOME="$tmp" HOMEBASE_RUNTIME="$tmp/.runtime" \
    HOMEBASE_BUNDLE_ROOT="$ROOT" \
    "$target" >/dev/null 2>&1
  rc=$?
  set -e
  if [[ "$rc" -ne 0 ]]; then
    set +e
    run_priv env TMPDIR="$tmp" HOMEBASE_SELF_TEST=1 \
      HOMEBASE_HOME="$tmp" HOMEBASE_RUNTIME="$tmp/.runtime" \
      HOMEBASE_BUNDLE_ROOT="$ROOT" \
      "$target" >/dev/null 2>&1
    rc=$?
    set -e
  fi
  rm -rf "$tmp" 2>/dev/null || true
  return "$rc"
}

ensure_web_dist() {
  if [[ ! -f web/dist/index.html ]]; then
    build_web_dist
  fi
}

# Prior root/sandbox builds leave nobody/root-owned files under web/.next, web/out, web/dist.
path_has_foreign_files() {
  local path="$1"
  [[ -e "$path" ]] || return 1
  [[ -w "$path" ]] || return 0
  # Any file not owned by the current user blocks Next unlink/write.
  if find "$path" ! -user "$(id -un)" -print -quit 2>/dev/null | grep -q .; then
    return 0
  fi
  if find "$path" ! -writable -print -quit 2>/dev/null | grep -q .; then
    return 0
  fi
  return 1
}

# Move a foreign-owned build dir aside. Parent (web/) is user-writable, so mv works
# even when the tree itself is root/nobody-owned (rm -rf would fail without sudo).
move_web_build_aside() {
  local path="$1"
  local aside="${path}.unwritable.$(date +%s)"
  echo "    $path not writable — moving aside → $aside"
  mv "$path" "$aside"
}

reclaim_web_build_dirs() {
  local owner group path aside
  owner="$(workspace_owner)"
  group="$(workspace_group)"
  for path in web/.next web/out web/dist; do
    [[ -e "$path" ]] || continue
    if ! path_has_foreign_files "$path"; then
      continue
    fi
    echo "    reclaiming $path → ${owner}:${group}"
    if [[ "$(id -u)" -eq 0 ]]; then
      chown -R "${owner}:${group}" "$path" 2>/dev/null || rm -rf "$path"
      continue
    fi
    # Prefer chown when already elevated (deploy); never prompt sudo just for a SPA build.
    if [[ "${PRIV_MODE}" == "sudo" ]] && sudo -n chown -R "${owner}:${group}" "$path" 2>/dev/null; then
      continue
    fi
    if move_web_build_aside "$path"; then
      continue
    fi
    echo "    could not reclaim $path" >&2
    return 1
  done
  # Drop leftovers from prior move-aside when we already have sudo (deploy).
  if [[ "${PRIV_MODE}" == "sudo" || "$(id -u)" -eq 0 ]]; then
    shopt -s nullglob
    for aside in web/.next.unwritable.* web/out.unwritable.* web/dist.unwritable.*; do
      if [[ "$(id -u)" -eq 0 ]]; then
        rm -rf "$aside"
      else
        sudo -n rm -rf "$aside" 2>/dev/null || true
      fi
    done
    shopt -u nullglob
  fi
}

# Always rebuild SPA (deploy / --bin must ship current UI, not a stale web/dist).
build_web_dist() {
  echo "==> Building web UI"
  # Reinstall when node_modules is missing OR package.json / bun.lock changed since the
  # last install (a new dependency such as mermaid must not be skipped on an old checkout).
  local web_stamp="web/node_modules/.hb-install-stamp"
  if [[ ! -d web/node_modules || ! -f "$web_stamp" \
        || web/package.json -nt "$web_stamp" || web/bun.lock -nt "$web_stamp" ]]; then
    echo "==> Installing web dependencies"
    if command -v bun >/dev/null 2>&1 && [[ -f web/bun.lock ]]; then
      (cd web && bun install --frozen-lockfile)
    else
      (cd web && npm install)
    fi
    touch "$web_stamp"
  fi
  reclaim_web_build_dirs
  if ! ensure_node_on_path; then
    echo "Error: node/npm not found (secure_path has no seat toolchain)" >&2
    exit 1
  fi
  HB_STEP="web UI build"
  local log
  log="$(mktemp "${TMPDIR:-/tmp}/homebase-web-build.XXXXXX")"
  # Cap worker threads under memory pressure so deploy still works on a busy laptop.
  if ! (
    cd web || exit 1
    export UV_THREADPOOL_SIZE="${UV_THREADPOOL_SIZE:-2}"
    npm run build
  ) 2>&1 | tee "$log"; then
    local where what
    where="$(grep -m1 -oE '^\./[^ ]+:[0-9]+:[0-9]+' "$log" | sed 's#^\./#web/#' || true)"
    what="$(grep -m1 -E '(Type error|Error|error TS[0-9]+):' "$log" | sed 's/^[[:space:]]*//' || true)"
    HB_FAIL_DETAIL="${where:+$where }${what:-see terminal output}"
    rm -f "$log"
    echo "Error: web UI build failed" >&2
    exit 1
  fi
  rm -f "$log"
}

# Soft sudo for --clean (do not abort the whole clean if the user skips the password).
try_priv_for_clean() {
  if [[ "${PRIV_MODE}" == "root" || "${PRIV_MODE}" == "sudo" || "$(id -u)" -eq 0 ]]; then
    [[ "$(id -u)" -eq 0 ]] && PRIV_MODE="root"
    return 0
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    return 1
  fi
  if sudo -n true 2>/dev/null; then
    PRIV_MODE="sudo"
    return 0
  fi
  if [[ ! -t 0 ]]; then
    return 1
  fi
  echo "==> Elevating once for homebased clean (single sudo password; cached for this run)"
  if sudo -v; then
    PRIV_MODE="sudo"
    (
      while true; do
        sleep 50
        sudo -n true 2>/dev/null || exit 0
      done
    ) &
    _SUDO_KEEPALIVE_PID=$!
    return 0
  fi
  return 1
}

# Remove path if present. Elevates once if root-owned leftovers block rm.
clean_rm() {
  local p="$1"
  local elevate="${2:-auto}" # auto | priv
  if [[ ! -e "$p" && ! -L "$p" ]]; then
    return 0
  fi
  if [[ "$elevate" != "priv" ]]; then
    if rm -rf "$p" 2>/dev/null; then
      echo "  removed $p"
      return 0
    fi
  fi
  if try_priv_for_clean && run_priv rm -rf "$p"; then
    echo "  removed $p"
    return 0
  fi
  echo "  warn: could not remove $p (re-run: sudo ./build.sh --clean)" >&2
  return 1
}

cmd_clean() {
  echo "==> Clean: Python/Nuitka leftovers, local runtime, setup/build caches"
  echo "    (keeps .env and config/projects.json)"
  local warned=0

  # Legacy Python API tree + tooling
  clean_rm "$ROOT/.venv" || warned=1
  clean_rm "$ROOT/venv" || warned=1
  clean_rm "$ROOT/server-py" || warned=1
  clean_rm "$ROOT/homebase_entry.py" || warned=1
  clean_rm "$ROOT/requirements.txt" || warned=1
  clean_rm "$ROOT/requirements-dev.txt" || warned=1
  clean_rm "$ROOT/.pytest_cache" || warned=1
  clean_rm "$ROOT/.mypy_cache" || warned=1
  clean_rm "$ROOT/nuitka-crash-report.xml" || warned=1
  clean_rm "$ROOT/homebase.build" || warned=1
  clean_rm "$ROOT/homebase.dist" || warned=1
  clean_rm "$ROOT/homebase.onefile-build" || warned=1
  clean_rm "$ROOT/dist.oldroot" || warned=1
  # Old pytest suite lived at repo-root tests/ (Bun tests are server/test/)
  if [[ -d "$ROOT/tests" ]] && [[ -f "$ROOT/tests/conftest.py" || -f "$ROOT/tests/test_auth.py" ]]; then
    clean_rm "$ROOT/tests" || warned=1
  fi

  # Nested Python caches under the repo (skip node_modules / .git)
  while IFS= read -r -d '' d; do
    clean_rm "$d" || warned=1
  done < <(find "$ROOT" \
    \( -path "$ROOT/.git" -o -path "$ROOT/web/node_modules" -o -path "$ROOT/server/node_modules" \) -prune \
    -o \( -type d \( -name '__pycache__' -o -name '*.egg-info' \) -print0 \) 2>/dev/null)

  # Local runtime + regenerable setup/build outputs
  clean_rm "$ROOT/.runtime" || warned=1
  clean_rm "$ROOT/dist" || warned=1
  clean_rm "$ROOT/web/dist" || warned=1
  clean_rm "$ROOT/web/out" || warned=1
  clean_rm "$ROOT/web/.next" || warned=1
  clean_rm "$ROOT/web/tsconfig.tsbuildinfo" || warned=1
  clean_rm "$ROOT/server/node_modules" || warned=1
  clean_rm "$ROOT/web/node_modules" || warned=1

  # Installed leftovers from the Python/Nuitka era
  clean_rm "$LEGACY_VAR" priv || warned=1
  clean_rm "$INSTALL_SHARE/cursor-sdk-bridge" priv || warned=1
  if compgen -G "/tmp/onefile_*" >/dev/null 2>&1; then
    for d in /tmp/onefile_*; do
      clean_rm "$d" priv || warned=1
    done
  fi

  if [[ "$warned" -ne 0 ]]; then
    echo "==> Clean finished with leftovers (sudo needed for some paths)."
  else
    echo "==> Clean complete. Run ./build.sh --setup to restore deps."
  fi
}

# Presence mini-app (Tauri): JS deps always; native binary when toolchain allows.
presence_linux_deps_ok() {
  command -v pkg-config >/dev/null 2>&1 || return 1
  pkg-config --exists dbus-1 2>/dev/null || return 1
  pkg-config --exists webkit2gtk-4.1 2>/dev/null \
    || pkg-config --exists webkit2gtk-4.0 2>/dev/null \
    || return 1
  return 0
}

# Source of truth for Presence skip/rebuild (bump homevisitor/VERSION when you change it).
presence_source_version() {
  local v=""
  if [[ -f "$ROOT/homevisitor/VERSION" ]]; then
    v="$(tr -d '[:space:]' <"$ROOT/homevisitor/VERSION" 2>/dev/null || true)"
  fi
  if [[ -z "$v" && -f "$ROOT/homevisitor/package.json" ]]; then
    v="$(
      sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
        "$ROOT/homevisitor/package.json" 2>/dev/null | head -1
    )"
    v="$(echo "$v" | tr -d '[:space:]')"
  fi
  printf '%s' "$v"
}

presence_last_deployed_version() {
  local f v=""
  for f in \
    "$INSTALL_SHARE/homevisitor.version" \
    "$HOMEBASE_VAR/.runtime/homevisitor.deployed" \
    "$BIN_OUT_DIR/homevisitor.version"; do
    if [[ -f "$f" ]]; then
      v="$(tr -d '[:space:]' <"$f" 2>/dev/null || true)"
      [[ -n "$v" ]] && break
    fi
  done
  printf '%s' "$v"
}

presence_binary_ready() {
  [[ -x "$BIN_OUT_DIR/homevisitor" ]] \
    || [[ -x "$INSTALL_SHARE/homevisitor" ]] \
    || [[ -x "$ROOT/homevisitor/src-tauri/target/release/homevisitor" ]]
}

# 0 = should rebuild; 1 = skip.
should_build_presence_app() {
  if [[ "$FORCE_PRESENCE_APP" == true ]]; then
    return 0
  fi
  local src last
  src="$(presence_source_version)"
  if [[ -z "$src" ]]; then
    return 1
  fi
  last="$(presence_last_deployed_version)"
  if [[ "$src" != "$last" ]]; then
    return 0
  fi
  if ! presence_binary_ready; then
    return 0
  fi
  return 1
}

record_presence_version_stamp() {
  local v
  v="$(presence_source_version)"
  [[ -n "$v" ]] || return 0
  mkdir -p "$BIN_OUT_DIR" 2>/dev/null || true
  printf '%s\n' "$v" >"$BIN_OUT_DIR/homevisitor.version" 2>/dev/null || true
}

# Ensure dist/homevisitor exists when we skip rebuild but install share has a copy.
ensure_presence_dist_from_install() {
  if [[ -x "$BIN_OUT_DIR/homevisitor" ]]; then
    return 0
  fi
  if [[ -x "$INSTALL_SHARE/homevisitor" ]]; then
    mkdir -p "$BIN_OUT_DIR"
    cp -f "$INSTALL_SHARE/homevisitor" "$BIN_OUT_DIR/homevisitor" 2>/dev/null || true
    chmod +x "$BIN_OUT_DIR/homevisitor" 2>/dev/null || true
    if [[ -f "$INSTALL_SHARE/homevisitor.version" ]]; then
      cp -f "$INSTALL_SHARE/homevisitor.version" "$BIN_OUT_DIR/homevisitor.version" 2>/dev/null || true
    else
      record_presence_version_stamp
    fi
  fi
}

setup_homevisitor_app() {
  hb_step "Presence mini-app (Tauri)"
  if [[ ! -d "$ROOT/homevisitor" ]]; then
    hb_warn "homevisitor/ missing — skipped"
    return 0
  fi
  if ! ensure_bun_on_path; then
    hb_warn "bun missing — cannot install homevisitor deps"
    return 0
  fi
  echo "    bun install --frozen-lockfile (homevisitor)"
  # No unfrozen fallback. A missing lockfile or a drifted tree fails the install.
  if ! (cd "$ROOT/homevisitor" && bun install --frozen-lockfile); then
    echo "Error: homevisitor bun install --frozen-lockfile failed — refusing an unfrozen install" >&2
    return 1
  fi
  hb_ok "homevisitor JS deps ready"

  if [[ "$IS_LINUX" != true ]]; then
    hb_dim "Tauri binary build is Linux-focused — use Chromium fallback or build later"
    return 0
  fi
  if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then
    hb_dim "rustc/cargo not found — skip Tauri build (./scripts/build-homevisitor.sh later)"
    return 0
  fi
  if ! presence_linux_deps_ok; then
    hb_dim "Tauri system libs missing — install then re-run setup:"
    hb_dim "  sudo apt install -y libdbus-1-dev pkg-config libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev patchelf"
    return 0
  fi

  echo "    building homevisitor (Tauri)"
  if bash "$ROOT/scripts/build-homevisitor.sh"; then
    hb_ok "homevisitor binary → dist/homevisitor"
    record_presence_version_stamp
  else
    hb_warn "Tauri build failed — Chromium --app fallback remains available"
  fi
}

# Deploy/bin path: skip expensive Tauri rebuild when Presence version unchanged.
maybe_setup_homevisitor_app() {
  local src last
  src="$(presence_source_version)"
  last="$(presence_last_deployed_version)"
  if should_build_presence_app; then
    if [[ "$FORCE_PRESENCE_APP" == true ]]; then
      hb_dim "Presence forced (--presenceapp) — rebuilding"
    elif [[ -n "$src" && "$src" != "$last" ]]; then
      hb_dim "Presence version ${src} ≠ last deploy ${last:-none} — rebuilding"
    else
      hb_dim "Presence binary missing — rebuilding"
    fi
    setup_homevisitor_app
  else
    hb_step "Presence mini-app (Tauri)"
    hb_ok "unchanged v${src} — skip rebuild (use --presenceapp to force)"
    ensure_presence_dist_from_install
    record_presence_version_stamp
  fi
}

# Install Cursor Agent CLI if missing; verify with `agent --version`.
# Never runs `agent login` — the operator signs in interactively.
ensure_cursor_agent_cli() {
  export PATH="${HOME:+$HOME/.local/bin:}${PATH:-/usr/bin:/bin}"
  # shellcheck source=scripts/selfqa/lib.sh
  # Prefer shared Self-QA detector when available.
  local lib="$ROOT/scripts/selfqa/lib.sh"
  if [[ -f "$lib" ]]; then
    # shellcheck disable=SC1090
    source "$lib"
    if AGENT_BIN="$(selfqa_detect_agent 2>/dev/null)"; then
      local ver
      ver="$("$AGENT_BIN" --version 2>&1 | head -1 || true)"
      hb_ok "Cursor agent CLI ready ($AGENT_BIN ${ver})"
      return 0
    fi
  elif command -v cursor-agent >/dev/null 2>&1 || command -v agent >/dev/null 2>&1; then
    local bin="agent"
    command -v cursor-agent >/dev/null 2>&1 && bin="cursor-agent"
    if "$bin" --version >/dev/null 2>&1; then
      hb_ok "Cursor agent CLI ready ($bin)"
      return 0
    fi
  fi

  hb_step "Cursor agent CLI (official installer)"
  if ! command -v curl >/dev/null 2>&1; then
    hb_warn "curl missing — install Cursor agent manually: https://cursor.com/docs/cli/installation"
    return 1
  fi
  if ! curl https://cursor.com/install -fsS | bash; then
    hb_warn "Cursor agent install failed — Self-QA / headless agent will not work until fixed"
    hb_dim "  curl https://cursor.com/install -fsS | bash"
    hb_dim "  export PATH=\"\$HOME/.local/bin:\$PATH\" && agent --version"
    return 1
  fi
  export PATH="${HOME:+$HOME/.local/bin:}${PATH:-/usr/bin:/bin}"
  if [[ -f "$lib" ]]; then
    # shellcheck disable=SC1090
    source "$lib"
    if AGENT_BIN="$(selfqa_detect_agent 2>/dev/null)"; then
      local ver
      ver="$("$AGENT_BIN" --version 2>&1 | head -1 || true)"
      hb_ok "Cursor agent CLI installed ($AGENT_BIN ${ver})"
      hb_dim "Sign-in is manual: run \`agent login\` yourself (setup never auto-logins)."
      return 0
    fi
  fi
  if command -v agent >/dev/null 2>&1 && agent --version >/dev/null 2>&1; then
    hb_ok "Cursor agent CLI installed ($(agent --version 2>&1 | head -1))"
    hb_dim "Sign-in is manual: run \`agent login\` yourself (setup never auto-logins)."
    return 0
  fi
  hb_warn "Cursor agent installed but agent --version did not verify as Cursor's CLI"
  hb_dim "  export PATH=\"\$HOME/.local/bin:\$PATH\" && agent --version"
  return 1
}

cmd_setup() {
  local quiet_banner="${1:-}"
  [[ "$quiet_banner" != "nobanner" ]] && hb_banner "Setup"

  hb_step "Server deps (Bun)"
  ensure_bun_server
  hb_ok "server ready"

  hb_step "Frontend deps (Next)"
  if [[ ! -d web/node_modules || ! -x web/node_modules/.bin/next ]]; then
    (cd web && npm install) || {
      hb_err "npm install failed in web/"
      exit 1
    }
  else
    if ! (cd web && npm install --no-fund --no-audit >/dev/null 2>&1); then
      hb_dim "deps present — skipped refresh"
    fi
  fi
  hb_ok "web ready"

  # Same skip logic as --bin/--deploy (use --presenceapp to force Tauri rebuild).
  maybe_setup_homevisitor_app

  mkdir -p config .runtime/logs dist
  if [[ ! -f config/projects.json ]]; then
    cp config/projects.example.json config/projects.json
    hb_ok "created config/projects.json"
  fi

  write_default_env "$ROOT/.env"
  hb_ok ".env ready"

  export HOMEBASE_HOME="${HOMEBASE_HOME:-$ROOT}"
  export HOMEBASE_BUNDLE_ROOT="${HOMEBASE_BUNDLE_ROOT:-$ROOT}"
  export HOMEBASE_RUNTIME="${HOMEBASE_RUNTIME:-$ROOT/.runtime}"

  hb_step "JWT signing key"
  (
    cd "$(bun_server_dir)"
    bun -e 'import { jwtSecret } from "./src/auth.ts"; jwtSecret();'
  )
  hb_ok "JWT ready"

  hb_step "Local TLS CA (VPN/LAN HTTPS for iOS Talk)"
  (
    cd "$(bun_server_dir)"
    bun -e '
      import { ensureLocalTlsCerts, tlsStatusPublic } from "./src/tls_certs.ts";
      const r = ensureLocalTlsCerts();
      if (!r.ok) {
        console.error(r.error || "tls ensure failed");
        process.exit(1);
      }
      const s = tlsStatusPublic();
      console.log(r.created ? "created" : "present", s.urls.vpnHttps || s.urls.lanHttps || `https://…:${s.httpsPort}`);
    '
  ) && hb_ok "TLS certs ready (.runtime/tls — not committed)" || hb_warn "TLS certs skipped (openssl?)"

  if grep -qE '^HOMEBASE_TOKEN=' .env 2>/dev/null; then
    sed_inplace '/^HOMEBASE_TOKEN=/d' .env
    hb_warn "removed legacy HOMEBASE_TOKEN from .env"
  fi

  hb_step "Cursor agent CLI"
  ensure_cursor_agent_cli || true

  seed_homebase_project

  hb_step "Repair project checkout ownership (HB-OWN-01)"
  (
    cd "$(bun_server_dir)"
    bun -e '
      import { loadProjects } from "./src/config.ts";
      import { repairAllRegisteredProjects } from "./src/project_owner.ts";
      const r = repairAllRegisteredProjects(loadProjects().values());
      console.log(`ownership repair projects=${r.projects} files=${r.repairedFiles}`);
    '
  ) || hb_warn "ownership repair skipped"
  hb_ok "setup complete"
}

# Idempotent: register this checkout as the Home Base project.
seed_homebase_project() {
  hb_step "Seed Home Base project"
  mkdir -p config
  if [[ ! -f config/projects.json ]]; then
    cp config/projects.example.json config/projects.json
  fi
  ensure_bun_server
  export HOMEBASE_HOME="${HOMEBASE_HOME:-$ROOT}"
  export HOMEBASE_BUNDLE_ROOT="${HOMEBASE_BUNDLE_ROOT:-$ROOT}"
  export HOMEBASE_RUNTIME="${HOMEBASE_RUNTIME:-$ROOT/.runtime}"
  (cd "$(bun_server_dir)" && bun run src/cli_add_project.ts --preset homebase --path "$ROOT" --id homebase --name "Home Base") >/dev/null
  hb_ok "project homebase → $ROOT"
}

# Merge repo + prod project registries. Repo wins on shared ids (ports/actions);
# prod-only entries (MCP ~/MCP_WORKSPACES, GUI-added apps) are preserved.
# Never a blind cp — that wiped MCP workspaces on every --deploy.
merge_projects_json() {
  local repo_json="$1"
  local prod_json="$2"
  [[ -f "$repo_json" && -f "$prod_json" ]] || return 1
  run_priv env \
    HB_REPO_PROJECTS="$repo_json" \
    HB_PROD_PROJECTS="$prod_json" \
    python3 - <<'PY'
import json
import os
from pathlib import Path

repo_path = Path(os.environ["HB_REPO_PROJECTS"])
prod_path = Path(os.environ["HB_PROD_PROJECTS"])
repo = json.loads(repo_path.read_text())
prod = json.loads(prod_path.read_text())
repo_list = list(repo.get("projects") or [])
prod_list = list(prod.get("projects") or [])
by_id = {str(p.get("id")): p for p in prod_list if p.get("id")}
for p in repo_list:
    pid = str(p.get("id") or "")
    if not pid:
        continue
    by_id[pid] = p
ordered = []
seen = set()
for p in repo_list:
    pid = str(p.get("id") or "")
    if pid and pid in by_id and pid not in seen:
        ordered.append(by_id[pid])
        seen.add(pid)
for p in prod_list:
    pid = str(p.get("id") or "")
    if pid and pid in by_id and pid not in seen:
        ordered.append(by_id[pid])
        seen.add(pid)
prod_path.write_text(json.dumps({"projects": ordered}, indent=2) + "\n")
repo_ids = {str(x.get("id") or "") for x in repo_list}
kept = sum(1 for p in prod_list if str(p.get("id") or "") and str(p.get("id")) not in repo_ids)
print(f"    merged projects.json (repo={len(repo_list)} prod-only={kept} → {len(ordered)})")
PY
}

# Upsert homebase into /var/lib/homebased/config/projects.json (root-owned).
# Prefer bun upsert (preserves other projects); fall back to merge, never wipe.
sync_homebase_project_prod() {
  local bun_bin server_dir
  bun_bin="$(command -v bun 2>/dev/null || true)"
  server_dir="$(bun_server_dir)"
  if [[ ! -x "$bun_bin" ]]; then
    echo "    bun not found — merging repo projects.json into prod" >&2
    [[ -f "$ROOT/config/projects.json" ]] || return 1
    if [[ -f "$HOMEBASE_VAR/config/projects.json" ]]; then
      merge_projects_json "$ROOT/config/projects.json" "$HOMEBASE_VAR/config/projects.json" || return 1
    else
      run_priv cp "$ROOT/config/projects.json" "$HOMEBASE_VAR/config/projects.json"
    fi
    run_priv bash -c "chown root:root $(printf %q "$HOMEBASE_VAR/config/projects.json"); chmod 644 $(printf %q "$HOMEBASE_VAR/config/projects.json"); command -v setfacl >/dev/null && setfacl -b $(printf %q "$HOMEBASE_VAR/config/projects.json") || true"
    return 0
  fi
  run_priv env \
    HOMEBASE_HOME="$HOMEBASE_VAR" \
    HOMEBASE_PROJECTS="$HOMEBASE_VAR/config/projects.json" \
    HOMEBASE_BUNDLE_ROOT="$ROOT" \
    HOMEBASE_RUNTIME="$HOMEBASE_VAR/.runtime" \
    PATH="$(dirname "$bun_bin"):${PATH}" \
    bash -c "
      set -e
      cd $(printf %q "$server_dir")
      bun run src/cli_add_project.ts --preset homebase --path $(printf %q "$ROOT") --id homebase --name 'Home Base'
      chown root:root $(printf %q "$HOMEBASE_VAR/config/projects.json")
      chmod 644 $(printf %q "$HOMEBASE_VAR/config/projects.json")
      command -v setfacl >/dev/null && setfacl -b $(printf %q "$HOMEBASE_VAR/config/projects.json") || true
    "
}

cmd_onboarding() {
  hb_banner "Onboarding"
  cmd_setup nobanner
  if [[ "$IS_LINUX" == true ]]; then
    echo ""
    hb_step "Deploy production service"
    cmd_deploy
    if [[ -d "$HOMEBASE_VAR" ]]; then
      hb_step "Sync Home Base project into production config"
      if sync_homebase_project_prod >/dev/null; then
        hb_ok "production projects synced"
      else
        hb_warn "production projects sync failed — Chat may need Apps + to add Home Base"
      fi
    fi
    refresh_prod_port
    local tip
    tip="$(lan_ip_guess || true)"
    local lines=("Open  http://localhost:${PROD_PORT}/")
    [[ -n "$tip" ]] && lines+=("LAN   http://${tip}:${PROD_PORT}/")
    lines+=("Create a password → finish in-app setup")
    lines+=("Chat is ready on the Home Base project")
    hb_box "${lines[@]}"
  else
    hb_warn "Mac: production deploy is Linux-only"
    hb_box \
      "Start:  ./build.sh --run" \
      "Open:   http://localhost:${DEV_WEB_PORT}/" \
      "Then create a password and finish setup"
  fi
}

cmd_add_project() {
  mkdir -p config
  if [[ ! -f config/projects.json ]]; then
    cp config/projects.example.json config/projects.json
  fi

  if [[ -z "$ADD_PATH" ]]; then
    echo "Error: --path is required (presets do not include a default location)." >&2
    echo "  Example: ./build.sh --add-project --preset example --path /path/to/your-repo" >&2
    echo "  Example: ./build.sh --add-project --path /path/to/repo --id myapp" >&2
    if [[ -n "$ADD_PRESET" ]]; then
      echo "  Preset '${ADD_PRESET}' supplies actions/ports only — you choose where it lives." >&2
    fi
    exit 1
  fi

  if [[ ! -d "$ADD_PATH" ]]; then
    echo "Error: path does not exist or is not a directory: $ADD_PATH" >&2
    exit 1
  fi

  ensure_bun_server
  local resolved
  resolved="$(cd "$ADD_PATH" && pwd)"
  local args=(--path "$resolved")
  [[ -n "$ADD_PRESET" ]] && args+=(--preset "$ADD_PRESET")
  [[ -n "$ADD_ID" ]] && args+=(--id "$ADD_ID")
  [[ -n "$ADD_NAME" ]] && args+=(--name "$ADD_NAME")
  (cd "$(bun_server_dir)" && bun run src/cli_add_project.ts "${args[@]}")
}

# ----- --run dev console (concurrently + hotkeys) -----
HOMEBASE_APPS_PID=""
HOMEBASE_EXTRA_PIDS=()
HOMEBASE_CLEANUP_DONE=false
HOTKEY_READY='r/a/w/q/h  (Ctrl+C quit)'

C_BOLD=$'\033[1m'
C_DIM=$'\033[2m'
C_CYAN=$'\033[36m'
C_GREEN=$'\033[32m'
C_YELLOW=$'\033[33m'
C_RED=$'\033[31m'
C_BLUE=$'\033[34m'
C_WHITE=$'\033[97m'
C_RESET=$'\033[0m'

hb_version() {
  if [[ -f "$VERSION_FILE" ]]; then
    tr -d '\n' <"$VERSION_FILE" | head -c 32
  else
    echo "0.0.0"
  fi
}

hb_banner() {
  local title="${1:-Home Base}"
  local ver
  ver="$(hb_version)"
  echo ""
  echo "${C_CYAN}${C_BOLD}"
  cat <<'ASCII'
  _   _                         ____
 | | | | ___  _ __ ___   ___   | __ )  __ _ ___  ___
 | |_| |/ _ \| '_ ` _ \ / _ \  |  _ \ / _` / __|/ _ \
 |  _  | (_) | | | | | |  __/  | |_) | (_| \__ \  __/
 |_| |_|\___/|_| |_| |_|\___|  |____/ \__,_|___/\___|
ASCII
  echo "${C_RESET}"
  echo "  ${C_BOLD}${title}${C_RESET}  ${C_DIM}v${ver} · ${OS_NAME}${C_RESET}"
  echo "  ${C_DIM}────────────────────────────────────────────${C_RESET}"
  echo ""
}

hb_step()  { echo "  ${C_CYAN}▸${C_RESET} ${C_BOLD}$*${C_RESET}"; }
hb_ok()    { echo "  ${C_GREEN}✓${C_RESET} $*"; }
hb_warn()  { echo "  ${C_YELLOW}!${C_RESET} $*" >&2; }
hb_err()   { echo "  ${C_RED}✗${C_RESET} $*" >&2; }
hb_dim()   { echo "  ${C_DIM}$*${C_RESET}"; }
hb_box() {
  echo ""
  echo "  ${C_DIM}┌────────────────────────────────────────────┐${C_RESET}"
  while [[ $# -gt 0 ]]; do
    printf "  ${C_DIM}│${C_RESET} %-42s ${C_DIM}│${C_RESET}\n" "$1"
    shift
  done
  echo "  ${C_DIM}└────────────────────────────────────────────┘${C_RESET}"
  echo ""
}

stop_process_tree() {
  local pid="$1"
  [[ -z "$pid" ]] && return 0
  if ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  local waited=0
  while kill -0 "$pid" 2>/dev/null && [[ "$waited" -lt 20 ]]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}

pids_on_port() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true
  elif command -v fuser >/dev/null 2>&1; then
    fuser -n tcp "$port" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' || true
  fi
}

kill_port() {
  local port="$1"
  local pid
  # Production :8888 is owned by homebased.service — never kill-by-port.
  if [[ "$port" == "$PROD_PORT" ]]; then
    echo "    refusing kill_port on :$PROD_PORT — use: systemctl stop|restart $SERVICE_NAME" >&2
    return 0
  fi
  for pid in $(pids_on_port "$port"); do
    [[ -z "$pid" ]] && continue
    stop_process_tree "$pid"
  done
}

stop_extra_pids() {
  local pid
  for pid in "${HOMEBASE_EXTRA_PIDS[@]:-}"; do
    stop_process_tree "$pid"
  done
  HOMEBASE_EXTRA_PIDS=()
}

print_hotkey_help() {
  cat <<EOF

${C_BOLD}Dev console hotkeys:${C_RESET}
  ${C_WHITE}r${C_RESET}  restart api + web
  ${C_WHITE}a${C_RESET} / ${C_WHITE}q${C_RESET}  restart API only (Bun watch)
  ${C_WHITE}w${C_RESET}  restart web only (Next)
  ${C_WHITE}h${C_RESET}  show this help
  ${C_YELLOW}Ctrl+C${C_RESET}  quit (stop all processes)

${C_DIM}API${C_RESET}  http://localhost:${HOMEBASE_PORT:-$DEV_API_PORT}   ${C_DIM}Next${C_RESET}  http://localhost:${DEV_WEB_PORT}
EOF
}

dev_session_alive() {
  if [[ -n "${HOMEBASE_APPS_PID:-}" ]] && kill -0 "$HOMEBASE_APPS_PID" 2>/dev/null; then
    return 0
  fi
  local pid
  for pid in "${HOMEBASE_EXTRA_PIDS[@]:-}"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  done
  return 1
}

# ensure_bun_on_path lives in scripts/hb-deploy-toolchain.sh (sourced above).

ensure_bun_server() {
  if ! ensure_bun_on_path; then
    echo "Error: bun not found on PATH (install from https://bun.sh)" >&2
    exit 1
  fi
  local bun_dir
  bun_dir="$(bun_server_dir)"
  # 1.27.2: install when node_modules is missing, when package.json / bun.lock changed since
  # the last install, or when the installed Cursor SDK is not the exact pin. A caret range once
  # floated 1.3.1 → 1.5.5 and stalled bot IPC. Frozen lockfile only — no unfrozen fallback.
  local stamp="$bun_dir/node_modules/.hb-install-stamp"
  if [[ ! -d "$bun_dir/node_modules" || ! -f "$stamp" \
        || "$bun_dir/package.json" -nt "$stamp" || "$bun_dir/bun.lock" -nt "$stamp" ]] \
     || ! sdk_pin_satisfied "$bun_dir"; then
    echo "==> Installing server deps (bun)"
    if [[ ! -f "$bun_dir/bun.lock" ]]; then
      echo "Error: $bun_dir/bun.lock is missing — refusing to install without --frozen-lockfile" >&2
      exit 1
    fi
    if ! (cd "$bun_dir" && bun install --frozen-lockfile); then
      echo "Error: bun install --frozen-lockfile failed in $bun_dir" >&2
      exit 1
    fi
    touch "$stamp" 2>/dev/null || true
  fi
  if ! sdk_pin_satisfied "$bun_dir"; then
    echo "Error: installed @cursor/sdk $(installed_sdk_version "$bun_dir") is not exactly the pinned $(sdk_pin_min "$bun_dir") — refusing to build (bun install --frozen-lockfile did not fix it)" >&2
    exit 1
  fi
}

# @cursor/sdk version declared in server/package.json (caret/tilde stripped). The pin is exact.
sdk_pin_min() {
  sed -n 's/.*"@cursor\/sdk": *"[\^~>=]*\([0-9][0-9.]*\)".*/\1/p' "$1/package.json" | head -n1
}

installed_sdk_version() {
  sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$1/node_modules/@cursor/sdk/package.json" 2>/dev/null | head -n1
}

# True only when the installed SDK version equals the declared pin (empty = not satisfied).
sdk_pin_satisfied() {
  local min have
  min="$(sdk_pin_min "$1")"
  have="$(installed_sdk_version "$1")"
  [[ -n "$min" && -n "$have" && "$have" == "$min" ]]
}

api_cmd() {
  printf 'bash -lc %q' \
    "cd $(printf %q "$(bun_server_dir)") && exec bun run --watch src/entry.ts"
}

web_cmd() {
  printf 'bash -lc %q' \
    "cd $(printf %q "$ROOT/web") && exec npm run dev -- --host 0.0.0.0 --port ${DEV_WEB_PORT}"
}

ensure_concurrently() {
  if [[ ! -d web/node_modules ]]; then
    (cd web && npm install)
  fi
  if [[ ! -x web/node_modules/.bin/concurrently ]]; then
    (cd web && npm install -D concurrently)
  fi
}

spawn_concurrently_dev() {
  ensure_concurrently
  local api_sh web_sh
  api_sh="$(api_cmd)"
  web_sh="$(web_cmd)"

  # No -k: one service dying (or selective restart) must not kill siblings.
  # New session so stop_process_tree can tear down the whole group.
  if command -v setsid >/dev/null 2>&1; then
    setsid "$ROOT/web/node_modules/.bin/concurrently" \
      -n api,web -c blue,green \
      "$api_sh" \
      "$web_sh" &
  else
    "$ROOT/web/node_modules/.bin/concurrently" \
      -n api,web -c blue,green \
      "$api_sh" \
      "$web_sh" &
  fi
  HOMEBASE_APPS_PID=$!
  echo "[hotkey] stack started (pid ${HOMEBASE_APPS_PID})"
}

spawn_dev_service() {
  local name="$1"
  local cmd="$2"
  if command -v setsid >/dev/null 2>&1; then
    setsid bash -lc "echo \"[${name}] starting\"; ${cmd}" &
  else
    bash -lc "echo \"[${name}] starting\"; ${cmd}" &
  fi
  HOMEBASE_EXTRA_PIDS+=("$!")
  echo "[hotkey] ${name} started (pid $!)"
}

restart_dev_services() {
  local target="$1"
  case "$target" in
    all)
      echo "[hotkey] r → restart all (api + web)"
      if [[ -n "${HOMEBASE_APPS_PID:-}" ]]; then
        stop_process_tree "$HOMEBASE_APPS_PID"
        HOMEBASE_APPS_PID=""
      fi
      stop_extra_pids
      kill_port "${HOMEBASE_PORT:-$DEV_API_PORT}"
      kill_port "$DEV_WEB_PORT"
      spawn_concurrently_dev
      echo "[hotkey] stack restarted (pid ${HOMEBASE_APPS_PID})"
      ;;
    api)
      echo "[hotkey] → restart API only"
      kill_port "${HOMEBASE_PORT:-$DEV_API_PORT}"
      spawn_dev_service api "$(api_cmd)"
      ;;
    web)
      echo "[hotkey] w → restart web only"
      kill_port "$DEV_WEB_PORT"
      spawn_dev_service web "$(web_cmd)"
      ;;
    *)
      echo "error: unknown restart target: $target" >&2
      return 1
      ;;
  esac
}

watch_dev_hotkeys() {
  if ! have_controlling_tty; then
    wait "${HOMEBASE_APPS_PID}"
    return $?
  fi

  print_hotkey_help

  while dev_session_alive; do
    local key=""
    if ! { IFS= read -r -s -n 1 -t 1 key </dev/tty; } 2>/dev/null; then
      if ! have_controlling_tty; then
        break
      fi
      continue
    fi

    case "$key" in
      r|R)
        echo ""
        restart_dev_services all
        echo "[hotkey] ready (${HOTKEY_READY})"
        ;;
      a|A|q|Q)
        echo ""
        restart_dev_services api
        echo "[hotkey] ready (${HOTKEY_READY})"
        ;;
      w|W)
        echo ""
        restart_dev_services web
        echo "[hotkey] ready (${HOTKEY_READY})"
        ;;
      h|H|'?')
        print_hotkey_help
        ;;
    esac
  done

  wait "${HOMEBASE_APPS_PID}" 2>/dev/null || true
  return 0
}

on_session_exit() {
  if [[ "$HOMEBASE_CLEANUP_DONE" == true ]]; then
    return 0
  fi
  HOMEBASE_CLEANUP_DONE=true
  echo ""
  echo "Stopping Home Base processes (this session only)..."
  if [[ -n "${HOMEBASE_APPS_PID:-}" ]]; then
    stop_process_tree "$HOMEBASE_APPS_PID"
    HOMEBASE_APPS_PID=""
  fi
  stop_extra_pids
  kill_port "${HOMEBASE_PORT:-$DEV_API_PORT}"
  kill_port "$DEV_WEB_PORT"
}

install_session_traps() {
  trap 'on_session_exit' EXIT
  trap 'on_session_exit; exit 130' INT
  trap 'on_session_exit; exit 143' TERM
}

cmd_run() {
  ensure_bun_server
  write_default_env "$ROOT/.env"
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
  if [[ ! -d web/node_modules ]]; then
    (cd web && npm install)
  fi

  export HOMEBASE_HOST="${HOMEBASE_HOST:-0.0.0.0}"
  # Always use the dedicated dev pair — never bind the prod port even if .env is production.
  refresh_prod_port
  if [[ "${HOMEBASE_PORT:-}" == "$PROD_PORT" || "${HOMEBASE_PORT:-}" == "$DEFAULT_PROD_PORT" ]]; then
    echo "${C_DIM}Note: .env had HOMEBASE_PORT=${HOMEBASE_PORT:-$PROD_PORT} (prod) — using dev :${DEV_API_PORT} instead${C_RESET}"
  fi
  export HOMEBASE_PORT="$DEV_API_PORT"
  export DEV_WEB_PORT
  export HOMEBASE_HOME="${HOMEBASE_HOME:-$ROOT}"
  export HOMEBASE_BUNDLE_ROOT="${HOMEBASE_BUNDLE_ROOT:-$ROOT}"
  export HOMEBASE_RUNTIME="${HOMEBASE_RUNTIME:-$ROOT/.runtime}"

  local lan_ips=""
  if command -v hostname >/dev/null 2>&1; then
    lan_ips="$(lan_ip_guess 2>/dev/null || true)"
  fi

  local runtime_label="Bun server"

  echo ""
  echo "${C_BOLD}Home Base · dev${C_RESET}  ${C_DIM}(beside prod :${PROD_PORT} · ${runtime_label})${C_RESET}"
  echo "  ${C_CYAN}API${C_RESET}   http://localhost:${HOMEBASE_PORT}  (${runtime_label} --host ${HOMEBASE_HOST})"
  echo "  ${C_GREEN}Next${C_RESET}  http://localhost:${DEV_WEB_PORT}  (proxies /api + /ws → :${HOMEBASE_PORT})"
  if [[ -n "${lan_ips// }" ]]; then
    for ip in $lan_ips; do
      echo "  ${C_GREEN}LAN${C_RESET}   http://${ip}:${DEV_WEB_PORT}  ${C_DIM}(phone / iPad — use Next, not :${HOMEBASE_PORT})${C_RESET}"
    done
  fi
  echo "  ${C_DIM}UI + API use same-origin /api and /ws · production remains :${PROD_PORT}${C_RESET}"
  echo ""

  install_session_traps
  # Clear stale listeners from a previous run
  kill_port "$HOMEBASE_PORT"
  kill_port "$DEV_WEB_PORT"
  spawn_concurrently_dev

  if have_controlling_tty; then
    watch_dev_hotkeys
  else
    wait "$HOMEBASE_APPS_PID"
  fi
}

cmd_bin_bun() {
  echo "==> Building Bun compile binary → $BIN_PATH"
  ensure_bun_server
  build_web_dist
  ensure_dist_writable
  mkdir -p "$BIN_OUT_DIR"
  rm -f "$BIN_PATH"

  # Compile entry; wrapper/self-test still apply. SPA served from BUNDLE_ROOT/web/dist
  # next to the installed binary (deploy copies web/dist into INSTALL_SHARE).
  HB_STEP="server binary compile"
  (
    cd "$(bun_server_dir)"
    bun build --compile --outfile "$BIN_PATH" src/entry.ts
  )

  if [[ ! -x "$BIN_PATH" ]]; then
    echo "Error: Bun binary not found at $BIN_PATH" >&2
    ls -la "$BIN_OUT_DIR" >&2 || true
    exit 1
  fi

  chmod +x "$BIN_PATH" 2>/dev/null || run_priv chmod +x "$BIN_PATH"
  # Ship SPA + VERSION beside install share on --service
  mkdir -p "$BIN_OUT_DIR/web"
  rm -rf "$BIN_OUT_DIR/web/dist"
  cp -a "$ROOT/web/dist" "$BIN_OUT_DIR/web/dist"
  cp -f "$ROOT/VERSION" "$BIN_OUT_DIR/VERSION"
  write_commit_file "$BIN_OUT_DIR"
  write_build_info "$BIN_OUT_DIR/BUILD_INFO"
  claim_dist_to_workspace
  echo "==> Binary ready: $BIN_PATH ($(du -h "$BIN_PATH" | cut -f1)) [Bun]"
}

cmd_bin() {
  cmd_bin_bun
  # Presence: rebuild only when homevisitor/VERSION changed (or --presenceapp / missing binary).
  maybe_setup_homevisitor_app
}

# Ensure HOMEBASE_PORT exists in prod .env without overwriting a user's value.
ensure_prod_port_in_env() {
  local env_file="$1"
  [[ -f "$env_file" ]] || return 0
  if run_priv grep -qE '^HOMEBASE_PORT=' "$env_file" 2>/dev/null; then
    return 0
  fi
  run_priv bash -c "echo 'HOMEBASE_PORT=${DEFAULT_PROD_PORT}' >> $(printf %q "$env_file")"
}

# Merge selected keys from repo .env → /var/lib/homebased/.env (JWT/model/display).
# Cursor API key is in-app vault — do not require CURSOR_API_KEY in .env.
sync_env_key_from_repo() {
  local key="$1"
  local src=".env"
  local dest="$HOMEBASE_VAR/.env"
  [[ -f "$src" ]] || return 0
  [[ -f "$dest" ]] || return 0
  local val
  val="$(grep -E "^${key}=" "$src" 2>/dev/null | tail -n1 | cut -d= -f2- || true)"
  [[ -n "$val" ]] || return 0
  # Always push non-empty repo values into prod (fixes VPN Cursor when key only lived in dev .env)
  if run_priv grep -qE "^${key}=" "$dest" 2>/dev/null; then
    run_priv sed -i "s|^${key}=.*|${key}=${val}|" "$dest"
  else
    run_priv bash -c "printf '%s=%s\n' $(printf %q "$key") $(printf %q "$val") >> $(printf %q "$dest")"
  fi
  echo "    synced $key → $dest"
}

migrate_legacy_var() {
  if [[ -d "$LEGACY_VAR" ]] && [[ ! -d "$HOMEBASE_VAR" ]]; then
    echo "==> Migrating $LEGACY_VAR → $HOMEBASE_VAR"
    run_priv mv "$LEGACY_VAR" "$HOMEBASE_VAR"
  elif [[ -d "$LEGACY_VAR" ]] && [[ -d "$HOMEBASE_VAR" ]]; then
    echo "==> Removing leftover $LEGACY_VAR (already have $HOMEBASE_VAR)"
    run_priv rm -rf "$LEGACY_VAR"
  fi
}

remove_legacy_install() {
  echo "==> Removing legacy homebase.service (if present)"
  if systemctl list-unit-files "$LEGACY_SERVICE" &>/dev/null; then
    run_priv systemctl disable --now "$LEGACY_SERVICE" 2>/dev/null || true
  fi
  run_priv rm -f "/etc/systemd/system/$LEGACY_SERVICE"
  # Drop old share binary names after migrate (homebased → homebase)
  if [[ -x "$INSTALL_BIN_REAL" ]]; then
    run_priv rm -f "$LEGACY_SHARE_BIN" "$LEGACY_SHARE_BAK"
  fi
}

free_prod_port() {
  refresh_prod_port
  # Port should already be free after systemctl stop. Do not kill by port —
  # that races systemd and can occupy the listen port outside the unit.
  echo "==> Checking production port $PROD_PORT"
  local pids
  pids="$(pids_on_port "$PROD_PORT" || true)"
  if [[ -n "$pids" ]]; then
    echo "    warning: still listening on :$PROD_PORT (pids: $pids) — stop $SERVICE_NAME with systemctl" >&2
  else
    echo "    :$PROD_PORT is free"
  fi
}

prepare_var_lib() {
  migrate_legacy_var
  echo "==> Preparing $HOMEBASE_VAR"
  run_priv mkdir -p "$HOMEBASE_VAR/config" "$HOMEBASE_VAR/.runtime/logs"
  write_default_env "$ROOT/.env"
  if [[ -f "$ROOT/.env" ]] && [[ ! -f "$HOMEBASE_VAR/.env" ]]; then
    run_priv cp "$ROOT/.env" "$HOMEBASE_VAR/.env"
    echo "    copied .env → $HOMEBASE_VAR/.env"
  elif [[ ! -f "$HOMEBASE_VAR/.env" ]]; then
    # Seed prod .env the same way as the repo checkout
    local tmp
    tmp="$(mktemp)"
    rm -f "$tmp"
    write_default_env "$tmp"
    run_priv cp "$tmp" "$HOMEBASE_VAR/.env"
    rm -f "$tmp"
    run_priv chmod 600 "$HOMEBASE_VAR/.env" || true
    echo "    seeded $HOMEBASE_VAR/.env"
  fi
  if [[ -f "$HOMEBASE_VAR/.env" ]]; then
    ensure_prod_port_in_env "$HOMEBASE_VAR/.env"
    # Prefer repo HOMEBASE_PORT when the user set it (true deploy port)
    sync_env_key_from_repo "HOMEBASE_PORT"
    sync_env_key_from_repo "CURSOR_MODEL"
    sync_env_key_from_repo "HOMEBASE_JWT_SECRET"
    if [[ "$IS_LINUX" == true ]]; then
      sync_env_key_from_repo "HOMEBASE_DISPLAY"
      sync_env_key_from_repo "HOMEBASE_XAUTHORITY"
    fi
    # Optional legacy Cursor key from repo .env (prefer in-app vault)
    sync_env_key_from_repo "CURSOR_API_KEY"
    refresh_prod_port
    echo "    production HOMEBASE_PORT=$PROD_PORT (from .env)"
  fi
  # Merge project registries — never overwrite prod (that wiped MCP apps).
  if [[ -f "$ROOT/config/projects.json" && -f "$HOMEBASE_VAR/config/projects.json" ]]; then
    merge_projects_json "$ROOT/config/projects.json" "$HOMEBASE_VAR/config/projects.json" \
      || echo "    warning: projects.json merge failed — leaving prod registry" >&2
  elif [[ -f "$ROOT/config/projects.json" ]]; then
    run_priv cp "$ROOT/config/projects.json" "$HOMEBASE_VAR/config/projects.json"
    echo "    synced config/projects.json → $HOMEBASE_VAR/config/"
  elif [[ ! -f "$HOMEBASE_VAR/config/projects.json" ]]; then
    run_priv cp "$ROOT/config/projects.example.json" "$HOMEBASE_VAR/config/projects.json"
    echo "    seeded config/projects.json from example"
  fi
  # Keep Run + Expo as compose (two PTYs) even on older prod projects.json
  if [[ -f "$HOMEBASE_VAR/config/projects.json" ]]; then
    run_priv env HB_VAR_DIR="$HOMEBASE_VAR" python3 - <<'PY' || echo "    warning: compose upgrade skipped" >&2
import json, os
from pathlib import Path
path = Path(os.environ.get("HB_VAR_DIR", "/var/lib/homebased")) / "config/projects.json"
data = json.loads(path.read_text())
compose = {
    "id": "run_all",
    "label": "Run + Expo",
    "type": "compose",
    "compose": ["run", "expo"],
    "variant": "accent",
    "group": "main",
}
changed = False
for p in data.get("projects") or []:
    actions = p.get("actions") or []
    for i, a in enumerate(actions):
        if a.get("id") == "run_all" and (
            a.get("type") != "compose" or a.get("compose") != ["run", "expo"]
        ):
            actions[i] = {**a, **compose}
            changed = True
    p["actions"] = actions
if changed:
    path.write_text(json.dumps(data, indent=2) + "\n")
    print("    upgraded run_all → compose (run + expo)")
PY
  fi
  secure_var_ownership
}

# Set after we stop the unit so EXIT trap can bring it back if deploy aborts.
HOMEBASED_UNIT_STOPPED=0
HB_STOPPED_EVER=0
HB_DEPLOY_NOTE=""
HB_STAMP_WHY=""
INSTALL_USED_BACKUP=0

ensure_homebased_running_on_exit() {
  if [[ "${HOMEBASED_UNIT_STOPPED}" != "1" ]]; then
    return 0
  fi
  echo "==> Deploy interrupted — starting $SERVICE_NAME again" >&2
  if run_priv systemctl start "$SERVICE_NAME" \
    || run_priv systemctl restart "$SERVICE_NAME"; then
    return 0
  fi
  echo "    error: systemctl could not start $SERVICE_NAME — run: systemctl start $SERVICE_NAME" >&2
  return 1
}

# Deploy/service failures → toast in the running Home Base. POST to the prod
# instance (loopback + hook_secret); when it is down or predates the endpoint,
# append to its notifications.jsonl so the UI picks it up on the next poll.
HB_NOTIFY_ON_FAIL=0
HB_NOTIFY_WHAT="Deploy"
HB_STEP=""
HB_FAIL_DETAIL=""
# App-wide top progress bar (SPA polls /api/deploy/progress + this JSON file).
DEPLOY_PROGRESS_FILE="$HOMEBASE_VAR/.runtime/deploy_progress.json"

# Write deploy % for the SPA. Survives stop/restart via disk; while homebased is
# still up we also POST so the bar updates immediately.
write_deploy_progress() {
  local percent="$1" step="$2" phase="${3:-building}" active="${4:-}"
  [[ "$HB_NOTIFY_ON_FAIL" == "1" || "$DO_DEPLOY" == true || -n "${HOMEBASE_DETACHED_DEPLOY:-}" || "$FROM_DETACHED" == true ]] || return 0
  command -v python3 >/dev/null 2>&1 || return 0
  refresh_prod_port 2>/dev/null || true
  local runtime="$HOMEBASE_VAR/.runtime" secret="" version
  version="$(cat "$ROOT/VERSION" 2>/dev/null || echo "?")"
  if [[ -z "$active" ]]; then
    if [[ "$phase" == "done" || "$phase" == "failed" || "$phase" == "idle" ]]; then
      active="false"
    else
      active="true"
    fi
  fi
  if [[ -r "$runtime/hook_secret" ]]; then
    secret="$(cat "$runtime/hook_secret" 2>/dev/null || true)"
  else
    secret="$(run_priv_noprompt cat "$runtime/hook_secret" 2>/dev/null || true)"
  fi
  local line
  line="$(
    HB_DP_SECRET="$secret" HB_DP_PORT="$PROD_PORT" HB_DP_PERCENT="$percent" \
    HB_DP_STEP="$step" HB_DP_PHASE="$phase" HB_DP_ACTIVE="$active" \
    HB_DP_VERSION="$version" HB_DP_FILE="$DEPLOY_PROGRESS_FILE" \
      python3 - <<'PY' || true
import json, os, time, urllib.request
e = os.environ
payload = {
    "percent": int(float(e["HB_DP_PERCENT"])),
    "step": e["HB_DP_STEP"][:200],
    "phase": e["HB_DP_PHASE"],
    "active": e["HB_DP_ACTIVE"].lower() in ("1", "true", "yes"),
    "updatedAt": int(time.time() * 1000),
    "version": e.get("HB_DP_VERSION") or None,
}
path = e["HB_DP_FILE"]
try:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps(payload) + "\n")
except Exception:
    print(json.dumps(payload))  # fallback line for tee below
else:
    print("")  # disk ok
# Best-effort live push while the unit is still listening.
secret = e.get("HB_DP_SECRET") or ""
if secret:
    body = json.dumps({**payload, "secret": secret}).encode()
    url = f"http://127.0.0.1:{e['HB_DP_PORT']}/api/internal/deploy-progress"
    try:
        req = urllib.request.Request(
            url, data=body, method="POST", headers={"Content-Type": "application/json"}
        )
        urllib.request.urlopen(req, timeout=2).read()
    except Exception:
        pass
PY
  )"
  if [[ -n "$line" ]]; then
    printf '%s\n' "$line" | run_priv_noprompt tee "$DEPLOY_PROGRESS_FILE" >/dev/null 2>&1 || true
  fi
}

# Run without ever prompting (safe inside EXIT traps / after sudo expired).
run_priv_noprompt() {
  if [[ "$(id -u)" -eq 0 || "${PRIV_MODE}" == "root" ]]; then
    "$@"
  elif [[ "${PRIV_MODE}" == "sudo" ]]; then
    sudo -n "$@"
  else
    return 1
  fi
}

notify_homebase() {
  local level="$1" title="$2" body="${3:-}"
  command -v python3 >/dev/null 2>&1 || return 0
  refresh_prod_port 2>/dev/null || true
  local runtime="$HOMEBASE_VAR/.runtime" secret=""
  if [[ -r "$runtime/hook_secret" ]]; then
    secret="$(cat "$runtime/hook_secret" 2>/dev/null || true)"
  else
    secret="$(run_priv_noprompt cat "$runtime/hook_secret" 2>/dev/null || true)"
  fi
  local version branch
  version="$(cat "$ROOT/VERSION" 2>/dev/null || echo "?")"
  git_in_root rev-parse --abbrev-ref HEAD >/dev/null 2>&1 || true
  branch="${HB_GIT_OUT:-?}"

  local line
  line="$(
    HB_N_SECRET="$secret" HB_N_PORT="$PROD_PORT" HB_N_LEVEL="$level" \
    HB_N_TITLE="$title" HB_N_BODY="$body" HB_N_VERSION="$version" HB_N_BRANCH="$branch" \
    HB_N_STEP="$HB_STEP" \
      python3 - <<'PY' || true
import json, os, secrets, sys, time, urllib.error, urllib.request
from datetime import datetime, timezone

e = os.environ
meta = {"version": e["HB_N_VERSION"], "branch": e["HB_N_BRANCH"], "step": e["HB_N_STEP"]}
payload = {
    "title": e["HB_N_TITLE"][:200],
    "body": e["HB_N_BODY"][:4000],
    "level": e["HB_N_LEVEL"],
    "category": "deploy",
    "meta": meta,
}
if e["HB_N_SECRET"]:
    data = json.dumps({**payload, "secret": e["HB_N_SECRET"]}).encode()
    url = f"http://127.0.0.1:{e['HB_N_PORT']}/api/internal/notify"
    for attempt in range(6):
        try:
            req = urllib.request.Request(
                url, data=data, method="POST", headers={"Content-Type": "application/json"}
            )
            with urllib.request.urlopen(req, timeout=3) as r:
                if json.loads(r.read() or b"{}").get("ok"):
                    sys.exit(0)
            break
        except urllib.error.HTTPError:
            break  # older binary / bad secret: retrying will not help
        except Exception:
            time.sleep(2)  # unit may still be (re)starting
# Fallback: the JSON line for notifications.jsonl on stdout.
print(json.dumps({
    "id": secrets.token_hex(16),
    "ts": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    **payload,
    "read": False,
}))
PY
  )"
  [[ -n "$line" ]] || return 0
  local file="$runtime/notifications.jsonl"
  if printf '%s\n' "$line" | run_priv_noprompt tee -a "$file" >/dev/null 2>&1; then
    return 0
  fi
  if [[ -w "$file" ]] && printf '%s\n' "$line" >>"$file" 2>/dev/null; then
    return 0
  fi
  echo "    (could not post failure notification to Home Base)" >&2
}

notify_deploy_failed() {
  local rc="$1"
  local body=""
  [[ -n "$HB_STEP" ]] && body="Failed during: $HB_STEP"
  [[ -n "$HB_FAIL_DETAIL" ]] && body="${body:+$body — }$HB_FAIL_DETAIL"
  if [[ "$rc" -eq 130 || "$rc" -eq 143 ]]; then
    body="${body:+$body — }interrupted"
  else
    body="${body:+$body — }exit $rc"
  fi
  # Say only what is true. HB_DEPLOY_NOTE is set once the deploy knows the outcome
  # (kept the new build / restored the backup); "previous version still running"
  # is claimed only when the service was never stopped.
  if [[ -n "${HB_DEPLOY_NOTE:-}" ]]; then
    body="$body. ${HB_DEPLOY_NOTE}"
  elif [[ "${HB_STOPPED_EVER:-0}" != "1" && "${INSTALL_USED_BACKUP:-0}" != "1" ]]; then
    body="$body. Previous version is still running (the service was never stopped)."
  elif [[ "${INSTALL_USED_BACKUP:-0}" == "1" ]]; then
    body="$body. The BACKUP binary is what is running."
  else
    body="$body. The service was stopped for the deploy; check: systemctl status ${SERVICE_NAME:-homebased.service}."
  fi
  write_deploy_progress 100 "${HB_NOTIFY_WHAT} failed${body:+ — $body}" failed false || true
  notify_homebase error "$HB_NOTIFY_WHAT failed" "$body"
}

deploy_on_exit() {
  local rc=$?
  if [[ -n "${HB_SEAT_BUILD_DIR:-}" && -d "${HB_SEAT_BUILD_DIR}" ]]; then
    rm -rf "${HB_SEAT_BUILD_DIR}" 2>/dev/null || true
    HB_SEAT_BUILD_DIR=""
  fi
  _stop_sudo_keepalive || true
  ensure_homebased_running_on_exit || true
  if [[ "$rc" -ne 0 && "$HB_NOTIFY_ON_FAIL" == "1" ]]; then
    HB_NOTIFY_ON_FAIL=0
    notify_deploy_failed "$rc" || true
  fi
  record_self_deploy_status "$rc" || true
}

record_self_deploy_status() {
  local rc="$1"
  local dir file kind
  dir="$(homebase_self_deploy_root)"
  [[ "$(id -u)" -eq 0 && -d "$dir" ]] || return 0
  if homebase_self_deploy_mode; then
    file="$dir/last-deploy.json"
    kind="self-deploy"
  else
    file="$dir/last-manual-deploy.json"
    kind="manual"
  fi
  local version
  version="$(cat "$ROOT/VERSION" 2>/dev/null || echo "?")"
  /usr/bin/python3 - "$file" "$kind" "$rc" "${HB_STEP:-}" "$version" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${HB_FAIL_DETAIL:-}" <<'PY' || true
import json, re, sys
path, kind, rc, step, version, at, reason = sys.argv[1:8]
def scrub(value):
    text = str(value)
    text = re.sub(r'([a-z][a-z0-9+.-]*://)[^/\s@]+@', r'\1[redacted]@', text, flags=re.I)
    text = re.sub(r'-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----', '[redacted]', text)
    text = re.sub(r'\bBearer\s+\S+', '[redacted]', text, flags=re.I)
    text = re.sub(r'hb_mcp_[A-Za-z0-9_\-]+', '[redacted]', text)
    text = re.sub(r'eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+', '[redacted]', text)
    text = re.sub(r'(?:password|passwd|pwd|secret|api[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|callback[_-]?auth|authorization|token)\s*[=:]\s*(?:Bearer\s+)?\S+', '[redacted]', text, flags=re.I)
    text = re.sub(r'\bsk-[A-Za-z0-9_-]{8,}\b', '[redacted]', text)
    text = re.sub(r'\bghp_[A-Za-z0-9]{8,}\b', '[redacted]', text)
    text = re.sub(r'\bgithub_pat_[A-Za-z0-9_]{8,}\b', '[redacted]', text)
    text = re.sub(r'"password"\s*:\s*"[^"]*"', '"password":"[redacted]"', text, flags=re.I)
    text = re.sub(r'sudo password for [^\n]*', 'sudo password for [redacted]', text, flags=re.I)
    text = re.sub(r'\btskey-[A-Za-z0-9_-]+', '[redacted]', text)
    return text
payload = {
    "kind": scrub(kind),
    "exitCode": int(rc),
    "step": scrub(step),
    "version": scrub(version),
    "reason": scrub(reason),
    "at": scrub(at),
}
with open(path, "w", encoding="utf8") as fh:
    json.dump(payload, fh)
    fh.write("\n")
PY
  chown root:root "$file" 2>/dev/null || true
  chmod 600 "$file" 2>/dev/null || true
}

stop_homebased() {
  # Must stop before replacing binaries — Linux returns ETXTBSY ("Text file busy")
  # when cp overwrites an executable that is still mapped/running.
  # Unit TimeoutStopSec=20; let systemd stop (and SIGKILL the cgroup) — no pkill.
  if ! systemctl list-unit-files "$SERVICE_NAME" &>/dev/null; then
    return 0
  fi
  write_deploy_progress 88 "Server restarting — please wait" restarting true || true
  echo "==> Stopping $SERVICE_NAME (systemctl)"
  # timeout must wrap the real binary, not the run_priv bash function.
  # 35s > TimeoutStopSec so systemd can finish its own stop sequence.
  if ! run_priv timeout 35 systemctl stop "$SERVICE_NAME"; then
    echo "Error: systemctl stop $SERVICE_NAME failed — approve polkit/sudo and retry" >&2
    echo "    do not kill homebase by hand; use: systemctl stop $SERVICE_NAME" >&2
    exit 1
  fi
  HOMEBASED_UNIT_STOPPED=1
  HB_STOPPED_EVER=1
  if systemctl list-unit-files "$LEGACY_SERVICE" &>/dev/null; then
    run_priv timeout 30 systemctl stop "$LEGACY_SERVICE" 2>/dev/null || true
  fi
  # Wait briefly for the listen socket to drop (systemd already stopped the unit).
  local waited=0
  while ss -ltn 2>/dev/null | grep -qE ":${PROD_PORT}[[:space:]]"; do
    if [[ "$waited" -ge 30 ]]; then
      echo "    warning: :$PROD_PORT still listening after systemctl stop" >&2
      break
    fi
    sleep 0.1
    waited=$((waited + 1))
  done
}

# Install unit file, enable, restart, and verify active + :8888.
# Always the last step of --deploy / --service — never skip.
restart_homebased_service() {
  echo "==> Restarting $SERVICE_NAME"
  write_deploy_progress 92 "Server restarting — please wait" restarting true || true
  run_priv cp "$SERVICE_SRC" "$SERVICE_DST"
  run_priv timeout 15 systemctl daemon-reload || true
  run_priv timeout 15 systemctl enable "$SERVICE_NAME" || true
  run_priv timeout 10 systemctl reset-failed "$SERVICE_NAME" 2>/dev/null || true

  # If somehow still inside the unit cgroup, never call systemctl restart in-process.
  if under_homebased_service; then
    if ! schedule_detached_restart; then
      return 1
    fi
    HOMEBASED_UNIT_STOPPED=0
    echo "==> Detached restart scheduled (skip sync wait — this process may die)"
    return 0
  fi

  if ! run_priv timeout 35 systemctl restart "$SERVICE_NAME"; then
    echo "Error: systemctl restart $SERVICE_NAME failed" >&2
    run_priv timeout 5 systemctl --no-pager --full status "$SERVICE_NAME" >&2 || true
    run_priv timeout 5 journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
    return 1
  fi
  local i
  for i in $(seq 1 40); do
    if run_priv timeout 3 systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
      break
    fi
    sleep 0.25
  done
  HOMEBASED_UNIT_STOPPED=0
  run_priv timeout 5 systemctl --no-pager --full status "$SERVICE_NAME" || true
  if ! run_priv timeout 3 systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    echo "Error: $SERVICE_NAME is not active after restart" >&2
    run_priv timeout 5 journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
    return 1
  fi
  # 1.27: startup can take longer than 10s — watch /api/health and /api/version for up to
  # HB_RESTART_WAIT_SECS (default 90) of real time, then apply the rollback rule.
  local decision action
  if wait_for_new_version "$PROD_PORT"; then
    if [[ "$HB_COMMIT_SHOWS" == "1" ]]; then
      report_deploy_check keep-confirmed "kept the new build (confirmed: $HB_VERSION_SEEN)"
      echo "==> $SERVICE_NAME active — http://localhost:${PROD_PORT}/ ($HB_VERSION_SEEN)"
    else
      # A BACKUP binary answered: the caller's self-test restore path reports it.
      echo "==> $SERVICE_NAME active — http://localhost:${PROD_PORT}/ ($HB_VERSION_SEEN)"
    fi
  else
    decision="$(decide_deploy_outcome "$HB_HEALTH_UP" "$HB_COMMIT_SHOWS")"
    if [[ "$decision" == "keep-unconfirmed" ]]; then
      action="KEPT the new build (health is up, so no rollback). It is NOT confirmed as the new commit — check by hand"
      report_deploy_check "$decision" "$action" >&2
      HB_DEPLOY_NOTE="Kept the new build; no rollback (health is up) but it is not confirmed as the new commit"
      HB_FAIL_DETAIL="not confirmed: $HB_VERSION_WAIT_DETAIL"
      return 1
    fi
    # decision == restore: nothing answered and the new commit never showed.
    if [[ -x "$INSTALL_BIN_BAK" ]]; then
      action="RESTORING homebase.bak (the previous build) and restarting"
      report_deploy_check "$decision" "$action" >&2
      restore_backup_build
      INSTALL_USED_BACKUP=1
      run_priv timeout 35 systemctl restart "$SERVICE_NAME" || true
      local rb_start rb_ok=0
      rb_start="$(deploy_clock)"
      while (( $(deploy_clock) - rb_start < 30 )); do
        if curl -fsS --max-time 2 "http://127.0.0.1:${PROD_PORT}/api/health" >/dev/null 2>&1; then rb_ok=1; break; fi
        sleep 1
      done
      if [[ "$rb_ok" == "1" ]]; then
        echo "    result: the previous build is back and /api/health answers" >&2
        HB_DEPLOY_NOTE="The new build never came up, so the previous build (homebase.bak) was restored and is running"
      else
        echo "    result: restored the previous build but /api/health still does not answer — check journalctl -u $SERVICE_NAME" >&2
        HB_DEPLOY_NOTE="The new build never came up; the previous build (homebase.bak) was restored but health still does not answer"
      fi
    else
      action="NOT rolled back: there is no homebase.bak to restore"
      report_deploy_check "$decision" "$action" >&2
      HB_DEPLOY_NOTE="The new build never came up and there is no homebase.bak to restore"
    fi
    HB_FAIL_DETAIL="the new build never came up: $HB_VERSION_WAIT_DETAIL"
    run_priv timeout 5 journalctl -u "$SERVICE_NAME" -n 40 --no-pager >&2 || true
    return 1
  fi
  write_deploy_progress 100 "Deploy complete" done false || true
  echo "==> Service $SERVICE_NAME enabled and restarted"
  echo "    HOMEBASE_HOME=$HOMEBASE_VAR  binary=$INSTALL_BIN → $INSTALL_BIN_REAL  port=$PROD_PORT"
  return 0
}

install_binary() {
  if [[ ! -x "$BIN_PATH" ]]; then
    echo "Error: missing binary $BIN_PATH — run ./build.sh --bin first" >&2
    exit 1
  fi
  if [[ ! -f "$WRAPPER_SRC" ]]; then
    echo "Error: missing wrapper $WRAPPER_SRC" >&2
    exit 1
  fi
  # Root builds leave root-owned dist/; reclaim so cp source is readable and next
  # non-root build can overwrite. Install targets are always root:root below.
  claim_dist_to_workspace
  echo "==> Safe install → $INSTALL_BIN_REAL (+ wrapper $INSTALL_WRAPPER / $SERVICE_NAME)"
  stop_homebased
  run_priv mkdir -p "$INSTALL_SHARE"
  run_priv chown root:root "$INSTALL_SHARE"
  run_priv chmod 755 "$INSTALL_SHARE"

  # Rename share binary homebased → homebase (keep .bak continuity)
  if [[ ! -x "$INSTALL_BIN_REAL" ]] && [[ -x "$LEGACY_SHARE_BIN" ]]; then
    echo "    migrating $LEGACY_SHARE_BIN → $INSTALL_BIN_REAL"
    run_priv mv -f "$LEGACY_SHARE_BIN" "$INSTALL_BIN_REAL"
  fi
  if [[ ! -x "$INSTALL_BIN_BAK" ]] && [[ -x "$LEGACY_SHARE_BAK" ]]; then
    echo "    migrating $LEGACY_SHARE_BAK → $INSTALL_BIN_BAK"
    run_priv mv -f "$LEGACY_SHARE_BAK" "$INSTALL_BIN_BAK"
  fi

  # Migrate fat binary formerly at /usr/bin/homebase(d) into the share layout once
  for candidate in "$LEGACY_WRAPPER" "$INSTALL_WRAPPER"; do
    if [[ ! -x "$INSTALL_BIN_REAL" ]] && [[ -x "$candidate" ]]; then
      if ! head -n1 "$candidate" 2>/dev/null | grep -qE 'bash|sh'; then
        echo "    migrating fat $candidate → $INSTALL_BIN_REAL"
        run_priv cp -f "$candidate" "$INSTALL_BIN_REAL"
        run_priv chmod 755 "$INSTALL_BIN_REAL"
        break
      fi
    fi
  done

  local ver="0.0.0" prev_ver=""
  if [[ -f "$VERSION_FILE" ]]; then
    ver="$(head -n1 "$VERSION_FILE" | tr -d '[:space:]')"
  fi
  if [[ -f "$INSTALL_SHARE/VERSION" ]]; then
    prev_ver="$(run_priv head -n1 "$INSTALL_SHARE/VERSION" 2>/dev/null | tr -d '[:space:]' || true)"
  fi

  # Always park the currently deployed primary as .bak, then put the new build in place.
  # (Do not call this twice in one deploy — that would bak the new binary over the old.)
  if [[ -x "$INSTALL_BIN_REAL" ]]; then
    echo "    previous → .bak${prev_ver:+ (v${prev_ver})}"
    run_priv cp -f "$INSTALL_BIN_REAL" "$INSTALL_BIN_BAK"
    run_priv chmod 755 "$INSTALL_BIN_BAK"
    if [[ -f "$INSTALL_SHARE/VERSION" ]]; then
      run_priv cp -f "$INSTALL_SHARE/VERSION" "$INSTALL_SHARE/VERSION.bak"
    fi
    if [[ -f "$INSTALL_SHARE/COMMIT" ]]; then
      run_priv cp -f "$INSTALL_SHARE/COMMIT" "$INSTALL_SHARE/COMMIT.bak"
    fi
    if [[ -f "$INSTALL_SHARE/BUILD_INFO" ]]; then
      run_priv cp -f "$INSTALL_SHARE/BUILD_INFO" "$INSTALL_SHARE/BUILD_INFO.bak"
    fi
    # The SPA belongs to the binary: park the current one too, so a rollback
    # does not serve the new UI from the old binary. Copy (not move): this
    # deploy may not replace dist, and the live UI must stay in place.
    run_priv rm -rf "$INSTALL_SHARE/web/dist.bak"
    if [[ -d "$INSTALL_SHARE/web/dist" ]]; then
      run_priv cp -a "$INSTALL_SHARE/web/dist" "$INSTALL_SHARE/web/dist.bak"
    fi
  else
    echo "    no previous binary — first install (no .bak yet)"
  fi

  # Atomic install of new binary as primary
  run_priv cp "$BIN_PATH" "${INSTALL_BIN_REAL}.new"
  run_priv chmod 755 "${INSTALL_BIN_REAL}.new"
  run_priv mv -f "${INSTALL_BIN_REAL}.new" "$INSTALL_BIN_REAL"
  run_priv cp "$VERSION_FILE" "$INSTALL_SHARE/VERSION" 2>/dev/null || \
    run_priv bash -c "printf '%s\n' $(printf %q "$ver") > $(printf %q "$INSTALL_SHARE/VERSION")"
  install_commit_file || true
  install_build_info || true
  run_priv rm -f "$INSTALL_SHARE/.running-backup"

  # Bun compile does not embed SPA — install web/dist + presets beside the binary.
  if [[ -d "$BIN_OUT_DIR/web/dist" ]]; then
    echo "    installing SPA → $INSTALL_SHARE/web/dist"
    run_priv mkdir -p "$INSTALL_SHARE/web"
    run_priv rm -rf "$INSTALL_SHARE/web/dist"
    run_priv cp -a "$BIN_OUT_DIR/web/dist" "$INSTALL_SHARE/web/dist"
  elif [[ -d "$ROOT/web/dist" ]]; then
    echo "    installing SPA from repo → $INSTALL_SHARE/web/dist"
    run_priv mkdir -p "$INSTALL_SHARE/web"
    run_priv rm -rf "$INSTALL_SHARE/web/dist"
    run_priv cp -a "$ROOT/web/dist" "$INSTALL_SHARE/web/dist"
  fi
  if [[ -d "$ROOT/config/presets" ]]; then
    run_priv mkdir -p "$INSTALL_SHARE/config"
    run_priv rm -rf "$INSTALL_SHARE/config/presets"
    run_priv cp -a "$ROOT/config/presets" "$INSTALL_SHARE/config/presets"
  fi

  # Tauri presence window (built in cmd_bin / --setup when Rust + webkit deps exist)
  if [[ -f "$BIN_OUT_DIR/homevisitor" ]]; then
    echo "    installing presence → $INSTALL_SHARE/homevisitor"
    run_priv cp -f "$BIN_OUT_DIR/homevisitor" "$INSTALL_SHARE/homevisitor"
    run_priv chmod 755 "$INSTALL_SHARE/homevisitor"
  elif [[ -f "$ROOT/homevisitor/src-tauri/target/release/homevisitor" ]]; then
    echo "    installing presence from cargo target → $INSTALL_SHARE/homevisitor"
    run_priv cp -f "$ROOT/homevisitor/src-tauri/target/release/homevisitor" \
      "$INSTALL_SHARE/homevisitor"
    run_priv chmod 755 "$INSTALL_SHARE/homevisitor"
  else
    echo "    homevisitor binary skipped (no dist/homevisitor — Chromium fallback)"
  fi
  # Stamp last-deployed Presence version so the next --deploy can skip Tauri rebuild.
  if [[ -f "$INSTALL_SHARE/homevisitor" || -f "$BIN_OUT_DIR/homevisitor" ]]; then
    local _pv
    _pv="$(presence_source_version)"
    if [[ -n "$_pv" ]]; then
      echo "    presence version stamp → ${_pv}"
      printf '%s\n' "$_pv" | run_priv tee "$INSTALL_SHARE/homevisitor.version" >/dev/null
      run_priv chmod 644 "$INSTALL_SHARE/homevisitor.version" 2>/dev/null || true
      run_priv mkdir -p "$HOMEBASE_VAR/.runtime" 2>/dev/null || true
      printf '%s\n' "$_pv" | run_priv tee "$HOMEBASE_VAR/.runtime/homevisitor.deployed" >/dev/null
      run_priv chmod 644 "$HOMEBASE_VAR/.runtime/homevisitor.deployed" 2>/dev/null || true
    fi
  fi

  # Install / refresh wrapper at /usr/bin/homebase; drop old /usr/bin/homebased name
  run_priv cp "$WRAPPER_SRC" "${INSTALL_WRAPPER}.new"
  run_priv chmod 755 "${INSTALL_WRAPPER}.new"
  run_priv mv -f "${INSTALL_WRAPPER}.new" "$INSTALL_WRAPPER"
  if [[ -e "$LEGACY_WRAPPER" ]]; then
    echo "    removing legacy wrapper $LEGACY_WRAPPER"
    run_priv rm -f "$LEGACY_WRAPPER"
  fi

  secure_install_ownership

  # Probe new primary; if it fails, restore .bak so systemd can still start.
  # Never exit here — caller must still restart homebased.service.
  INSTALL_USED_BACKUP=0
  if ! probe_bin "$INSTALL_BIN_REAL"; then
    echo "    NEW binary failed self-test" >&2
    tmp="$(mktemp -d /tmp/homebased-probe.XXXXXX)"
    TMPDIR="$tmp" HOMEBASE_SELF_TEST=1 HOMEBASE_HOME="$tmp" HOMEBASE_RUNTIME="$tmp/.runtime" \
      "$INSTALL_BIN_REAL" 2>&1 | tail -n 5 || \
      run_priv env TMPDIR="$tmp" HOMEBASE_SELF_TEST=1 HOMEBASE_HOME="$tmp" \
        HOMEBASE_RUNTIME="$tmp/.runtime" "$INSTALL_BIN_REAL" 2>&1 | tail -n 5 || true
    rm -rf "$tmp" 2>/dev/null || true
    if [[ -x "$INSTALL_BIN_BAK" ]]; then
      echo "    restoring .bak as active binary" >&2
      restore_backup_build
      INSTALL_USED_BACKUP=1
    else
      echo "    warning: no .bak — primary may be broken; will still try to start service" >&2
      INSTALL_USED_BACKUP=1
    fi
  else
    echo "    primary v${ver} (previous${prev_ver:+ v${prev_ver}} kept as .bak)"
  fi
}

port_is_listening() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tln 2>/dev/null | grep -F ":${port}" >/dev/null
    return $?
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1
    return $?
  fi
  return 1
}

# 1.27 — git inside $ROOT with safe.directory scoped to THIS checkout only (never '*'), so a
# root / sudo / service-run build of a seat-owned checkout ("dubious ownership") still reads HEAD.
# Result goes to HB_GIT_OUT (not stdout, so callers keep HB_GIT_ERR: no command substitution);
# on failure the error is kept in HB_GIT_ERR and printed (it used to be discarded, which
# silently produced commit:null / branch "?").
HB_GIT_ERR=""
HB_GIT_OUT=""
git_in_root() {
  local errf rc=0
  errf="$(mktemp)"
  HB_GIT_OUT="$(git -c "safe.directory=$ROOT" -C "$ROOT" "$@" 2>"$errf")" || rc=$?
  HB_GIT_ERR=""
  if [[ "$rc" -ne 0 ]]; then
    HB_GIT_ERR="$(tr '\n' ' ' <"$errf" | cut -c1-300)"
    echo "    warning: git $* failed in $ROOT (exit $rc): ${HB_GIT_ERR:-no output}" >&2
  fi
  rm -f "$errf"
  return "$rc"
}

# 1.29.84 — stamp the source checkout SHA next to VERSION for installs that are not git checkouts.
write_commit_file() {
  local dest_dir="$1" commit=""
  git_in_root rev-parse HEAD || true
  commit="$(printf '%s' "$HB_GIT_OUT" | tr -d '[:space:]' | tr 'A-F' 'a-f')"
  mkdir -p "$dest_dir"
  if [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
    printf '%s\n' "$commit" > "$dest_dir/COMMIT"
  else
    rm -f "$dest_dir/COMMIT"
    HB_STAMP_WHY="${HB_GIT_ERR:-git rev-parse HEAD gave nothing}"
    return 1
  fi
}

install_commit_file() {
  local src="$BIN_OUT_DIR/COMMIT" commit=""
  if [[ -f "$src" ]]; then
    commit="$(tr -d '[:space:]' < "$src" | tr 'A-F' 'a-f')"
  fi
  if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
    git_in_root rev-parse HEAD || true
    commit="$(printf '%s' "$HB_GIT_OUT" | tr -d '[:space:]' | tr 'A-F' 'a-f')"
  fi
  if [[ "$commit" =~ ^[0-9a-f]{40}$ ]]; then
    run_priv bash -c "printf '%s\n' $(printf %q "$commit") > $(printf %q "$INSTALL_SHARE/COMMIT")"
    run_priv chmod 644 "$INSTALL_SHARE/COMMIT" || true
    return 0
  fi
  return 1
}

# 1.27 — build stamp for /api/version: commit + build time (deploy time added at install).
write_build_info() {
  local out="$1" commit built
  git_in_root rev-parse HEAD || true
  commit="$HB_GIT_OUT"
  [[ -n "$commit" ]] || HB_STAMP_WHY="${HB_GIT_ERR:-git rev-parse HEAD gave nothing}"
  built="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '{"commit":%s,"builtAt":"%s"}\n' "$( [[ -n "$commit" ]] && printf '"%s"' "$commit" || printf 'null')" "$built" >"$out"
}

install_build_info() {
  local src="$BIN_OUT_DIR/BUILD_INFO" commit built deployed tmp
  git_in_root rev-parse HEAD || true
  commit="$HB_GIT_OUT"
  built=""
  if [[ -f "$src" ]]; then
    local stamped
    stamped="$(sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' "$src" | head -n1)"
    [[ -n "$stamped" ]] && commit="$stamped"
    built="$(sed -n 's/.*"builtAt":"\([^"]*\)".*/\1/p' "$src" | head -n1)"
  fi
  [[ -n "$commit" ]] || HB_STAMP_WHY="${HB_STAMP_WHY:-${HB_GIT_ERR:-the build stamp has no commit}}"
  deployed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tmp="$(mktemp)"
  printf '{"commit":%s,"builtAt":%s,"deployedAt":"%s"}\n' \
    "$( [[ -n "$commit" ]] && printf '"%s"' "$commit" || printf 'null')" \
    "$( [[ -n "$built" ]] && printf '"%s"' "$built" || printf 'null')" \
    "$deployed" >"$tmp"
  run_priv cp -f "$tmp" "$INSTALL_SHARE/BUILD_INFO"
  run_priv chmod 644 "$INSTALL_SHARE/BUILD_INFO" || true
  rm -f "$tmp"
  HB_EXPECT_COMMIT="$commit"
}

# Put homebase.bak (the previous build, parked by install_binary BEFORE the new
# binary replaced it) back as the active binary, with its VERSION / BUILD_INFO.
restore_backup_build() {
  run_priv cp -f "$INSTALL_BIN_BAK" "$INSTALL_BIN_REAL"
  if [[ -f "$INSTALL_SHARE/VERSION.bak" ]]; then
    run_priv cp -f "$INSTALL_SHARE/VERSION.bak" "$INSTALL_SHARE/VERSION"
  fi
  if [[ -f "$INSTALL_SHARE/COMMIT.bak" ]]; then
    run_priv cp -f "$INSTALL_SHARE/COMMIT.bak" "$INSTALL_SHARE/COMMIT"
  fi
  if [[ -f "$INSTALL_SHARE/BUILD_INFO.bak" ]]; then
    run_priv cp -f "$INSTALL_SHARE/BUILD_INFO.bak" "$INSTALL_SHARE/BUILD_INFO"
  fi
  # ...and the previous SPA (parked by install_binary before the swap).
  if [[ -d "$INSTALL_SHARE/web/dist.bak" ]]; then
    run_priv rm -rf "$INSTALL_SHARE/web/dist"
    run_priv cp -a "$INSTALL_SHARE/web/dist.bak" "$INSTALL_SHARE/web/dist"
  fi
  run_priv bash -c "echo 1 > $(printf %q "$INSTALL_SHARE/.running-backup")"
  secure_install_ownership
}

# Whole seconds; a function so the wait loop can be driven by a fake clock in tests.
deploy_clock() { date +%s; }

# The rollback rule (Manny): after the wait, restore the backup ONLY when BOTH
# /api/health never answered AND /api/version never showed the new commit.
#   $1 = 1 when /api/health answered at any point, $2 = 1 when the new commit showed.
# Prints: keep-confirmed | keep-unconfirmed | restore
decide_deploy_outcome() {
  local health_up="$1" commit_shows="$2"
  if [[ "$commit_shows" == "1" ]]; then
    echo "keep-confirmed"
  elif [[ "$health_up" == "1" ]]; then
    echo "keep-unconfirmed"
  else
    echo "restore"
  fi
}

# Poll /api/health and /api/version for at most HB_RESTART_WAIT_SECS (default 90)
# of real time. Sets:
#   HB_HEALTH_UP        1 if /api/health answered at any point
#   HB_COMMIT_SHOWS     1 if /api/version showed the new VERSION and commit
#   HB_COMMIT_KNOWN     1 if the commit we installed is known (BUILD_INFO)
#   HB_VERSION_SEEN     what a confirmed build reports
#   HB_VERSION_WAIT_DETAIL  what was actually seen (for failure messages)
#   HB_WAIT_ELAPSED     seconds spent
# Returns 0 only when the new commit is confirmed (or a BACKUP binary answered,
# which the caller's self-test path reports); 1 otherwise. An unknown commit is
# never "confirmed": version alone does not prove which build is running.
wait_for_new_version() {
  local port="$1" want_ver want_commit secs body ver="" commit="" backup start deadline now hbody remain mt
  want_ver="$(head -n1 "$VERSION_FILE" 2>/dev/null | tr -d '[:space:]')"
  want_commit="${HB_EXPECT_COMMIT:-}"
  secs="${HB_RESTART_WAIT_SECS:-90}"
  HB_VERSION_SEEN=""
  HB_VERSION_WAIT_DETAIL=""
  HB_HEALTH_UP=0
  HB_COMMIT_SHOWS=0
  HB_COMMIT_KNOWN=0
  [[ -n "$want_commit" ]] && HB_COMMIT_KNOWN=1
  body=""
  start="$(deploy_clock)"
  deadline=$((start + secs))
  while :; do
    now="$(deploy_clock)"
    remain=$((deadline - now))
    ((remain > 0)) || break
    mt=2
    ((remain < mt)) && mt=$remain
    hbody="$(curl -fsS --max-time "$mt" "http://127.0.0.1:${port}/api/health" 2>/dev/null || true)"
    [[ -n "$hbody" ]] && HB_HEALTH_UP=1
    body="$(curl -fsS --max-time "$mt" "http://127.0.0.1:${port}/api/version" 2>/dev/null || true)"
    if [[ -n "$body" ]]; then
      ver="$(printf '%s' "$body" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
      commit="$(printf '%s' "$body" | sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p')"
      backup="$(printf '%s' "$body" | sed -n 's/.*"backup":\(true\|false\).*/\1/p')"
      if [[ "$backup" == "true" ]]; then
        HB_VERSION_SEEN="BACKUP binary v${ver:-?}"
        HB_HEALTH_UP=1
        HB_WAIT_ELAPSED=$(($(deploy_clock) - start))
        return 0
      fi
      if [[ "$ver" == "$want_ver" && -n "$want_commit" && "$commit" == "$want_commit" ]]; then
        HB_COMMIT_SHOWS=1
        HB_HEALTH_UP=1
        HB_VERSION_SEEN="v${ver} @ ${commit:0:7}"
        HB_WAIT_ELAPSED=$(($(deploy_clock) - start))
        return 0
      fi
      # Commit unknown: the right version answering with health up is as far as we can ever get.
      if [[ "$ver" == "$want_ver" && -z "$want_commit" && "$HB_HEALTH_UP" == "1" ]]; then
        break
      fi
    fi
    sleep 0.5
  done
  HB_WAIT_ELAPSED=$(($(deploy_clock) - start))
  local active="not running" listening="nothing listening on :${port}"
  if run_priv timeout 3 systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then active="running"; fi
  if port_is_listening "$port"; then listening="listening on :${port}"; fi
  if [[ -z "$body" ]]; then
    HB_VERSION_WAIT_DETAIL="no /api/version answer within ${secs}s (process ${active}, ${listening})"
  elif [[ -z "$want_commit" ]]; then
    HB_VERSION_WAIT_DETAIL="/api/version reports v${ver:-?}${commit:+ @ ${commit:0:7}}; the installed commit is unknown, so this build cannot be confirmed (process ${active}; health $([[ "${HB_HEALTH_UP:-0}" == "1" ]] && echo up || echo not up); the build stamp has no commit because: ${HB_STAMP_WHY:-unknown})"
  else
    HB_VERSION_WAIT_DETAIL="/api/version still reports v${ver:-?}${commit:+ @ ${commit:0:7}} after ${secs}s, expected v${want_ver} @ ${want_commit:0:7} (process ${active})"
  fi
  return 1
}

# One plain line of what was checked, then what was done.
report_deploy_check() {
  local decision="$1" action="$2" want_ver
  want_ver="$(head -n1 "$VERSION_FILE" 2>/dev/null | tr -d '[:space:]')"
  echo "==> Deploy check (waited ${HB_WAIT_ELAPSED:-0}s of ${HB_RESTART_WAIT_SECS:-90}s max)"
  echo "    /api/health: $([[ "${HB_HEALTH_UP:-0}" == "1" ]] && echo "answered" || echo "never answered")"
  echo "    /api/version: $([[ "${HB_COMMIT_SHOWS:-0}" == "1" ]] && echo "showed the new commit (${HB_VERSION_SEEN})" || echo "${HB_VERSION_WAIT_DETAIL:-did not show the new commit}")"
  echo "    expected: v${want_ver}${HB_EXPECT_COMMIT:+ @ ${HB_EXPECT_COMMIT:0:7}}$([[ "${HB_COMMIT_KNOWN:-0}" == "1" ]] || echo " (commit unknown)")"
  echo "    rule: restore the backup only if /api/health never answered AND the new commit never showed → decision: ${decision}"
  echo "    action: ${action}"
}

wait_for_listen() {
  local port="$1"
  local i
  for i in $(seq 1 40); do
    if port_is_listening "$port"; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}
cmd_service_linux() {
  echo "==> Installing $SERVICE_NAME"
  if [[ ! -f "$SERVICE_SRC" ]]; then
    echo "Error: missing $SERVICE_SRC" >&2
    exit 1
  fi
  ensure_priv_session "homebased service install"
  if [[ "$HB_NOTIFY_ON_FAIL" != "1" ]]; then
    HB_NOTIFY_ON_FAIL=1
    HB_NOTIFY_WHAT="Service install"
  fi
  HB_STEP="install + restart $SERVICE_NAME"
  trap deploy_on_exit EXIT

  INSTALL_USED_BACKUP=0
  if [[ -x "$BIN_PATH" ]]; then
    # Refresh share binary + wrapper from dist (once per deploy/service)
    install_binary
  elif [[ ! -x "$INSTALL_BIN_REAL" ]] && [[ ! -x "$INSTALL_WRAPPER" ]]; then
    echo "Error: no binary at $BIN_PATH or $INSTALL_BIN_REAL — run ./build.sh --bin or ./build.sh --deploy" >&2
    exit 1
  else
    echo "    using existing install at $INSTALL_BIN_REAL (no new dist/ binary)"
  fi

  remove_legacy_install
  free_prod_port
  prepare_var_lib
  if [[ -f "$ROOT/scripts/hb-hook-approve" ]]; then
    echo "==> Installing approval hook → $INSTALL_SHARE/hb-hook-approve"
    run_priv install -m 0755 "$ROOT/scripts/hb-hook-approve" "$INSTALL_SHARE/hb-hook-approve"
  fi
  if [[ -f "$ROOT/scripts/hb-auditor-claim" ]]; then
    echo "==> Installing auditor claim helper → $INSTALL_SHARE/hb-auditor-claim"
    run_priv install -m 0755 "$ROOT/scripts/hb-auditor-claim" "$INSTALL_SHARE/hb-auditor-claim"
  fi
  if [[ -f "$ROOT/scripts/hb-vpn-access.sh" ]]; then
    echo "==> Installing VPN access helper → $INSTALL_SHARE/hb-vpn-access.sh"
    run_priv install -m 0755 "$ROOT/scripts/hb-vpn-access.sh" "$INSTALL_SHARE/hb-vpn-access.sh"
    # Unit already has ExecStartPre; legacy drop-in doubled UFW apply (~8s per start).
    if [[ -f /etc/systemd/system/homebased.service.d/vpn-access.conf ]]; then
      echo "==> Removing duplicate vpn-access.conf ExecStartPre drop-in"
      run_priv rm -f /etc/systemd/system/homebased.service.d/vpn-access.conf
      run_priv systemctl daemon-reload
    fi
  fi

  if ! restart_homebased_service; then
    HB_FAIL_DETAIL="${HB_FAIL_DETAIL:-$SERVICE_NAME did not come back up (journalctl -u $SERVICE_NAME)}"
    exit 1
  fi

  if [[ "${INSTALL_USED_BACKUP:-0}" == "1" ]] || [[ -f "$INSTALL_SHARE/.running-backup" ]]; then
    echo "    WARNING: running BACKUP binary — new build failed self-test; fix and redeploy" >&2
    INSTALL_USED_BACKUP=1
    HB_FAIL_DETAIL="new binary failed self-test; running the BACKUP binary"
    exit 1
  fi
}

# True when this shell is inside homebased.service's cgroup (Chat PTY / agent).
under_homebased_service() {
  [[ "${HOMEBASE_DETACHED_DEPLOY:-}" == "1" || "$FROM_DETACHED" == true ]] && return 1
  [[ -r /proc/self/cgroup ]] || return 1
  grep -qE 'homebased\.service' /proc/self/cgroup 2>/dev/null
}

# Resolve the non-root seat user for self-deploy builds.
# Uses HOMEBASE_SELF_DEPLOY_SEAT_USER (baked into the root helper from detectSeatUser),
# with fallbacks matching detectSeatUser().
resolve_self_deploy_seat_user() {
  local candidate=""
  for candidate in "${HOMEBASE_SELF_DEPLOY_SEAT_USER:-}" "${HOMEBASE_SEAT_USER:-}" "${SUDO_USER:-}"; do
    if homebase_valid_seat_name "$candidate"; then
      local entry uid
      entry="$(/usr/bin/getent passwd "$candidate" 2>/dev/null || true)"
      uid="$(printf '%s' "$entry" | /usr/bin/cut -d: -f3)"
      if [[ -n "$entry" && -n "$uid" && "$uid" != "0" ]]; then
        printf '%s\n' "$candidate"
        return 0
      fi
    fi
  done
  local disp sock owner
  for disp in "${HOMEBASE_DISPLAY:-}" "${DISPLAY:-}" ":0"; do
    [[ -n "$disp" ]] || continue
    sock="/tmp/.X11-unix/X${disp#:}"
    sock="${sock%%.*}"
    [[ -e "$sock" ]] || continue
    owner="$(/usr/bin/stat -c '%U' "$sock" 2>/dev/null || true)"
    if homebase_valid_seat_name "$owner"; then
      printf '%s\n' "$owner"
      return 0
    fi
  done
  return 1
}

# Run the self-deploy BUILD phase as the non-root seat user in a clean login-like
# environment (mirroring Dan's terminal build flow), then stage dist/ back to root.
run_self_deploy_seat_build() {
  local seat_user seat_entry seat_uid seat_gid seat_home seat_shell
  if ! seat_user="$(resolve_self_deploy_seat_user)"; then
    HB_FAIL_DETAIL="self-deploy seat user could not be determined (set HOMEBASE_SELF_DEPLOY_SEAT_USER)"
    echo "Error: $HB_FAIL_DETAIL" >&2
    return 1
  fi
  seat_entry="$(/usr/bin/getent passwd "$seat_user" 2>/dev/null || true)"
  if [[ -z "$seat_entry" ]]; then
    HB_FAIL_DETAIL="self-deploy seat user '$seat_user' not found in passwd"
    echo "Error: $HB_FAIL_DETAIL" >&2
    return 1
  fi
  seat_uid="$(printf '%s' "$seat_entry" | /usr/bin/cut -d: -f3)"
  seat_gid="$(printf '%s' "$seat_entry" | /usr/bin/cut -d: -f4)"
  seat_home="$(printf '%s' "$seat_entry" | /usr/bin/cut -d: -f6)"
  seat_shell="$(printf '%s' "$seat_entry" | /usr/bin/cut -d: -f7)"
  if [[ -z "$seat_uid" || "$seat_uid" == "0" ]]; then
    HB_FAIL_DETAIL="self-deploy seat user '$seat_user' must be non-root (uid=$seat_uid)"
    echo "Error: $HB_FAIL_DETAIL" >&2
    return 1
  fi
  if [[ -z "$seat_home" || ! -d "$seat_home" ]]; then
    HB_FAIL_DETAIL="self-deploy seat user '$seat_user' home directory '$seat_home' is missing"
    echo "Error: $HB_FAIL_DETAIL" >&2
    return 1
  fi

  local -a runner=()
  if [[ -x /usr/sbin/runuser ]]; then
    runner=(/usr/sbin/runuser -u "$seat_user" --)
  elif [[ -x /sbin/runuser ]]; then
    runner=(/sbin/runuser -u "$seat_user" --)
  elif command -v runuser >/dev/null 2>&1; then
    runner=("$(command -v runuser)" -u "$seat_user" --)
  elif [[ -x /usr/bin/setpriv ]]; then
    runner=(/usr/bin/setpriv --reuid="$seat_uid" --regid="$seat_gid" --init-groups --)
  elif command -v setpriv >/dev/null 2>&1; then
    runner=("$(command -v setpriv)" --reuid="$seat_uid" --regid="$seat_gid" --init-groups --)
  else
    HB_FAIL_DETAIL="neither runuser nor setpriv is available to drop privileges to '$seat_user'"
    echo "Error: $HB_FAIL_DETAIL" >&2
    return 1
  fi

  # Build on the seat's home disk, not /tmp (tmpfs/quota on /tmp hit EDQUOT
  # during web dependency install on the live host).
  local build_parent="$seat_home/.cache/homebased-self-deploy"
  if [[ -L "$seat_home/.cache" || -L "$build_parent" ]]; then
    HB_FAIL_DETAIL="refusing symlinked seat build parent $build_parent"
    echo "Error: $HB_FAIL_DETAIL" >&2
    return 1
  fi
  if [[ ! -d "$seat_home/.cache" ]]; then
    install -d -o "$seat_uid" -g "$seat_gid" -m 700 "$seat_home/.cache"
  fi
  install -d -o "$seat_uid" -g "$seat_gid" -m 700 "$build_parent"
  if [[ "${HOMEBASE_SELF_DEPLOY_TEST:-}" == "1" && -n "${HOMEBASE_SELF_DEPLOY_BUILD_PARENT:-}" ]]; then
    build_parent="$HOMEBASE_SELF_DEPLOY_BUILD_PARENT"
    mkdir -p "$build_parent"
  fi
  local build_dir
  build_dir="$(mktemp -d "${build_parent}/homebased-self-deploy-build.XXXXXX")"
  HB_SEAT_BUILD_DIR="$build_dir"
  mkdir -p "$build_dir/repo" "$build_dir/tmp"
  cp -a "$ROOT/." "$build_dir/repo/"
  chown -R "${seat_uid}:${seat_gid}" "$build_dir"
  chmod 700 "$build_dir"

  echo "==> Self-deploy build phase: dropping to seat user '$seat_user' (uid=$seat_uid, home=$seat_home)"
  # Clean login-like env via env -i: never inherit root's env or secrets.
  local seat_script
  seat_script='
set -euo pipefail
repo_dir="$1"
PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin"
for d in "$HOME/.cargo/bin" "$HOME/.local/bin" "$HOME/.bun/bin" "$HOME/.local/share/pnpm"; do
  if [[ -d "$d" ]]; then
    PATH="$d:$PATH"
  fi
done
if [[ -s "$HOME/.nvm/nvm.sh" ]]; then
  export NVM_DIR="$HOME/.nvm"
  # shellcheck disable=SC1090,SC1091
  . "$NVM_DIR/nvm.sh" --no-use >/dev/null 2>&1 || true
  nvm use default >/dev/null 2>&1 || true
fi
if [[ -d "$HOME/.nvm/versions/node" ]]; then
  nvm_latest="$(ls -1d "$HOME/.nvm/versions/node"/v*/bin 2>/dev/null | sort -V | tail -n1 || true)"
  if [[ -n "$nvm_latest" && -d "$nvm_latest" ]]; then
    case ":$PATH:" in
      *":$nvm_latest:"*) ;;
      *) PATH="$nvm_latest:$PATH" ;;
    esac
  fi
fi
export PATH
echo "    seat env: user=$(id -un) uid=$(id -u) home=$HOME"
echo "    seat PATH=$PATH"
missing=""
for tool in bun node npm; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    missing="${missing:+$missing, }$tool"
  fi
done
if [[ -n "$missing" ]]; then
  echo "Error: seat build as $(id -un) (uid=$(id -u)) missing required tool(s): $missing (PATH=$PATH)" >&2
  exit 1
fi
echo "    tools: bun=$(command -v bun) node=$(command -v node) npm=$(command -v npm)"
cd "$repo_dir"
exec /bin/bash ./build.sh --bin
'

  if ! "${runner[@]}" /usr/bin/env -i \
      HOME="$seat_home" \
      USER="$seat_user" \
      LOGNAME="$seat_user" \
      SHELL="${seat_shell:-/bin/bash}" \
      LANG="${LANG:-C.UTF-8}" \
      TERM="xterm-256color" \
      TMPDIR="$build_dir/tmp" \
      /bin/bash -c "$seat_script" _ "$build_dir/repo"; then
    HB_FAIL_DETAIL="seat build failed as $seat_user (uid=$seat_uid)"
    echo "Error: $HB_FAIL_DETAIL" >&2
    rm -rf "$build_dir"
    HB_SEAT_BUILD_DIR=""
    return 1
  fi

  if [[ ! -x "$build_dir/repo/dist/homebase" ]]; then
    HB_FAIL_DETAIL="seat build finished without producing dist/homebase"
    echo "Error: $HB_FAIL_DETAIL" >&2
    rm -rf "$build_dir"
    HB_SEAT_BUILD_DIR=""
    return 1
  fi
  if [[ ! -d "$build_dir/repo/dist/web/dist" ]]; then
    HB_FAIL_DETAIL="seat build finished without producing dist/web/dist"
    echo "Error: $HB_FAIL_DETAIL" >&2
    rm -rf "$build_dir"
    HB_SEAT_BUILD_DIR=""
    return 1
  fi

  rm -rf "$ROOT/dist"
  cp -a "$build_dir/repo/dist" "$ROOT/dist"
  chown -R root:root "$ROOT/dist"
  chmod 755 "$ROOT/dist/homebase"
  rm -rf "$build_dir"
  HB_SEAT_BUILD_DIR=""
  echo "==> Seat build artifacts staged to $ROOT/dist (root-owned); proceeding to root install"
}

# Schedule deploy outside homebased's KillMode=control-group so stop/restart
# cannot abort the job mid-flight (chat-driven ./build.sh --deploy).
schedule_detached_deploy() {
  echo "==> Detected deploy inside homebased — scheduling detached systemd oneshot"
  ensure_priv_session "homebased detached deploy"
  local seat_user=""
  if homebase_self_deploy_mode; then
    if ! seat_user="$(resolve_self_deploy_seat_user)"; then
      echo "Error: self-deploy seat user could not be determined" >&2
      write_deploy_progress 100 "Self-deploy seat user could not be determined" failed false || true
      exit 1
    fi
  fi
  # Show the top progress bar before the oneshot takes over / unit restarts.
  HB_NOTIFY_ON_FAIL=1
  write_deploy_progress 5 "Detached deploy scheduled" scheduled true || true
  local unit="homebased-self-deploy-$(date +%s%N)"
  local cmd log_dir
  log_dir="$(homebase_self_deploy_root)"
  if [[ "$(id -u)" -eq 0 ]]; then
    mkdir -p "$log_dir"
    chown root:root "$log_dir"
    chmod 700 "$log_dir"
    : >"$log_dir/last-deploy.log"
    chown root:root "$log_dir/last-deploy.log"
    chmod 600 "$log_dir/last-deploy.log"
  fi
  if homebase_self_deploy_mode; then
    # The oneshot runs as root, drops to seat_user for build, then installs+restarts as root.
    cmd="cd $(printf %q "$ROOT") && export HOMEBASE_SELF_DEPLOY=1 HOMEBASE_DETACHED_DEPLOY=1 HOMEBASE_SELF_DEPLOY_SEAT_USER=$(printf %q "$seat_user") PATH='/usr/sbin:/usr/bin:/sbin:/bin' && exec ./build.sh --deploy --from-detached"
  else
    cmd="cd $(printf %q "$ROOT") && export HOMEBASE_DETACHED_DEPLOY=1 PATH=$(printf %q "$PATH")${HOMEBASE_SEAT_USER:+ HOMEBASE_SEAT_USER=$(printf %q "$HOMEBASE_SEAT_USER")}${SUDO_USER:+ SUDO_USER=$(printf %q "$SUDO_USER")} && exec ./build.sh --deploy --from-detached"
  fi
  # --no-block: return immediately so Chat/agent isn't killed when homebased restarts.
  if ! run_priv systemd-run \
      --no-block \
      --unit="$unit" \
      --property=Type=oneshot \
      --property=TimeoutStartSec=900 \
      --working-directory="$ROOT" \
      --property=StandardOutput=append:"$log_dir/last-deploy.log" \
      --property=StandardError=append:"$log_dir/last-deploy.log" \
      /bin/bash -lc "$cmd"; then
    echo "Error: systemd-run failed to schedule detached deploy" >&2
    write_deploy_progress 100 "Detached deploy failed to schedule" failed false || true
    exit 1
  fi
  write_deploy_progress 8 "Detached deploy running" building true || true
  echo "==> Detached deploy started as unit: $unit"
  echo "    Logs: journalctl -u $unit -f"
  echo "    Home Base will stop/restart shortly; this Chat/Shell session may disconnect."
  echo "    When back: curl -s http://127.0.0.1:${PROD_PORT}/api/version"
}

# Restart via transient timer outside this process tree (safe from inside the unit).
schedule_detached_restart() {
  local timer="homebased-self-restart-$(date +%s%N)"
  echo "==> Scheduling detached restart ($timer)"
  if ! run_priv systemd-run \
      --collect \
      --unit="$timer" \
      --on-active=1s \
      --timer-property=AccuracySec=100ms \
      systemctl restart "$SERVICE_NAME"; then
    echo "Error: systemd-run failed to schedule restart" >&2
    return 1
  fi
  echo "    restart scheduled — unit will come back in ~1s"
  return 0
}

cmd_deploy() {
  require_linux "Deploy / systemd install" || exit 1
  # Chat/agent self-deploy: never stop homebased from inside its own cgroup.
  if under_homebased_service; then
    schedule_detached_deploy
    return 0
  fi

  HB_NOTIFY_ON_FAIL=1
  HB_NOTIFY_WHAT="Deploy"
  HB_STEP="sudo / setup"
  trap deploy_on_exit EXIT
  write_deploy_progress 10 "Starting deploy" building true || true
  hb_step "Build → install → restart ${SERVICE_NAME}"
  # Elevate before bin so reclaiming root-owned dist/web paths only prompts once.
  ensure_priv_session "install / deploy"
  if homebase_self_deploy_mode; then
    write_deploy_progress 18 "Building binary + SPA (seat user)" building true || true
    HB_STEP="seat build"
    run_self_deploy_seat_build
  else
    write_deploy_progress 18 "Building binary + SPA" building true || true
    HB_STEP="build"
    cmd_bin
  fi
  write_deploy_progress 70 "Installing service" installing true || true
  # install_binary runs once inside cmd_service (avoid double-install, which
  # would copy the NEW primary over .bak and lose the real previous binary)
  cmd_service
  if ! homebase_self_deploy_mode; then
    seed_homebase_project || true
  fi
  refresh_prod_port
  write_deploy_progress 100 "Deploy complete" done false || true
  hb_ok "deployed → http://0.0.0.0:${PROD_PORT}/"
}

cmd_service() {
  require_linux "Service install" || exit 1
  cmd_service_linux
}

if [[ "$DO_ONBOARDING" == true ]]; then
  cmd_onboarding
  exit 0
fi

if [[ "$DO_CLEAN" == true ]]; then
  cmd_clean
fi

if [[ "$DO_SETUP" == true ]]; then
  cmd_setup
fi

if [[ -n "$ADD_PRESET" || -n "$ADD_PATH" ]]; then
  cmd_add_project
fi

if [[ "$DO_DEPLOY" == true ]]; then
  cmd_deploy
elif [[ "$DO_BIN" == true ]]; then
  cmd_bin
  if [[ "$DO_SERVICE" == true ]]; then
    cmd_service
  fi
elif [[ "$DO_SERVICE" == true ]]; then
  cmd_service
fi

if [[ "$DO_SELFQA" == true ]]; then
  exec "$ROOT/scripts/selfqa/run.sh" "${SELFQA_ARGS[@]}"
fi

if [[ "$DO_RUN" == true ]]; then
  cmd_run
fi
