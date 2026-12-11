/**
 * Hosts and peer addresses Home Base will serve.
 * Tailscale (MagicDNS and 100.64.0.0/10), the home LAN, and the WireGuard
 * subnet stay accepted. A Cloudflare hostname is accepted only when one is
 * already saved. This does not allow the SDK sandbox to dial those nets.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "./config";

function ipv4Parts(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function inNet(parts: number[], base: number[], bits: number): boolean {
  let a = 0;
  let b = 0;
  for (let i = 0; i < 4; i++) {
    a = (a << 8) + parts[i]!;
    b = (b << 8) + base[i]!;
  }
  a >>>= 0;
  b >>>= 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

/** Loopback, 192.168.0.0/16 (includes 192.168.1.0/24), 10.6.0.0/24, or Tailscale CGNAT. */
export function isAcceptedAccessIp(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "::1") return true;
  const parts = ipv4Parts(host);
  if (!parts) return false;
  if (parts[0] === 127) return true;
  if (inNet(parts, [192, 168, 0, 0], 16)) return true;
  if (inNet(parts, [10, 6, 0, 0], 24)) return true;
  if (inNet(parts, [100, 64, 0, 0], 10)) return true;
  return false;
}

function readJsonField(file: string, key: string): string | null {
  const path = join(RUNTIME_DIR, file);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const value = raw[key];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/** Names already chosen for remote access. Missing files are not an error. */
export function storedAccessNames(): {
  magicDns: string | null;
  tailscaleIp: string | null;
  cloudflareHostname: string | null;
} {
  return {
    magicDns: readJsonField("remote_access.json", "magicDns"),
    tailscaleIp: readJsonField("remote_access.json", "tailscaleIp"),
    cloudflareHostname: readJsonField("cloudflare_tunnel.json", "hostname"),
  };
}

/**
 * True for localhost, *.ts.net, *.local, an accepted IP, or the saved
 * Cloudflare hostname. Other public names are not treated as this server.
 */
export function isAcceptedAccessHost(raw: string): boolean {
  const host = raw.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host === "homebase.local" ||
    host.endsWith(".ts.net") ||
    host.endsWith(".local")
  ) {
    return true;
  }
  if (isAcceptedAccessIp(host)) return true;
  const cf = storedAccessNames().cloudflareHostname?.toLowerCase().replace(/\.$/, "") || "";
  return Boolean(cf) && host === cf;
}
