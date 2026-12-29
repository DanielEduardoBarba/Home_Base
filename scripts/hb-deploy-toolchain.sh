# Resolve bun/node for a root self-deploy whose PATH is sudo secure_path
# and whose HOME is /root. Sourced by build.sh. Safe to source from tests.
# shellcheck shell=bash

homebase_seat_user() {
  local u=""
  for u in "${HOMEBASE_SEAT_USER:-}" "${SUDO_USER:-}"; do
    if [[ -n "$u" && "$u" != "root" ]]; then
      printf '%s\n' "$u"
      return 0
    fi
  done
  if [[ "$(id -u)" -eq 0 ]]; then
    local logname_user=""
    logname_user="$(logname 2>/dev/null || true)"
    if [[ -n "$logname_user" && "$logname_user" != "root" ]]; then
      printf '%s\n' "$logname_user"
      return 0
    fi
    local home bun_owner
    for home in /home/*; do
      [[ -x "$home/.bun/bin/bun" ]] || continue
      bun_owner="$(stat -c '%U' "$home" 2>/dev/null || true)"
      if [[ -n "$bun_owner" && "$bun_owner" != "root" ]]; then
        printf '%s\n' "$bun_owner"
        return 0
      fi
    done
  fi
  if [[ -n "${ROOT:-}" ]]; then
    local owner
    owner="$(stat -c '%U' "$ROOT" 2>/dev/null || true)"
    if [[ -n "$owner" && "$owner" != "root" ]]; then
      printf '%s\n' "$owner"
      return 0
    fi
  fi
  return 1
}

homebase_seat_home() {
  if [[ -n "${HOMEBASE_SEAT_HOME:-}" ]]; then
    printf '%s\n' "$HOMEBASE_SEAT_HOME"
    return 0
  fi
  local user home
  user="$(homebase_seat_user)" || return 1
  home="$(getent passwd "$user" 2>/dev/null | cut -d: -f6 || true)"
  [[ -n "$home" ]] || return 1
  printf '%s\n' "$home"
}

# Print "path<TAB>owner<TAB>writable_by_seat" for a toolchain binary.
homebase_toolchain_note() {
  local bin="$1" owner mode
  owner="$(stat -c '%U' "$bin" 2>/dev/null || echo unknown)"
  mode="$(stat -c '%a' "$bin" 2>/dev/null || echo unknown)"
  printf '%s owner=%s mode=%s\n' "$bin" "$owner" "$mode"
}

homebase_bin_seat_writable() {
  local bin="$1" seat
  seat="$(homebase_seat_user 2>/dev/null || true)"
  [[ -n "$seat" ]] || return 1
  [[ -w "$bin" ]] && [[ "$(stat -c '%U' "$bin" 2>/dev/null || true)" == "$seat" ]]
}

ensure_bun_on_path() {
  if command -v bun >/dev/null 2>&1; then
    return 0
  fi
  local candidate seat_home home owner_home owner
  home="${HOME:-}"
  seat_home="$(homebase_seat_home 2>/dev/null || true)"
  owner_home=""
  if [[ -n "${ROOT:-}" ]]; then
    owner="$(stat -c '%U' "$ROOT" 2>/dev/null || true)"
    if [[ -n "$owner" && "$owner" != "root" ]]; then
      owner_home="$(getent passwd "$owner" 2>/dev/null | cut -d: -f6 || true)"
    fi
  fi
  for candidate in \
    /usr/local/bin/bun \
    /usr/bin/bun \
    /opt/homebrew/bin/bun \
    "${BUN_INSTALL:+$BUN_INSTALL/bin/bun}" \
    ${seat_home:+"$seat_home/.bun/bin/bun"} \
    ${owner_home:+"$owner_home/.bun/bin/bun"} \
    ${home:+"$home/.bun/bin/bun"}; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      export PATH="$(dirname "$candidate"):$PATH"
      if homebase_bin_seat_writable "$candidate"; then
        echo "    warning: bun is seat-writable ($(homebase_toolchain_note "$candidate")); manual sudo deploy already runs this binary" >&2
      fi
      return 0
    fi
  done
  return 1
}

ensure_node_on_path() {
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    return 0
  fi
  local seat_home candidate dir
  seat_home="$(homebase_seat_home 2>/dev/null || true)"
  for candidate in /usr/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]]; then
      export PATH="$(dirname "$candidate"):$PATH"
      break
    fi
  done
  if ! command -v node >/dev/null 2>&1 && [[ -n "$seat_home" ]]; then
    # nvm default, then the newest installed version.
    local nvm_node=""
    if [[ -x "$seat_home/.nvm/versions/node" ]]; then
      nvm_node="$(ls -1d "$seat_home/.nvm/versions/node"/v* 2>/dev/null | sort -V | tail -n1 || true)"
    fi
    for dir in \
      ${nvm_node:+"$nvm_node/bin"} \
      "$seat_home/.local/bin"; do
      if [[ -x "$dir/node" ]]; then
        export PATH="$dir:$PATH"
        if homebase_bin_seat_writable "$dir/node"; then
          echo "    warning: node is seat-writable ($(homebase_toolchain_note "$dir/node")); manual sudo deploy already runs this binary" >&2
        fi
        break
      fi
    done
  fi
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1
}

# Root-owned cache for a self-deploy clone. Avoids /root and the seat home.
prepare_self_deploy_build_cache() {
  [[ "$(id -u)" -eq 0 ]] || return 0
  case "${ROOT:-}" in
    /var/lib/homebased-self-deploy/*) ;;
    *) return 0 ;;
  esac
  local cache="/var/lib/homebased-self-deploy/cache"
  mkdir -p "$cache/bun" "$cache/npm"
  chown -R root:root "$cache"
  chmod 700 "$cache" "$cache/bun" "$cache/npm"
  export BUN_INSTALL_CACHE_DIR="$cache/bun"
  export npm_config_cache="$cache/npm"
  export HOMEBASE_SELF_DEPLOY_CACHE="$cache"
}
