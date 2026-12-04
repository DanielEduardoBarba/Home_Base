#!/usr/bin/env bash
# Self-test: Chat PTY askpass must win over classic TTY sudo in build.sh.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Do not source build.sh (it parses argv / may exit). Extract helpers only.
eval "$(
  sed -n '/^have_controlling_tty()/,/^}/p; /^chat_askpass_ready()/,/^}/p; /^discover_chat_askpass()/,/^}/p' \
    "$ROOT/build.sh"
)"

fail=0
pass() { echo "  PASS  $*"; }
bad() { echo "  FAIL  $*"; fail=1; }

echo "==> chat_askpass_ready preference"

(
  unset SUDO_ASKPASS SUDO_ASKPASS_REQUIRE HOMEBASE_CHAT_SUDO
  if chat_askpass_ready; then bad "empty env should be false"; else pass "empty env → false"; fi
)

tmp="$(mktemp -d)"
ask="$tmp/sudo-askpass"
printf '#!/bin/sh\nexit 1\n' >"$ask"
chmod 700 "$ask"

(
  export SUDO_ASKPASS="$ask"
  unset SUDO_ASKPASS_REQUIRE HOMEBASE_CHAT_SUDO
  if chat_askpass_ready; then bad "askpass without REQUIRE/CHAT flag"; else pass "askpass alone → false"; fi
)

(
  export SUDO_ASKPASS="$ask" SUDO_ASKPASS_REQUIRE=1
  unset HOMEBASE_CHAT_SUDO
  if chat_askpass_ready; then pass "REQUIRE=1 → true"; else bad "REQUIRE=1 should win"; fi
)

(
  export SUDO_ASKPASS="$ask" HOMEBASE_CHAT_SUDO=1
  unset SUDO_ASKPASS_REQUIRE
  if chat_askpass_ready; then pass "HOMEBASE_CHAT_SUDO=1 → true"; else bad "CHAT_SUDO should win"; fi
)

(
  export SUDO_ASKPASS="/no/such/askpass" SUDO_ASKPASS_REQUIRE=1
  if chat_askpass_ready; then bad "missing binary"; else pass "missing binary → false"; fi
)

rm -rf "$tmp"

# Decision order: chat askpass preferred even when tty exists (documented contract).
echo "==> decision order (chat before tty)"
if grep -n 'elif chat_askpass_ready' "$ROOT/build.sh" >/dev/null \
  && grep -A2 'elif chat_askpass_ready' "$ROOT/build.sh" | grep -q 'Chat / agent'; then
  pass "ensure_priv_session checks chat_askpass before TTY"
else
  bad "chat_askpass branch missing or out of order"
fi

tty_line="$(grep -n 'elif have_controlling_tty' "$ROOT/build.sh" | head -1 | cut -d: -f1)"
chat_line="$(grep -n 'elif chat_askpass_ready' "$ROOT/build.sh" | head -1 | cut -d: -f1)"
if [[ -n "$tty_line" && -n "$chat_line" && "$chat_line" -lt "$tty_line" ]]; then
  pass "chat_askpass_ready precedes have_controlling_tty ($chat_line < $tty_line)"
else
  bad "TTY branch must come after chat askpass (chat=$chat_line tty=$tty_line)"
fi

if [[ "$fail" -ne 0 ]]; then
  echo "FAILED"
  exit 1
fi
echo "OK"
exit 0
