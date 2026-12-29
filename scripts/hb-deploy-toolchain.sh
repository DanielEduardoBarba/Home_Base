# Trusted toolchain for passwordless self-deploy.
# Manual password-backed deploys may still use the seat bun/node.
# Self-deploy runs only the pinned, root-owned toolchain.
# shellcheck shell=bash

HOMEBASE_SECURE_PATH="/usr/sbin:/usr/bin:/sbin:/bin"
HB_TOOLCHAIN_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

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
    owner="$(/usr/bin/stat -c '%U' "$ROOT" 2>/dev/null || true)"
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
  home="$(/usr/bin/getent passwd "$user" 2>/dev/null | /usr/bin/cut -d: -f6 || true)"
  [[ -n "$home" && "$home" == /* ]] || return 1
  printf '%s\n' "$home"
}

homebase_system_bindirs() {
  if homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_SYSTEM_DIRS:-}" ]]; then
    local IFS=:
    # shellcheck disable=SC2086
    set -- ${HB_TOOLCHAIN_SYSTEM_DIRS}
    local d
    for d in "$@"; do
      [[ "$d" == /* ]] && printf '%s\n' "$d"
    done
    return 0
  fi
  printf '%s\n' /usr/local/bin /usr/bin
}

# Regular file or real directory. The named path itself must not be a symlink.
homebase_regular_or_dir() {
  local path="$1"
  [[ -e "$path" && ! -L "$path" ]] || return 1
  [[ -f "$path" || -d "$path" ]]
}

# Every component of the real path must be root-owned and not group/world-writable.
homebase_root_trusted_path() {
  local input="$1" real part cur=""
  [[ "$input" == /* ]] || return 1
  [[ ! -L "$input" ]] || return 1
  homebase_regular_or_dir "$input" || return 1
  real="$(/usr/bin/realpath -e "$input" 2>/dev/null || true)"
  [[ -n "$real" && "$real" == /* && "$real" == "$input" ]] || return 1
  local IFS=/
  # shellcheck disable=SC2086
  set -- $real
  cur=""
  for part in "$@"; do
    [[ -n "$part" ]] || continue
    cur="$cur/$part"
    [[ ! -L "$cur" ]] || return 1
    local uid perm
    uid="$(/usr/bin/stat -c '%u' "$cur" 2>/dev/null || echo "")"
    perm="$(/usr/bin/stat -c '%a' "$cur" 2>/dev/null || echo "")"
    [[ "$uid" == "0" ]] || return 1
    [[ -n "$perm" ]] || return 1
    if (( (8#$perm & 8#022) != 0 )); then
      return 1
    fi
  done
  return 0
}

homebase_toolchain_dir() {
  printf '%s\n' "$(homebase_self_deploy_root)/toolchain"
}

homebase_lock_file() {
  if homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_LOCK:-}" ]]; then
    printf '%s\n' "$HB_TOOLCHAIN_LOCK"
    return 0
  fi
  printf '%s\n' "$HB_TOOLCHAIN_SCRIPT_DIR/hb-toolchain.lock"
}

homebase_lock_get() {
  local key="$1" file
  file="$(homebase_lock_file)"
  [[ -f "$file" && ! -L "$file" ]] || return 1
  /usr/bin/awk -F= -v key="$key" '$1 == key { print $2; exit }' "$file"
}

homebase_arch_key() {
  case "$(/usr/bin/uname -m)" in
    x86_64) printf '%s\n' X86_64 ;;
    aarch64|arm64) printf '%s\n' AARCH64 ;;
    *) return 1 ;;
  esac
}

homebase_hash_record_ok() {
  local file="$1" mode
  [[ -f "$file" && ! -L "$file" ]] || return 1
  [[ "$(/usr/bin/stat -c '%u' "$file")" == "0" ]] || return 1
  mode="$(/usr/bin/stat -c '%a' "$file")"
  [[ "$mode" == "600" || "$mode" == "644" ]] || return 1
  homebase_root_trusted_path "$file"
}

homebase_recorded_hash() {
  local file="$1"
  homebase_hash_record_ok "$file" || return 1
  /usr/bin/tr -d '[:space:]' <"$file"
}

homebase_sha256() {
  /usr/bin/sha256sum "$1" | /usr/bin/awk '{print $1}'
}

# Node tree: real dirs, root-owned, not group/world-writable.
# Internal symlinks are allowed only when the target stays inside the tree.
homebase_root_trusted_tree() {
  local root="$1" real entry target uid perm
  [[ -d "$root" && ! -L "$root" ]] || return 1
  homebase_root_trusted_path "$root" || return 1
  real="$(/usr/bin/realpath -e "$root")"
  while IFS= read -r -d '' entry; do
    uid="$(/usr/bin/stat -c '%u' "$entry" 2>/dev/null || echo "")"
    [[ "$uid" == "0" ]] || return 1
    if [[ -L "$entry" ]]; then
      target="$(/usr/bin/realpath -e "$entry" 2>/dev/null || true)"
      [[ -n "$target" ]] || return 1
      case "$target" in
        "$real"|"$real"/*) ;;
        *) return 1 ;;
      esac
      continue
    fi
    perm="$(/usr/bin/stat -c '%a' "$entry" 2>/dev/null || echo "")"
    [[ -n "$perm" ]] || return 1
    if (( (8#$perm & 8#022) != 0 )); then
      return 1
    fi
  done < <(/usr/bin/find "$root" -print0)
}

homebase_tree_hash() {
  local root="$1"
  (
    cd "$root" || exit 1
    /usr/bin/find . -printf '%y %p %l\n' | /usr/bin/sort
    /usr/bin/find . -type f -print0 | /usr/bin/sort -z | /usr/bin/xargs -0 /usr/bin/sha256sum
  ) | /usr/bin/sha256sum | /usr/bin/awk '{print $1}'
}

homebase_node_root() {
  local dir version
  dir="$(homebase_toolchain_dir)"
  version="$(homebase_lock_get NODE_VERSION)" || return 1
  printf '%s\n' "$dir/node-${version}"
}

verify_trusted_toolchain() {
  local saved_path="$PATH"
  PATH="$HOMEBASE_SECURE_PATH"
  export PATH
  local dir bun node npm npx node_root got
  dir="$(homebase_toolchain_dir)"
  bun="$dir/bun"
  node="$dir/node"
  npm="$dir/npm"
  npx="$dir/npx"
  node_root="$(homebase_node_root)" || {
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  }
  if [[ ! -f "$bun" || -L "$bun" || ! -x "$bun" ]]; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  if ! homebase_root_trusted_path "$bun"; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  got="$(homebase_sha256 "$bun")"
  if [[ "$got" != "$(homebase_recorded_hash "$dir/bun.sha256")" ]]; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  if [[ ! -f "$node" || -L "$node" || ! -x "$node" || ! -f "$npm" || -L "$npm" || ! -f "$npx" || -L "$npx" ]]; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  if ! homebase_root_trusted_path "$node" || ! homebase_root_trusted_path "$npm" || ! homebase_root_trusted_path "$npx"; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  if ! homebase_root_trusted_tree "$node_root"; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  got="$(homebase_sha256 "$node")"
  if [[ "$got" != "$(homebase_recorded_hash "$dir/node.sha256")" ]]; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  got="$(homebase_tree_hash "$node_root")"
  if [[ "$got" != "$(homebase_recorded_hash "$dir/node.tree.sha256")" ]]; then
    PATH="$saved_path"
    echo "trusted toolchain missing — run one manual deploy to install it" >&2
    return 1
  fi
  PATH="$saved_path"
  return 0
}

activate_trusted_toolchain() {
  local dir
  dir="$(homebase_toolchain_dir)"
  verify_trusted_toolchain || return 1
  export PATH="$dir:$HOMEBASE_SECURE_PATH"
  hash -r 2>/dev/null || true
  [[ "$(command -v bun)" == "$dir/bun" ]] || return 1
  [[ "$(command -v node)" == "$dir/node" ]] || return 1
  [[ "$(command -v npm)" == "$dir/npm" ]] || return 1
}

homebase_fetch() {
  local url="$1" dest="$2"
  /usr/bin/curl -fsSL "$url" -o "$dest"
}

homebase_shasum_for() {
  local sums="$1" asset="$2"
  /usr/bin/awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1; exit }' "$sums"
}

homebase_write_hash() {
  local dest="$1" value="$2"
  printf '%s\n' "$value" >"$dest"
  /bin/chown root:root "$dest"
  /bin/chmod 644 "$dest"
}

# Download pinned bun and Node, verify the repo pin, cross-check SHASUMS,
# and install both root-owned. Never executes a seat or existing bun/node.
install_trusted_toolchain() {
  [[ "$(/usr/bin/id -u)" -eq 0 ]] || return 1
  local saved_path="$PATH"
  PATH="$HOMEBASE_SECURE_PATH"
  export PATH
  local dir arch bun_ver node_ver bun_asset node_asset bun_pin node_pin
  local bun_url node_url bun_sums_url node_sums_url
  local work bun_zip node_tar bun_sums node_sums got cross
  dir="$(homebase_toolchain_dir)"
  /bin/mkdir -p "$dir"
  /bin/chown root:root "$(homebase_self_deploy_root)" "$dir"
  /bin/chmod 700 "$(homebase_self_deploy_root)"
  /bin/chmod 755 "$dir"

  arch="$(homebase_arch_key)" || { echo "Error: unsupported arch for trusted toolchain" >&2; PATH="$saved_path"; return 1; }
  bun_ver="$(homebase_lock_get BUN_VERSION)"
  node_ver="$(homebase_lock_get NODE_VERSION)"
  bun_pin="$(homebase_lock_get "BUN_SHA256_${arch}")"
  node_pin="$(homebase_lock_get "NODE_SHA256_${arch}")"
  [[ "$bun_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$node_ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    echo "Error: toolchain lock is missing pinned versions" >&2
    PATH="$saved_path"
    return 1
  }
  [[ "$bun_pin" =~ ^[0-9a-f]{64}$ && "$node_pin" =~ ^[0-9a-f]{64}$ ]] || {
    echo "Error: toolchain lock is missing pinned hashes" >&2
    PATH="$saved_path"
    return 1
  }

  case "$arch" in
    X86_64) bun_asset="bun-linux-x64.zip"; node_asset="node-v${node_ver}-linux-x64.tar.xz" ;;
    AARCH64) bun_asset="bun-linux-aarch64.zip"; node_asset="node-v${node_ver}-linux-arm64.tar.xz" ;;
  esac
  bun_url="https://github.com/oven-sh/bun/releases/download/bun-v${bun_ver}/${bun_asset}"
  bun_sums_url="https://github.com/oven-sh/bun/releases/download/bun-v${bun_ver}/SHASUMS256.txt"
  node_url="https://nodejs.org/dist/v${node_ver}/${node_asset}"
  node_sums_url="https://nodejs.org/dist/v${node_ver}/SHASUMS256.txt"

  work="$(/bin/mktemp -d)"
  bun_zip="$work/$bun_asset"
  node_tar="$work/$node_asset"
  bun_sums="$work/bun-SHASUMS256.txt"
  node_sums="$work/node-SHASUMS256.txt"

  if homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_BUN_ZIP:-}" && -n "${HB_TOOLCHAIN_NODE_TAR:-}" ]]; then
    /bin/cp "$HB_TOOLCHAIN_BUN_ZIP" "$bun_zip"
    /bin/cp "$HB_TOOLCHAIN_NODE_TAR" "$node_tar"
    /bin/cp "${HB_TOOLCHAIN_BUN_SHASUMS:?}" "$bun_sums"
    /bin/cp "${HB_TOOLCHAIN_NODE_SHASUMS:?}" "$node_sums"
  else
    homebase_fetch "$bun_url" "$bun_zip" || { echo "Error: bun download failed" >&2; /bin/rm -rf "$work"; PATH="$saved_path"; return 1; }
    homebase_fetch "$bun_sums_url" "$bun_sums" || { echo "Error: bun SHASUMS download failed" >&2; /bin/rm -rf "$work"; PATH="$saved_path"; return 1; }
    homebase_fetch "$node_url" "$node_tar" || { echo "Error: node download failed" >&2; /bin/rm -rf "$work"; PATH="$saved_path"; return 1; }
    homebase_fetch "$node_sums_url" "$node_sums" || { echo "Error: node SHASUMS download failed" >&2; /bin/rm -rf "$work"; PATH="$saved_path"; return 1; }
  fi

  got="$(homebase_sha256 "$bun_zip")"
  if [[ "$got" != "$bun_pin" ]]; then
    echo "Error: bun download does not match the pinned SHA-256" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  fi
  cross="$(homebase_shasum_for "$bun_sums" "$bun_asset")"
  if [[ -n "$cross" && "$cross" != "$bun_pin" ]]; then
    echo "Error: bun SHASUMS does not match the pinned SHA-256" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  fi
  got="$(homebase_sha256 "$node_tar")"
  if [[ "$got" != "$node_pin" ]]; then
    echo "Error: node download does not match the pinned SHA-256" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  fi
  cross="$(homebase_shasum_for "$node_sums" "$node_asset")"
  if [[ -n "$cross" && "$cross" != "$node_pin" ]]; then
    echo "Error: node SHASUMS does not match the pinned SHA-256" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  fi

  /bin/rm -rf "$work/bun-extract" "$dir/node-${node_ver}"
  /bin/mkdir -p "$work/bun-extract"
  /usr/bin/unzip -qo "$bun_zip" -d "$work/bun-extract"
  local extracted
  extracted="$(/usr/bin/find "$work/bun-extract" -type f -name bun | /usr/bin/head -n1)"
  [[ -n "$extracted" && -f "$extracted" && ! -L "$extracted" ]] || {
    echo "Error: bun zip did not contain a regular bun binary" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  }
  /usr/bin/install -o root -g root -m 0755 "$extracted" "$dir/bun"
  homebase_write_hash "$dir/bun.sha256" "$(homebase_sha256 "$dir/bun")"

  /bin/mkdir -p "$dir"
  /usr/bin/tar -xJf "$node_tar" -C "$work"
  local unpacked
  unpacked="$(/usr/bin/find "$work" -mindepth 1 -maxdepth 1 -type d -name 'node-v*' | /usr/bin/head -n1)"
  [[ -n "$unpacked" && -d "$unpacked" && ! -L "$unpacked" ]] || {
    echo "Error: node tarball did not contain a node directory" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  }
  /bin/mv "$unpacked" "$dir/node-${node_ver}"
  /bin/chown -R root:root "$dir/node-${node_ver}"
  /bin/chmod -R go-w "$dir/node-${node_ver}"
  [[ -f "$dir/node-${node_ver}/bin/node" && ! -L "$dir/node-${node_ver}/bin/node" ]] || {
    echo "Error: node tree is missing a regular node binary" >&2
    /bin/rm -rf "$work"
    PATH="$saved_path"
    return 1
  }
  /usr/bin/install -o root -g root -m 0755 "$dir/node-${node_ver}/bin/node" "$dir/node"
  # npm/npx in the official tree are symlinks to JS. Expose regular wrappers.
  /bin/cat >"$dir/npm" <<EOF
#!/bin/sh
exec "$dir/node" "$dir/node-${node_ver}/lib/node_modules/npm/bin/npm-cli.js" "\$@"
EOF
  /bin/cat >"$dir/npx" <<EOF
#!/bin/sh
exec "$dir/node" "$dir/node-${node_ver}/lib/node_modules/npm/bin/npx-cli.js" "\$@"
EOF
  /bin/chown root:root "$dir/npm" "$dir/npx"
  /bin/chmod 755 "$dir/npm" "$dir/npx"
  homebase_write_hash "$dir/node.sha256" "$(homebase_sha256 "$dir/node")"
  homebase_write_hash "$dir/node.tree.sha256" "$(homebase_tree_hash "$dir/node-${node_ver}")"
  /bin/rm -rf "$work"
  PATH="$saved_path"
  verify_trusted_toolchain
}

ensure_bun_on_path() {
  if homebase_self_deploy_mode; then
    activate_trusted_toolchain
    return $?
  fi
  if ! { homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_SYSTEM_DIRS:-}" ]]; } && command -v bun >/dev/null 2>&1; then
    return 0
  fi
  local candidate seat_home dir
  seat_home="$(homebase_seat_home 2>/dev/null || true)"
  while IFS= read -r dir; do
    candidate="$dir/bun"
    if [[ -f "$candidate" && ! -L "$candidate" && -x "$candidate" ]]; then
      export PATH="$dir:$PATH"
      return 0
    fi
  done < <(homebase_system_bindirs)
  candidate="${seat_home:+$seat_home/.bun/bin/bun}"
  if [[ -n "$candidate" && -f "$candidate" && ! -L "$candidate" && -x "$candidate" ]]; then
    export PATH="$(dirname "$candidate"):$PATH"
    return 0
  fi
  return 1
}

ensure_node_on_path() {
  if homebase_self_deploy_mode; then
    activate_trusted_toolchain || {
      echo "trusted toolchain missing — run one manual deploy to install it" >&2
      return 1
    }
    command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1
    return $?
  fi
  if ! { homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_SYSTEM_DIRS:-}" ]]; } && command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
    return 0
  fi
  local seat_home dir nvm_node="" candidate
  while IFS= read -r dir; do
    candidate="$dir/node"
    if [[ -x "$candidate" ]]; then
      export PATH="$dir:$PATH"
      break
    fi
  done < <(homebase_system_bindirs)
  seat_home="$(homebase_seat_home 2>/dev/null || true)"
  if ! command -v node >/dev/null 2>&1 && [[ -n "$seat_home" && -d "$seat_home/.nvm/versions/node" ]]; then
    nvm_node="$(/bin/ls -1d "$seat_home/.nvm/versions/node"/v* 2>/dev/null | /usr/bin/sort -V | /usr/bin/tail -n1 || true)"
    if [[ -n "$nvm_node" && -x "$nvm_node/bin/node" ]]; then
      export PATH="$nvm_node/bin:$PATH"
    fi
  fi
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1
}

prepare_self_deploy_build_cache() {
  [[ "$(/usr/bin/id -u)" -eq 0 ]] || return 0
  homebase_self_deploy_mode || return 0
  local cache
  cache="$(homebase_self_deploy_root)/cache"
  /bin/mkdir -p "$cache/bun" "$cache/npm"
  /bin/chown -R root:root "$cache"
  /bin/chmod 700 "$cache" "$cache/bun" "$cache/npm"
  export BUN_INSTALL_CACHE_DIR="$cache/bun"
  export npm_config_cache="$cache/npm"
}
