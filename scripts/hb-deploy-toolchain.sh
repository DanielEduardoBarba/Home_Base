# Trusted toolchain for passwordless self-deploy.
# Manual password-backed deploys install and then use the pinned toolchain.
# Self-deploy runs only that root-owned toolchain.
# Host tools required at install: /usr/bin/tar, gzip (/bin/gzip or /usr/bin/gzip),
# /usr/bin/curl, /usr/bin/sha256sum, and /usr/bin/unzip or /usr/bin/python3.
# xz is not required. Node archives are official .tar.gz builds.
# shellcheck shell=bash

HOMEBASE_SECURE_PATH="/usr/sbin:/usr/bin:/sbin:/bin"
HB_TOOLCHAIN_SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HB_TOOLCHAIN_VERIFY_DIR=""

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

homebase_regular_or_dir() {
  local path="$1"
  [[ -e "$path" && ! -L "$path" ]] || return 1
  [[ -f "$path" || -d "$path" ]]
}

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
  if [[ -n "${HB_TOOLCHAIN_VERIFY_DIR:-}" ]]; then
    printf '%s\n' "$HB_TOOLCHAIN_VERIFY_DIR"
    return 0
  fi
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

homebase_machine() {
  if homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_ARCH:-}" ]]; then
    printf '%s\n' "$HB_TOOLCHAIN_ARCH"
    return 0
  fi
  /usr/bin/uname -m
}

homebase_arch_key() {
  case "$(homebase_machine)" in
    x86_64) printf '%s\n' X86_64 ;;
    aarch64|arm64) printf '%s\n' AARCH64 ;;
    *) return 1 ;;
  esac
}

homebase_toolchain_assets() {
  local arch bun_ver node_ver
  arch="$(homebase_arch_key)" || return 1
  bun_ver="$(homebase_lock_get BUN_VERSION)"
  node_ver="$(homebase_lock_get NODE_VERSION)"
  case "$arch" in
    X86_64) printf 'bun-linux-x64.zip node-v%s-linux-x64.tar.gz\n' "$node_ver" ;;
    AARCH64) printf 'bun-linux-aarch64.zip node-v%s-linux-arm64.tar.gz\n' "$node_ver" ;;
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

homebase_gzip_bin() {
  if [[ -x /bin/gzip ]]; then
    printf '%s\n' /bin/gzip
  elif [[ -x /usr/bin/gzip ]]; then
    printf '%s\n' /usr/bin/gzip
  else
    return 1
  fi
}

homebase_require_install_tools() {
  local missing=0 gzip_bin
  for tool in /usr/bin/tar /usr/bin/curl /usr/bin/sha256sum /usr/bin/find /usr/bin/awk /bin/chmod /bin/chown /bin/mkdir /bin/mv /bin/rm; do
    if [[ ! -x "$tool" ]]; then
      echo "Error: required tool missing: $tool" >&2
      missing=1
    fi
  done
  gzip_bin="$(homebase_gzip_bin || true)"
  if [[ -z "$gzip_bin" ]]; then
    echo "Error: required tool missing: gzip (/bin/gzip or /usr/bin/gzip)" >&2
    missing=1
  fi
  if [[ ! -x /usr/bin/unzip && ! -x /usr/bin/python3 ]]; then
    echo "Error: required tool missing: /usr/bin/unzip or /usr/bin/python3" >&2
    missing=1
  fi
  [[ "$missing" -eq 0 ]]
}

# One find pass for owner/mode, plus symlink targets that must stay inside the tree.
homebase_root_trusted_tree() {
  local root="$1" real line uid perm kind target
  [[ -d "$root" && ! -L "$root" ]] || return 1
  homebase_root_trusted_path "$root" || return 1
  real="$(/usr/bin/realpath -e "$root")"
  while IFS= read -r line; do
    uid="${line%% *}"
    line="${line#* }"
    perm="${line%% *}"
    line="${line#* }"
    kind="${line%% *}"
    [[ "$uid" == "0" ]] || return 1
    if [[ "$kind" == "l" ]]; then
      target="$(/usr/bin/realpath -e "${line#* }" 2>/dev/null || true)"
      # %p is the path; re-parse below if needed
      :
    fi
    if [[ "$kind" != "l" ]]; then
      if (( (8#$perm & 8#022) != 0 )); then
        return 1
      fi
    fi
  done < <(/usr/bin/find "$root" -printf '%U %m %y %p\n')
  while IFS= read -r -d '' target; do
    local resolved
    resolved="$(/usr/bin/realpath -e "$target" 2>/dev/null || true)"
    [[ -n "$resolved" ]] || return 1
    case "$resolved" in
      "$real"|"$real"/*) ;;
      *) return 1 ;;
    esac
  done < <(/usr/bin/find "$root" -type l -print0)
}

# Sorted path + mode + uid + content hash. Recorded at install, recomputed at verify.
homebase_tree_manifest() {
  local root="$1"
  (
    cd "$root" || exit 1
    /usr/bin/find . -printf '%P %m %u %y\n' | /usr/bin/sort
    /usr/bin/find . -type f -print0 | /usr/bin/sort -z | /usr/bin/xargs -0 /usr/bin/sha256sum
  ) | /usr/bin/sha256sum | /usr/bin/awk '{print $1}'
}

homebase_node_root() {
  local dir version
  dir="$(homebase_toolchain_dir)"
  version="$(homebase_lock_get NODE_VERSION)" || return 1
  printf '%s\n' "$dir/node-${version}"
}

homebase_verify_fail() {
  echo "trusted toolchain missing — run Deploy in the Home Base web GUI or ./build.sh --deploy and enter the sudo password" >&2
  return 1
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
  node_root="$(homebase_node_root)" || { PATH="$saved_path"; homebase_verify_fail; return 1; }
  local bin
  for bin in "$bun" "$node" "$npm" "$npx"; do
    if [[ ! -f "$bin" || -L "$bin" || ! -x "$bin" ]] || ! homebase_root_trusted_path "$bin"; then
      PATH="$saved_path"
      homebase_verify_fail
      return 1
    fi
  done
  got="$(homebase_sha256 "$bun")"
  [[ "$got" == "$(homebase_recorded_hash "$dir/bun.sha256")" ]] || { PATH="$saved_path"; homebase_verify_fail; return 1; }
  got="$(homebase_sha256 "$node")"
  [[ "$got" == "$(homebase_recorded_hash "$dir/node.sha256")" ]] || { PATH="$saved_path"; homebase_verify_fail; return 1; }
  got="$(homebase_sha256 "$npm")"
  [[ "$got" == "$(homebase_recorded_hash "$dir/npm.sha256")" ]] || { PATH="$saved_path"; homebase_verify_fail; return 1; }
  got="$(homebase_sha256 "$npx")"
  [[ "$got" == "$(homebase_recorded_hash "$dir/npx.sha256")" ]] || { PATH="$saved_path"; homebase_verify_fail; return 1; }
  homebase_root_trusted_tree "$node_root" || { PATH="$saved_path"; homebase_verify_fail; return 1; }
  got="$(homebase_tree_manifest "$node_root")"
  [[ "$got" == "$(homebase_recorded_hash "$dir/node.tree.sha256")" ]] || { PATH="$saved_path"; homebase_verify_fail; return 1; }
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

# Non-root deploys verify as root, then put the toolchain on PATH.
# The seat user does not read the gate directory to perform the check.
activate_trusted_toolchain_for_manual_deploy() {
  local script dir
  script="$HB_TOOLCHAIN_SCRIPT_DIR/hb-deploy-toolchain.sh"
  dir="$(homebase_toolchain_dir)"
  if [[ "$(/usr/bin/id -u)" -eq 0 ]]; then
    activate_trusted_toolchain
    return $?
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    echo "Error: sudo is required to verify the trusted toolchain" >&2
    return 1
  fi
  local -a pass=(
    "HOMEBASE_SELF_DEPLOY_TEST=${HOMEBASE_SELF_DEPLOY_TEST:-}"
    "HOMEBASE_SELF_DEPLOY_DIR=${HOMEBASE_SELF_DEPLOY_DIR:-}"
    "HB_TOOLCHAIN_LOCK=${HB_TOOLCHAIN_LOCK:-}"
  )
  sudo -n /usr/bin/env "${pass[@]}" /bin/bash -c "source $(printf '%q' "$script") && verify_trusted_toolchain" || return 1
  # Verification ran as root against the 0700 directory. Open traverse only,
  # so this deploy can execute the root-owned binaries and still cannot list
  # the directory or read 0600 files beside the toolchain.
  sudo -n /bin/chmod 711 "$(homebase_self_deploy_root)" || return 1
  export PATH="$dir:$HOMEBASE_SECURE_PATH"
  hash -r 2>/dev/null || true
  [[ -x "$dir/bun" && -x "$dir/node" && -x "$dir/npm" ]] || return 1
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

homebase_extract_zip() {
  local zip="$1" dest="$2"
  if [[ -x /usr/bin/unzip ]]; then
    /usr/bin/unzip -qo "$zip" -d "$dest"
    return $?
  fi
  /usr/bin/python3 - "$zip" "$dest" <<'PY'
import sys, zipfile
zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])
PY
}

homebase_write_wrapper() {
  local dest="$1" body="$2"
  /bin/cat >"$dest" <<EOF
#!/bin/sh
unset NODE_OPTIONS NODE_PATH
for _hb_npm in \$(/usr/bin/env | /usr/bin/awk -F= '/^npm_config_/ { print \$1 }'); do
  unset "\$_hb_npm"
done
$body
EOF
  /bin/chown root:root "$dest"
  /bin/chmod 755 "$dest"
}

# Download pinned bun and Node into a staging dir, verify, then swap.
# A failure leaves the previous toolchain in place.
install_trusted_toolchain() {
  [[ "$(/usr/bin/id -u)" -eq 0 ]] || return 1
  local saved_path="$PATH"
  PATH="$HOMEBASE_SECURE_PATH"
  export PATH
  homebase_require_install_tools || { PATH="$saved_path"; return 1; }

  local root dir staging arch bun_ver node_ver bun_asset node_asset bun_pin node_pin
  local bun_url node_url bun_sums_url node_sums_url assets
  local work bun_zip node_tar bun_sums node_sums got cross gzip_bin
  root="$(homebase_self_deploy_root)"
  dir="$root/toolchain"
  /bin/mkdir -p "$root"
  /bin/chown root:root "$root"
  # 0711: root can list. Other users can traverse to the toolchain but cannot
  # list the directory or read 0600 files stored beside it.
  /bin/chmod 711 "$root"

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
  assets="$(homebase_toolchain_assets)"
  bun_asset="${assets%% *}"
  node_asset="${assets##* }"
  bun_url="https://github.com/oven-sh/bun/releases/download/bun-v${bun_ver}/${bun_asset}"
  bun_sums_url="https://github.com/oven-sh/bun/releases/download/bun-v${bun_ver}/SHASUMS256.txt"
  node_url="https://nodejs.org/dist/v${node_ver}/${node_asset}"
  node_sums_url="https://nodejs.org/dist/v${node_ver}/SHASUMS256.txt"

  staging="$(/bin/mktemp -d "$root/toolchain.staging.XXXXXX")"
  /bin/chown root:root "$staging"
  /bin/chmod 755 "$staging"
  work="$staging/work"
  /bin/mkdir -p "$work"
  bun_zip="$work/$bun_asset"
  node_tar="$work/$node_asset"
  bun_sums="$work/bun-SHASUMS256.txt"
  node_sums="$work/node-SHASUMS256.txt"

  homebase_install_fail() {
    /bin/rm -rf "$staging"
    PATH="$saved_path"
    return 1
  }

  if homebase_self_deploy_test_mode && [[ -n "${HB_TOOLCHAIN_BUN_ZIP:-}" && -n "${HB_TOOLCHAIN_NODE_TAR:-}" ]]; then
    /bin/cp "$HB_TOOLCHAIN_BUN_ZIP" "$bun_zip"
    /bin/cp "$HB_TOOLCHAIN_NODE_TAR" "$node_tar"
    /bin/cp "${HB_TOOLCHAIN_BUN_SHASUMS:?}" "$bun_sums"
    /bin/cp "${HB_TOOLCHAIN_NODE_SHASUMS:?}" "$node_sums"
  else
    homebase_fetch "$bun_url" "$bun_zip" || { echo "Error: bun download failed" >&2; homebase_install_fail; return 1; }
    homebase_fetch "$bun_sums_url" "$bun_sums" || { echo "Error: bun SHASUMS download failed" >&2; homebase_install_fail; return 1; }
    homebase_fetch "$node_url" "$node_tar" || { echo "Error: node download failed" >&2; homebase_install_fail; return 1; }
    homebase_fetch "$node_sums_url" "$node_sums" || { echo "Error: node SHASUMS download failed" >&2; homebase_install_fail; return 1; }
  fi

  got="$(homebase_sha256 "$bun_zip")"
  if [[ "$got" != "$bun_pin" ]]; then
    echo "Error: bun download does not match the pinned SHA-256" >&2
    homebase_install_fail
    return 1
  fi
  cross="$(homebase_shasum_for "$bun_sums" "$bun_asset")"
  if [[ -z "$cross" ]]; then
    echo "Error: bun SHASUMS is missing $bun_asset" >&2
    homebase_install_fail
    return 1
  fi
  if [[ "$cross" != "$bun_pin" ]]; then
    echo "Error: bun SHASUMS does not match the pinned SHA-256" >&2
    homebase_install_fail
    return 1
  fi
  got="$(homebase_sha256 "$node_tar")"
  if [[ "$got" != "$node_pin" ]]; then
    echo "Error: node download does not match the pinned SHA-256" >&2
    homebase_install_fail
    return 1
  fi
  cross="$(homebase_shasum_for "$node_sums" "$node_asset")"
  if [[ -z "$cross" ]]; then
    echo "Error: node SHASUMS is missing $node_asset" >&2
    homebase_install_fail
    return 1
  fi
  if [[ "$cross" != "$node_pin" ]]; then
    echo "Error: node SHASUMS does not match the pinned SHA-256" >&2
    homebase_install_fail
    return 1
  fi

  /bin/mkdir -p "$work/bun-extract"
  homebase_extract_zip "$bun_zip" "$work/bun-extract" || { echo "Error: bun zip extract failed" >&2; homebase_install_fail; return 1; }
  local extracted
  extracted="$(/usr/bin/find "$work/bun-extract" -type f -name bun | /usr/bin/head -n1)"
  [[ -n "$extracted" && -f "$extracted" && ! -L "$extracted" ]] || {
    echo "Error: bun zip did not contain a regular bun binary" >&2
    homebase_install_fail
    return 1
  }
  /usr/bin/install -o root -g root -m 0755 "$extracted" "$staging/bun"

  gzip_bin="$(homebase_gzip_bin)"
  /usr/bin/tar -xzf "$node_tar" -C "$work" || { echo "Error: node tar extract failed" >&2; homebase_install_fail; return 1; }
  local unpacked
  unpacked="$(/usr/bin/find "$work" -mindepth 1 -maxdepth 1 -type d -name 'node-v*' | /usr/bin/head -n1)"
  [[ -n "$unpacked" && -d "$unpacked" && ! -L "$unpacked" ]] || {
    echo "Error: node tarball did not contain a node directory" >&2
    homebase_install_fail
    return 1
  }
  /bin/mv "$unpacked" "$staging/node-${node_ver}"
  /bin/chown -R root:root "$staging/node-${node_ver}"
  /bin/chmod -R go-w "$staging/node-${node_ver}"
  [[ -f "$staging/node-${node_ver}/bin/node" && ! -L "$staging/node-${node_ver}/bin/node" ]] || {
    echo "Error: node tree is missing a regular node binary" >&2
    homebase_install_fail
    return 1
  }

  homebase_write_wrapper "$staging/node" "here=\"\$(CDPATH= cd -- \"\$(dirname \"\$0\")\" && pwd)\"
exec /usr/bin/env -i PATH=\"\$here:$HOMEBASE_SECURE_PATH\" HOME=\"\${HOME:-/root}\" \"\$here/node-${node_ver}/bin/node\" \"\$@\""
  homebase_write_wrapper "$staging/npm" "here=\"\$(CDPATH= cd -- \"\$(dirname \"\$0\")\" && pwd)\"
exec /usr/bin/env -i PATH=\"\$here:$HOMEBASE_SECURE_PATH\" HOME=\"\${HOME:-/root}\" \"\$here/node-${node_ver}/bin/node\" \"\$here/node-${node_ver}/lib/node_modules/npm/bin/npm-cli.js\" \"\$@\""
  homebase_write_wrapper "$staging/npx" "here=\"\$(CDPATH= cd -- \"\$(dirname \"\$0\")\" && pwd)\"
exec /usr/bin/env -i PATH=\"\$here:$HOMEBASE_SECURE_PATH\" HOME=\"\${HOME:-/root}\" \"\$here/node-${node_ver}/bin/node\" \"\$here/node-${node_ver}/lib/node_modules/npm/bin/npx-cli.js\" \"\$@\""

  /bin/rm -rf "$work"
  homebase_write_hash "$staging/bun.sha256" "$(homebase_sha256 "$staging/bun")"
  homebase_write_hash "$staging/node.sha256" "$(homebase_sha256 "$staging/node")"
  homebase_write_hash "$staging/npm.sha256" "$(homebase_sha256 "$staging/npm")"
  homebase_write_hash "$staging/npx.sha256" "$(homebase_sha256 "$staging/npx")"
  homebase_write_hash "$staging/node.tree.sha256" "$(homebase_tree_manifest "$staging/node-${node_ver}")"

  HB_TOOLCHAIN_VERIFY_DIR="$staging" verify_trusted_toolchain || {
    echo "Error: staged toolchain failed verification" >&2
    homebase_install_fail
    return 1
  }

  local prev="$root/toolchain.prev"
  /bin/rm -rf "$prev"
  if [[ -d "$dir" && ! -L "$dir" ]]; then
    /bin/mv "$dir" "$prev" || { homebase_install_fail; return 1; }
  fi
  if ! /bin/mv "$staging" "$dir"; then
    [[ -d "$prev" ]] && /bin/mv "$prev" "$dir"
    homebase_install_fail
    return 1
  fi
  /bin/rm -rf "$prev"
  PATH="$saved_path"
  verify_trusted_toolchain
}

# Manual deploy only. Self-deploy must never install the toolchain.
# A non-root deploy elevates through the existing sudo session.
install_trusted_toolchain_for_manual_deploy() {
  if homebase_self_deploy_mode; then
    echo "Error: self-deploy does not install the trusted toolchain" >&2
    return 1
  fi
  local script="$HB_TOOLCHAIN_SCRIPT_DIR/hb-deploy-toolchain.sh"
  if [[ "$(/usr/bin/id -u)" -eq 0 ]]; then
    install_trusted_toolchain && verify_trusted_toolchain
    return $?
  fi
  if ! command -v sudo >/dev/null 2>&1; then
    echo "Error: sudo is required to install the trusted toolchain" >&2
    return 1
  fi
  # Reuse the deploy sudo timestamp. Do not fall back to seat-writable tools.
  sudo -n /bin/bash -c "source $(printf '%q' "$script") && install_trusted_toolchain && verify_trusted_toolchain"
}

# Detached deploy started inside homebased.
# Passwordless self-deploy only verifies. A password-backed GUI/chat deploy
# installs the pinned toolchain with the unlocked sudo session first.
homebase_prepare_detached_toolchain() {
  if homebase_self_deploy_mode; then
    ensure_bun_on_path && ensure_node_on_path
    return $?
  fi
  install_trusted_toolchain_for_manual_deploy || return 1
  activate_trusted_toolchain_for_manual_deploy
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
      echo "trusted toolchain missing — run Deploy in the Home Base web GUI or ./build.sh --deploy and enter the sudo password" >&2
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
