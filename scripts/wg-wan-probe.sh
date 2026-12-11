#!/usr/bin/env bash
# Diagnose Home Base WireGuard WAN path (UFW + live UDP capture).
# Run in a real terminal:  sudo ./scripts/wg-wan-probe.sh
set -euo pipefail

PORT="${1:-51821}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root: sudo $0 ${PORT}" >&2
  exit 1
fi

echo "==> UFW status (WireGuard ports)"
ufw status verbose | head -50
echo
ufw allow "${PORT}/udp" comment "Home Base WireGuard" || true
echo
echo "==> After allow ${PORT}/udp:"
ufw status | grep -E "Status|${PORT}|5182" || true
echo
echo "==> wg show"
wg show || true
echo
echo "==> wg0 counters (before)"
grep wg0 /proc/net/dev || true
echo
echo "==> Capturing UDP/${PORT} for 20s — keep phone WireGuard ON (LTE, Wi‑Fi off)"
timeout 20 tcpdump -ni any "udp port ${PORT}" -c 40 -tttt || true
echo
echo "==> wg show / counters (after)"
wg show || true
grep wg0 /proc/net/dev || true
echo
echo "Done."
echo "No packets in tcpdump  → router forward or ISP filter."
echo "Packets seen, wg rx=0 → local firewall/routing (UFW should now allow ${PORT}/udp)."
echo "Packets + handshake   → success; open http://10.6.0.1:8080/ on the phone."
