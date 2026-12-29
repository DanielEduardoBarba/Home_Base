# Trusted toolchain for passwordless self-deploy.
# Manual password-backed deploys may still use the seat bun.
# Self-deploy runs only root-owned binaries under the self-deploy toolchain dir.
# shellcheck shell=bash

HOMEBASE_SECURE_PATH="/usr/sbin:/usr/bin:/sbin:/bin"

homebase_self_deploy_test_mode() {
  [[ "${HOMEBASE_SELF_DEPLOY_TEST:-}" == "1" ]]
}

homebase_self_deploy_root() {
  if homebase_self_deploy_test_mode && [[ -n "${HOMEBASE_SELF_DEPLOY_DIR:-}" ]]; then
    printf '%s\n' "$HOMEBASE_SELF_DEPLOY_DIR"
    return 0
  fi
  printf '%s\n' "/var/lib/homebased-self-deploy"
}

homebase_self_deploy_mode() {
  [[ "${HOMEBASE_SELF_DEPLOY:-}" == "1" ]] && return 0
  [[ "${HOMEBASE_DETACHED_DEPLOY:-}" == "1" && "${ROOT:-}" == /var/lib/homebased-self-deploy/* ]] && return 0
  case "${ROOT:-}" in
    /var/lib/homebased-self-deploy/*) return 0 ;;
  esac
  if homebase_self_deploy_test_mode; then
    case "${ROOT:-}" in
      "${HOMEBASE_SELF_DEPLOY_DIR:-/nonexistent}"/*) return 0 ;;
    esac
  fi
  return 1
}

homebase_valid_seat_name() {
  [[ "${1:-}" =~ ^[a-z_][a-z0-9_-]*$ && "$1" != "root" ]]
}

# Seat identity for a MANUAL deploy only. Self-deploy ignores caller env.
homebase_seat_user() {
  if homebase_self_deploy_mode; then
    return 1
  fi
  local u=""
  for u in "${HOMEBASE_SEAT_USER:-}" "${SUDO_USER:-}"; do
    if homebase_valid_seat_name "$u"; then
      printf '%s\n' "$u"
      return 0
    fi
  done
  if [[ -n "${ROOT:-}" ]]; then
    local owner
    owner="$(stat -c '%U' "$ROOT" 2>/dev/null || true)"
    if homebase_valid_seat_name "$owner"; then
      printf '%s\n' "$owner"
      return 0
    fi
  fi
  return 1
}

homebase_seat_home() {
  if homebase_self_deploy_mode; then
    return 1
  fi
  if [[ -n "${HOMEBASE_SEAT_HOME:-}" && "${HOMEBASE_SEAT_HOME}" == /* ]]; then
    printf '%s\n' "$HOMEBASE_SEAT_HOME"
    return 0
  fi
  local user home
  user="$(homebase_seat_user)" || return 1
  home="$(getent passwd "$user" 2>/dev/null | cut -d: -f6 || true)"
  [[ -n "$home" && "$home" == /* ]] || return 1
  printf '%s\n' "$home"
}

# Every component of the real path must be root-owned and not group/world-writable.
# Symlinks are resolved first; a symlink into a seat-writable path fails the walk.
homebase_root_trusted_path() {
  local input="$1" real part cur=""
  [[ "$input" == /* ]] || return 1
  real="$(realpath -e "$input" 2>/dev/null || true)"
  [[ -n "$real" && "$real" == /* ]] || return 1
  local IFS=/
  # shellcheck disable=SC2086
  set -- $real
  cur=""
  for part in "$@"; do
    [[ -n "$part" ]] || continue
    cur="$cur/$part"
    local uid mode
    uid="$(stat -c '%u' "$cur" 2>/dev/null || echo "")"
    mode="$(stat -c '%a' "$cur" 2>/dev/null || echo "")"
    [[ "$uid" == "0" ]] || return 1
    # Directory or file must not be group/world writable. Symlink mode is 777;
    # realpath already resolved links, so a remaining symlink is unexpected.
    if [[ -L "$cur" ]]; then
      return 1
    fi
    if [[ "$mode" =~ [2367]$ || "$mode" =~ [2367]. ]]; then
      # last octal digit group/other write: check with bitmask via stat %a
      :
    fi
    local perm
    perm="$(stat -c '%a' "$cur")"
    if (( (8#$perm & 8#022) != 0 )); then
      return 1
    fi
  done
  return 0
}

homebase_reject_bad_path_entry() {
  local entry="$1"
  [[ -n "$entry" ]] || return 0
  [[ "$entry" == /* ]] || return 1
  [[ -d "$entry" ]] || return 1
  [[ "$(basename "$entry")" == "bun" ]] && return 1
  homebase_root_trusted_path "$entry"
}

homebase_toolchain_dir() {
  printf '%s\n' "$(homebase_self_deploy_root)/toolchain"
}

homebase_recorded_hash() {
  local file="$1"
  [[ -f "$file" ]] || return 1
  tr -d '[:space:]' <"$file"
}

verify_trusted_toolchain() {
  local dir bun hashfile got
  dir="$(homebase_toolchain_dir)"
  bun="$dir/bun"
  hashfile="$dir/bun.sha256"
  if [[ ! -x "$bun" || ! -f "$hashfile" ]]; then
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  if ! homebase_root_trusted_path "$bun"; then
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  got="$(sha256sum "$bun" | awk '{print $1}')"
  if [[ "$got" != "$(homebase_recorded_hash "$hashfile")" ]]; then
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  if [[ -x "$dir/node" ]]; then
    homebase_root_trusted_path "$dir/node" || {
      echo "trusted toolchain missing — run one manual deploy to install it" >&2
      return 1
    }
  fi
  return 0
}

activate_trusted_toolchain() {
  local dir
  dir="$(homebase_toolchain_dir)"
  verify_trusted_toolchain || return 1
  export PATH="$dir:$HOMEBASE_SECURE_PATH"
  hash -r 2>/dev/null || true
  [[ "$(command -v bun)" == "$dir/bun" ]] || return 1
}

# Download the official bun binary for the version the seat bun reports, verify
# the release SHA-256, and install it root-owned. Does not execute a seat copy
# as the build toolchain.
install_trusted_toolchain() {
  [[ "$(id -u)" -eq 0 ]] || return 1
  local dir version asset sums zip expect got seat_bun seat_home arch
  dir="$(homebase_toolchain_dir)"
  mkdir -p "$dir"
  chown root:root "$(homebase_self_deploy_root)" "$dir"
  chmod 700 "$(homebase_self_deploy_root)"
  chmod 755 "$dir"

  arch="$(uname -m)"
  case "$arch" in
    x86_64) asset="bun-linux-x64.zip" ;;
    aarch64|arm64) asset="bun-linux-aarch64.zip" ;;
    *) echo "Error: unsupported arch $arch for trusted bun" >&2; return 1 ;;
  esac

  if homebase_self_deploy_test_mode && [[ -n "${HOMEBASE_BUN_ZIP:-}" && -n "${HOMEBASE_BUN_SHASUMS:-}" ]]; then
    zip="$HOMEBASE_BUN_ZIP"
    sums="$HOMEBASE_BUN_SHASUMS"
    version="test"
  else
    seat_home=""
    # Manual deploy may read the seat bun only to learn the version string.
    if [[ -n "${SUDO_USER:-}" ]] && homebase_valid_seat_name "$SUDO_USER"; then
      seat_home="$(getent passwd "$SUDO_USER" | cut -d: -f6 || true)"
    fi
    seat_bun=""
    for seat_bun in /usr/local/bin/bun /usr/bin/bun ${seat_home:+"$seat_home/.bun/bin/bun"}; do
      [[ -x "$seat_bun" && ! -d "$seat_bun" ]] && break
      seat_bun=""
    done
    [[ -n "$seat_bun" ]] || { echo "Error: cannot find bun to learn its version" >&2; return 1; }
    version="$("$seat_bun" --version | tr -d '[:space:]')"
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Error: unexpected bun version" >&2; return 1; }
    sums="$(mktemp)"
    zip="$(mktemp)"
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${version}/SHASUMS256.txt" -o "$sums"
    curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${version}/${asset}" -o "$zip"
  fi

  expect="$(awk -v asset="$asset" '$2 == asset || $2 == "*"asset { print $1 }' "$sums" | head -n1)"
  # SHASUMS lines are "hash  filename" or "hash *filename"
  if [[ -z "$expect" ]]; then
    expect="$(awk -v asset="$asset" '$2 ~ asset { print $1 }' "$sums" | head -n1)"
  fi
  got="$(sha256sum "$zip" | awk '{print $1}')"
  if [[ -z "$expect" || "$got" != "$expect" ]]; then
    echo "Error: bun release SHA-256 mismatch" >&2
    return 1
  fi
  local tmp
  tmp="$(mktemp -d)"
  unzip -qo "$zip" -d "$tmp"
  local extracted
  extracted="$(find "$tmp" -type f -name bun | head -n1)"
  [[ -n "$extracted" && ! -d "$extracted" ]] || { echo "Error: bun zip did not contain bun" >&2; return 1; }
  install -o root -g root -m 0755 "$extracted" "$dir/bun"
  sha256sum "$dir/bun" | awk '{print $1}' >"$dir/bun.sha256"
  chown root:root "$dir/bun.sha256"
  chmod 644 "$dir/bun.sha256"
  printf '%s\n' "$version" >"$dir/bun.version"
  chown root:root "$dir/bun.version"
  rm -rf "$tmp"
  if ! homebase_self_deploy_test_mode; then
    rm -f "$sums" "$zip"
  fi

  # Prefer an already root-trusted system node. Otherwise copy is refused:
  # self-deploy will use /usr/bin/node only when that path is root-trusted.
  if [[ -x /usr/bin/node ]] && homebase_root_trusted_path /usr/bin/node; then
    ln -sfn /usr/bin/node "$dir/node"
    # symlink is not acceptable for the trusted walk; copy instead
    rm -f "$dir/node"
    install -o root -g root -m 0755 /usr/bin/node "$dir/node"
  fi
  if [[ -x /usr/bin/npm ]] && homebase_root_trusted_path /usr/bin/npm; then
    install -o root -g root -m 0755 /usr/bin/npm "$dir/npm" 2>/dev/null || cp -a /usr/bin/npm "$dir/npm"
    chown -h root:root "$dir/npm" 2>/dev/null || true
  fi
  homebase_root_trusted_path "$dir/bun"
}

ensure_bun_on_path() {
  if homebase_self_deploy_mode; then
    activate_trusted_toolchain
    return $?
  fi
  if command -v bun >/dev/null 2>&1; then
    return 0
  fi
  local candidate seat_home
  seat_home="$(homebase_seat_home 2>/dev/null || true)"
  for candidate in \
    /usr/local/bin/bun \
    /usr/bin/bun \
    ${seat_home:+"$seat_home/.bun/bin/bun"}; do
    if [[ -n "$candidate" && -x "$candidate" && ! -d "$candidate" ]]; then
      export PATH="$(dirname "$candidate"):$PATH"
      return 0
    fi
  done
  return 1
}

ensure_node_on_path() {
  if homebase_self_deploy_mode; then
    local dir
    dir="$(homebase_toolchain_dir)"
    if [[ -x "$dir/node" ]] && homebase_root_trusted_path "$dir/node"; then
      export PATH="$dir:$HOMEBASE_SECURE_PATH"
    elif [[ -x /usr/bin/node ]] && homebase_root_trusted_path /usr/bin/node; then
      export PATH="$HOMEBASE_SECURE_PATH"
    else
      echo "trusted toolchain missing — run one manual deploy to install it" >&2
      return 1
    fi
    command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1
    return $?
  fi
  if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    return 0
  fi
  local seat_home dir nvm_node=""
  seat_home="$(homebase_seat_home 2>/dev/null || true)"
  for candidate in /usr/bin/node /usr/local/bin/node; do
    if [[ -x "$candidate" ]]; then
      export PATH="$(dirname "$candidate"):$PATH"
      break
    fi
  done
  if ! command -v node >/dev/null 2>&1 && [[ -n "$seat_home" && -d "$seat_home/.nvm/versions/node" ]]; then
    nvm_node="$(ls -1d "$seat_home/.nvm/versions/node"/v* 2>/dev/null | sort -V | tail -n1 || true)"
    if [[ -n "$nvm_node" && -x "$nvm_node/bin/node" ]]; then
      export PATH="$nvm_node/bin:$PATH"
    fi
  fi
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1
}

prepare_self_deploy_build_cache() {
  [[ "$(id -u)" -eq 0 ]] || return 0
  homebase_self_deploy_mode || return 0
  local cache
  cache="$(homebase_self_deploy_root)/cache"
  mkdir -p "$cache/bun" "$cache/npm"
  chown -R root:root "$cache"
  chmod 700 "$cache" "$cache/bun" "$cache/npm"
  export BUN_INSTALL_CACHE_DIR="$cache/bun"
  export npm_config_cache="$cache/npm"
}
