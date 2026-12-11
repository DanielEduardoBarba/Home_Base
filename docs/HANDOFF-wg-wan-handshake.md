# Handoff: WireGuard WAN handshake never reaches laptop

**Date:** 2026-12-10  
**Repo:** `home_base` · branch `fix/wg-isp-safe-port`  
**Goal:** Cellular WireGuard client → Nighthawk port forward → laptop `wg0` → Home Base `:8080`  
**Status:** Laptop + phone config OK. **UDP never arrives on the laptop NIC.** Issue is router forward and/or ISP (Xfinity) inbound filter.

Copy everything below the line into another AI session.

---

## Problem (one sentence)

Android on LTE sends WireGuard handshakes to `73.205.67.111:51821`, but the laptop never sees those UDP packets on `wlp1s0` / `wg0` (`rx = 0`), so the tunnel never completes.

## Intended access model

Home Base must **not** be exposed as public TCP `:8080`. Correct path:

1. Router forwards **UDP only** (now **51821**) → laptop `192.168.1.201`
2. Phone WireGuard connects to public IP:`51821`
3. Browser on phone: `http://10.6.0.1:8080/`

Do **not** waste time making `http://73.205.67.111:8080/` work from the LAN (Nighthawk has no reliable NAT hairpin; public HTTP was removed from the forward table on purpose).

## Environment (verified)

| Item | Value |
|------|--------|
| ISP | Comcast/Xfinity (`75.75.75.75` DNS, `2001:558:feed::…`) |
| Public IPv4 | `73.205.67.111` |
| Nighthawk | AX2700 · Advanced → Router Mode = **Yes** |
| Nighthawk WAN IP | **`73.205.67.111`** (not double-NAT) |
| Laptop LAN | `192.168.1.201/24` on `wlp1s0` |
| Laptop VPN | `wg0` = `10.6.0.1/24` · listen **UDP 51821** |
| homebased | systemd **active**, listens `0.0.0.0:8080` |
| Phone | Samsung `SM_S166V` · adb `R5GL90PYX4B` · Wi‑Fi **off** · LTE `rmnet2` |
| WG app | `com.wireguard.android` · tunnel **BarbaHomeBase** ON |
| Phone endpoint | `73.205.67.111:51821` |
| Phone address | `10.6.0.2/32` |
| AllowedIPs | `10.6.0.0/24, 192.168.1.0/24` |
| Phone transfer when failing | **rx: 0 B**, tx climbing |
| Server peer pubkey | `MciqUFYHDyDLhhiGxVd9uy/R9GrzvbQZwD+eDKQr9ns=` |
| Client pubkey | `UMY1NwCQ4u1W7KRGr7mUHPPk3zcERIQA0XOd9fyUHGk=` |

### Nighthawk port forwards (as last seen)

1. `VPN-WIREGAURD` — UDP `51820` → `192.168.1.201` (**legacy; can delete**)
2. `VPN-WIREGAURD-SHIFT PORT` — UDP `51821` → `192.168.1.201` (**required**)

### Why not 51820

Repo explicitly treats **UDP 51820 as ISP-risky** (Comcast often drops it):

- `server/src/wireguard.ts` → `DEFAULT_LISTEN_PORT = 51821`, `ISP_RISKY_UDP_PORTS = {51820}`
- Live server was moved `51820 → 51821` via `POST /api/wireguard/listen-port` at ~19:30 local
- Client `daniel_a16samsung` / tunnel name **BarbaHomeBase** added after the port shift

## What was already ruled OUT

1. **Home Base down / wrong bind** — `8080` and `51821` listen on `0.0.0.0`; LAN `http://192.168.1.201:8080` → 200.
2. **Wrong phone endpoint/port** — UI shows `73.205.67.111:51821`; logcat: `Sending handshake initiation` / `Handshake did not complete`.
3. **Double NAT** — Nighthawk WAN IP equals public IP.
4. **Router in AP mode** — Router Mode Yes.
5. **Laptop UFW** — `Status: active`, **Default: allow (incoming)**; `51821/udp ALLOW` (“Home Base WireGuard”) already present. Re-allow was a no-op (“Skipping adding existing rule”).
6. **Local drop after NIC** — `tcpdump -ni wlp1s0 udp port 51821` for 20s while phone retried handshakes → **0 packets**. Same on `wg0`. So failure is **before the laptop**, not after.

## Hard evidence to trust

```text
# Phone (adb logcat)
WireGuard/GoBackend/BarbaHomeBase: Handshake did not complete after 5 seconds, retrying
WireGuard/GoBackend/BarbaHomeBase: Sending handshake initiation

# Laptop
/proc/net/dev wg0 rx_bytes=0 rx_pkts=0  (while phone tx > 0)
tcpdump -ni wlp1s0 udp port 51821 → 0 packets captured
wg show → listening port 51821; peer has allowed ips 10.6.0.2/32 but no endpoint (never shook hands)
```

Helper script (optional): `sudo ./scripts/wg-wan-probe.sh` (defaults to 51821).

## Remaining suspects (in order)

1. **Xfinity Advanced Security / xFi network threat protection** silently dropping inbound UDP (most likely next check).
2. **Nighthawk port forward not actually applying** (rule listed but WAN→LAN UDP broken; try delete+re-add `51821`, reboot router, confirm “Port Forwarding” not “Port Triggering”).
3. **Less likely:** carrier-side weirdness on the phone path only (still should show on `tcpdump` if router forwards).

## Do this next (exact playbook)

### A. Disable Xfinity Advanced Security

1. Xfinity/xFi app or website → Security → turn **Advanced Security** OFF.
2. Wait 1–2 minutes.
3. On phone (Wi‑Fi off, LTE on): toggle **BarbaHomeBase** off/on.
4. On laptop (root terminal):

```bash
sudo tcpdump -ni wlp1s0 udp port 51821 -c 20 -tttt
# parallel:
watch -n1 'wg show; grep wg0 /proc/net/dev'
```

5. Success criteria: tcpdump shows UDP to `.201:51821`, `wg show` gets a peer endpoint + latest handshake, phone transfer **rx > 0**, then `http://10.6.0.1:8080/` loads.

### B. If still zero packets — Nighthawk forward surgery

1. Delete **both** WG forward rows; Apply.
2. Re-add only: Service UDP **51821** → Internal `192.168.1.201` UDP **51821**.
3. Confirm DHCP reservation for `192.168.1.201`.
4. Reboot Nighthawk; retest A.3–A.5.
5. Optional: Nighthawk **Security** / DoS / firewall pages — note anything blocking WAN inbound UDP (don’t disable whole firewall blindly).

### C. LAN control test (proves keys + wg stack)

Only if WAN still dead; isolates crypto/config:

1. Phone: enable home Wi‑Fi (same LAN).
2. Temporarily set peer **Endpoint** to `192.168.1.201:51821` (or re-issue a LAN QR from Home Base Settings → WireGuard).
3. If handshake works on LAN but not WAN → 100% router/ISP. Revert endpoint to public IP after.

### D. Cleanup when WAN works

- Delete Nighthawk UDP **51820** rule.
- Keep only **51821**.
- Do not re-add public TCP **8080**.

## Agent constraints from prior session

- Cursor agent shell often **cannot `sudo`** without GUI/`pkexec` approval (`sudo: A terminal is required to authenticate` / no-new-privileges).
- `pkexec` worked once after user approval: confirmed UFW allow + zero-packet tcpdump.
- adb works: device `R5GL90PYX4B`. WireGuard UI dump via `uiautomator`; tunnel switch bounds ~`[889,303][1035,438]` (tap center to toggle).
- Home Base API needs session JWT (+ sometimes App PIN). Prefer UI Settings → WireGuard or root `wg`/`tcpdump` for diagnosis.
- Production unit: `homebased.service` as root; state under `/var/lib/homebased`; WG conf typically `/etc/wireguard`.

## Useful commands (copy)

```bash
# Laptop listeners
ss -ulnp | grep 51821
ss -tlnp | grep 8080
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/

# Root diagnosis
sudo wg show
sudo ufw status | grep -E 'Status|5182'
sudo tcpdump -ni wlp1s0 udp port 51821 -c 20 -tttt

# Phone
adb devices -l
adb shell settings get global wifi_on   # expect 0
adb shell ip -4 addr show tun0          # expect 10.6.0.2
adb logcat -d -t 100 | grep -i Handshake
adb shell am start -n com.wireguard.android/.activity.MainActivity
```

## Success definition

Phone on **cellular only**, WireGuard **BarbaHomeBase** shows recent handshake and **rx > 0**; `wg show` on laptop shows peer endpoint (phone public IP) and transfer counters; phone browser opens **Home Base** at `http://10.6.0.1:8080/` (login as usual).

## Do not

- Re-open public TCP 8080 as the “fix.”
- Assume `http://PUBLIC_IP:8080` from inside the LAN proves forwarding.
- Trust TCP-only online port checkers for UDP 51821 (they often false-negative).
- Move back to 51820 on Comcast without a strong reason.
