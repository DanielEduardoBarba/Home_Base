#!/usr/bin/env bash
# Side-instance live checks. Does not restart homebased or use its data dir.
# One-line run (from the repo root): scripts/live-checks/run.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUN="${BUN:-}"
if [[ -z "$BUN" ]]; then
  if command -v bun >/dev/null 2>&1; then
    BUN="$(command -v bun)"
  elif [[ -x "${HOME}/.bun/bin/bun" ]]; then
    BUN="${HOME}/.bun/bin/bun"
  fi
fi
if [[ -z "$BUN" || ! -x "$BUN" ]]; then
  echo "live-checks: bun is required to boot a side Home Base instance" >&2
  exit 1
fi

exec "$BUN" "$ROOT/scripts/live-checks/kit.ts" "$@"
