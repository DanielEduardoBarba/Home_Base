#!/usr/bin/env bash
set -euo pipefail
export PATH="/home/daniel/.bun/bin:/home/daniel/.local/bin:/usr/local/bin:/usr/bin:$PATH"
BUN="$(command -v bun)"
[[ -n "$BUN" ]] || BUN=/home/daniel/.bun/bin/bun
[[ -x "$BUN" ]] || { echo "bun not found" >&2; exit 127; }
PROD_RT=/var/lib/homebased/.runtime
setfacl -m m::rx -m u:daniel:rx "$PROD_RT" 2>/dev/null || true
setfacl -m m::r -m u:daniel:r \
  "$PROD_RT/cursor_api_key.enc" "$PROD_RT/cursor_api_key.hint" "$PROD_RT/secrets_vault.key" 2>/dev/null || true
exec "$BUN" /home/daniel/APP_PROJECTS/GENERAL/home_base/scripts/import-prod-cursor-key-to-dev.mjs
