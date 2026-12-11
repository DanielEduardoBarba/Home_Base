# Remote Access

Home Base should be reachable from a phone without opening a port on the router. Tailscale is the path that does that. WireGuard on UDP 51820 stays on the home LAN. When Tailscale is up, a WireGuard client uses the tailnet name so that tunnel rides Tailscale. Example addresses in this doc are documentation ranges (`192.0.2.0/24`, `203.0.113.0/24`), not a live laptop.

The address to save is the Tailscale MagicDNS name:

`http://<magicdns>:8080`

An optional `tailscale serve` HTTPS URL is shown beside it when serve is already on. That name does not change when the ISP changes the public IP.

## Who does what

| Person | Does |
| --- | --- |
| Someone with the laptop, once | Installs Tailscale if it is missing, then approves the Tailscale sign-in in the browser. |
| The person at the laptop | Opens the sign-in link Tailscale prints (Settings → Remote Access → Sign in to Tailscale). Home Base does not store an auth key and does not pass `--auth-key`. |
| Tailscale admin console | Approves a subnet route only if "Advertise this LAN" is turned on. The default does not advertise the LAN. |
| Nobody | Port forwarding, DMZ, a static public IP, or a saved Tailscale auth key. |

The end user does not need router, admin, or physical access after that first connection. `tailscaled` is enabled on boot, and Home Base runs `tailscale up` when the daemon starts so the node reconnects after an IP or network change.

Home Base does not run `sudo` and does not store the operator password. The production `homebased` unit is already root, so it can enable Tailscale itself. If this process is not root, Settings shows the exact command to copy.

## Tailscale

1. Open Settings → Remote Access → Connect Tailscale.
2. If Tailscale is missing, use the install link for your computer. There is a QR for a phone.
3. Connect. Home Base runs `tailscale up` and shows the sign-in link Tailscale prints. The button opens that link. There is no Home Base login server. A QR is there for a phone.
4. The page checks `tailscale status --json` until Tailscale is running, then shows the MagicDNS URL and its QR. If that does not happen in time, it says timed out and offers Retry.
5. The same wait is `homebase remote tailscale login`.
6. If `tailscale up` needs root, run `sudo tailscale set --operator=<your user>` once so later connects do not.

Copy the Remote URL. That is the canonical address. Sign-in is that browser link only.

LAN route: the checkbox runs `tailscale up --advertise-routes=<lan>/24` for the laptop's LAN. The admin console must approve the route before other devices can use it.

## WireGuard

Home Base owns `wg0` only.

- The server key is created only when `wg0.conf` has none. Replacing it requires `POST /api/wireguard/setup` with `force: true` and `rotateServerKey: true`.
- Creating or downloading a client config registers that peer with `wg set`, writes `wg0.conf`, and writes the state file. If `wg set` fails, the config is not returned.
- Daemon start runs `wg syncconf` so live peers match the conf.
- Listen port is UDP **51820**. A leftover 51821 is rewritten to 51820 on reconcile.
- A client config's Endpoint is the Tailscale MagicDNS name while Tailscale is up, and the home LAN address otherwise. Home Base does not look up the public IP.
- The health panel shows the server key fingerprint, the port, and each peer's last handshake and rx/tx, plus a mismatch when conf, state, and the live interface disagree.
- The server `wg0` `[Interface]` never contains `DNS=`. `wg-quick` would replace the laptop's resolver. On enable or repair, a leftover `DNS=` line is deleted and the resolvconf / systemd-resolved hook for that interface is removed. homebased is not restarted.
- A client config sets `DNS` to the WireGuard address only when something accepts port 53 there. Otherwise it uses `1.1.1.1, 8.8.8.8`. The line is omitted only when the caller passes no resolvers.

Peers that are already in `wg0.conf` are imported into state. They are not dropped, and the server private key is not replaced, when Home Base starts.

A handshake fails when the server key was regenerated and the phone configs were handed out without those peers registered in `wg0.conf` and on the live interface. Home Base now registers the peer with `wg set` before it returns a config, and daemon start runs `wg syncconf`. Do not publish the server public key, and do not copy peer public keys into the repo. Listen port is UDP **51820**. Notes that moved the server to 51821 are obsolete.

If WireGuard rx stays 0 while the phone tx climbs, the packet is not reaching the laptop. That is the path, not the keys. Use Tailscale. Do not add a port forward, and do not turn on a DMZ. An example client endpoint on the LAN is `192.0.2.10:51820`. A documentation public address, if one is ever written down, is `203.0.113.10`. Neither is this computer.

## No router changes

Tailscale is the VPN from outside the house. Do not add a port forward. Do not turn on a DMZ. WireGuard is for the home LAN. When Tailscale is connected, a WireGuard client config uses the MagicDNS name (or the 100.x address) so that tunnel can ride Tailscale. It is not a second path from the public internet. Cloudflare only publishes an HTTPS name. It is not a fallback when Tailscale is down.

## Coexistence

`wg0` is `10.6.0.0/24`. `tailscale0` is `100.64.0.0/10`. Those prefixes do not overlap.

`tailscale up` always passes `--accept-dns=false`, `--accept-routes=false`, `--advertise-exit-node=false`, `--exit-node=`, and `--netfilter-mode=off`. MagicDNS stays available to tailnet clients and is not written into the laptop resolver. A WireGuard client `DNS` line is the tunnel address only when a DNS service listens there, and `1.1.1.1, 8.8.8.8` otherwise. The server interface has no `DNS=` line.

Advertising the laptop's own LAN does not advertise `10.6.0.0/24` or the Tailscale range, and it does not make this node an exit node. Turning one tool on or off does not start or stop the others. Cloudflare is a hostname for HTTP only; it does not carry WireGuard UDP and it does not change tailnet DNS.

The daemon self-test checks these flags, the WireGuard client DNS, and the live IPv4 route table.

## Cloudflare

Cloudflare Tunnel publishes an HTTP hostname. It does not carry WireGuard UDP. If a hostname is saved, Home Base accepts it as a host. Put Cloudflare Access (a login) in front of it before anyone uses that name; otherwise the UI is on the public internet. The tunnel controls remain under Settings → Cloudflare Tunnel.

## Debug

```bash
tailscale status --json
# MagicDNS name, tailnet IP, BackendState

sudo wg show wg0 dump
# peers, handshake epoch, rx, tx — the first column of the interface line is the private key; do not paste it

sudo wg show wg0 public-key
# must match the key already in wg0.conf unless you explicitly rotated it
# do not paste the key into chat, logs, or the git repo
```

Settings → Remote Access shows the same fingerprint, port, and mismatch list. A mismatch means a peer was handed out without being registered, or the live interface was not synced.
