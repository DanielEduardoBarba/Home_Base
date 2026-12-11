# Handoff: WireGuard handshakes and the CAX30

**Date:** 2026-12-11  
**Laptop:** `192.168.1.201` · public IP changes · Netgear CAX30 · UDP **51820** · `wg0` `10.6.0.1/24`

## Root cause

The server key was regenerated and clients were handed out without registered peers.

`wg0.conf` and the live interface did not contain the peer public keys that had been put in the phone configs. A handshake cannot complete when the server has no peer, even if UDP arrives. Home Base now keeps the existing server key unless rotation is an explicit `rotateServerKey: true` setup, and it registers a peer with `wg set` (and in `wg0.conf` and the state file) before it returns a client config. Daemon start runs `wg syncconf`.

The server public key already in `wg0.conf` must stay. Do not publish it, and do not generate a new one unless rotation was explicitly confirmed.

Peers already in that file stay too. Home Base imports them on startup and does not drop them. Do not copy those public keys into the repo.

Listen port is **51820**. Older notes that moved the server to 51821 are obsolete.

## Router

The Netgear CAX30 does not pass port-forward rules. A UDP 51820 forward to `192.168.1.201` delivers nothing, including after a reboot. Only the DMZ delivers inbound packets, and the DMZ exposes the whole laptop. Do not turn the DMZ on.

WireGuard direct therefore has no working path on this router. Tailscale is the remote path: it needs no port forward, no DMZ, and no static public IP. The address to open is `http://<magicdns>:8080`. See `docs/REMOTE-ACCESS.md`.

## Debug

1. Settings → Remote Access. Read the fingerprint, port, and any mismatch line.
2. `sudo wg show wg0 dump` — each phone peer needs a row. `latest-handshake` stays `0` until a packet arrives. Do not copy the interface private key (first column).
3. `tailscale status --json` — `BackendState` should be `Running`, and `Self.DNSName` is the stable name.
4. If WireGuard rx stays 0 while the phone tx climbs, the packet is not reaching the laptop. On this CAX30 that is the forward, not the keys. Use Tailscale.
