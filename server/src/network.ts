/**
 * Reachable host IPs for Expo Metro + project API URLs.
 * Prefer native Wi‑Fi/Ethernet LAN (192.168.x) over WireGuard/VPN (10.x on wg*).
 */
import { networkInterfaces } from "node:os";

const VPN_PREFIXES = ["wg", "tun", "tailscale", "zt", "nebula", "ipsec"];
const SKIP_IFACE_PREFIXES = ["docker", "br-", "veth", "virbr", "lxc", "cni", "flannel"];

function isUsableIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 127) return false; // loopback
  if (parts[0] === 169 && parts[1] === 254) return false; // link-local
  if (parts[0] === 0) return false;
  return true;
}

function isPrivateIpv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b != null && b >= 16 && b <= 31) return true;
  return false;
}

function isVpnIface(iface: string): boolean {
  const name = iface.toLowerCase();
  return VPN_PREFIXES.some((p) => name === p || name.startsWith(p));
}

function isSkippedIface(iface: string): boolean {
  const name = iface.toLowerCase();
  if (name === "lo" || name.startsWith("lo")) return true;
  return SKIP_IFACE_PREFIXES.some((p) => name === p || name.startsWith(p));
}

/** Prefer classic home Wi‑Fi / Ethernet naming. */
function lanScore(iface: string, ip: string): number {
  const name = iface.toLowerCase();
  let score = 0;
  if (ip.startsWith("192.168.")) score += 100;
  else if (isPrivateIpv4(ip)) score += 40;
  if (
    name.startsWith("wl") ||
    name.startsWith("wlan") ||
    name.startsWith("en") ||
    name.startsWith("eth") ||
    name.startsWith("em")
  ) {
    score += 50;
  }
  return score;
}

export function listIpv4Interfaces(): { iface: string; ip: string }[] {
  try {
    const proc = Bun.spawnSync(["ip", "-o", "-4", "addr", "show"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return listIpv4InterfacesOs();
    const out: { iface: string; ip: string }[] = [];
    for (const line of proc.stdout.toString().split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const iface = (parts[1] || "").split("@", 1)[0]!;
      if (isSkippedIface(iface)) continue;
      const cidr = parts[3] || "";
      const ip = cidr.split("/", 1)[0]!;
      if (isUsableIpv4(ip)) out.push({ iface, ip });
    }
    return out.length ? out : listIpv4InterfacesOs();
  } catch {
    return listIpv4InterfacesOs();
  }
}

function listIpv4InterfacesOs(): { iface: string; ip: string }[] {
  const out: { iface: string; ip: string }[] = [];
  try {
    const ifaces = networkInterfaces();
    for (const [iface, addrs] of Object.entries(ifaces)) {
      if (!addrs || isSkippedIface(iface)) continue;
      for (const a of addrs) {
        if (a.family !== "IPv4" && (a.family as unknown) !== 4) continue;
        if (a.internal) continue;
        if (isUsableIpv4(a.address)) out.push({ iface, ip: a.address });
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

/** Every IPv4 currently bound on this host (incl. VPN iface like 10.6.0.1). */
export function listHostIpv4Addresses(): string[] {
  const set = new Set<string>();
  for (const a of listIpv4Interfaces()) set.add(a.ip);
  // Also include loopback-adjacent from os (covers odd dual-stack cases).
  try {
    const ifaces = networkInterfaces();
    for (const addrs of Object.values(ifaces)) {
      if (!addrs) continue;
      for (const a of addrs) {
        if (a.family !== "IPv4" && (a.family as unknown) !== 4) continue;
        if (a.address) set.add(a.address);
      }
    }
  } catch {
    /* ignore */
  }
  return [...set];
}

/** Pure selection used by advertiseHost (and unit tests). */
export function pickAdvertiseHost(
  addrs: { iface: string; ip: string }[],
  override = "",
): string | null {
  const o = override.trim();
  if (o && isUsableIpv4(o)) return o;
  if (o && !o.startsWith("[") && o.toLowerCase() !== "localhost" && o !== "0.0.0.0") {
    return o;
  }

  const lan = addrs
    .filter((a) => !isVpnIface(a.iface) && isPrivateIpv4(a.ip))
    .sort((a, b) => lanScore(b.iface, b.ip) - lanScore(a.iface, a.ip));
  if (lan[0]) return lan[0].ip;

  const vpn = addrs.find((a) => isVpnIface(a.iface));
  if (vpn) return vpn.ip;

  const anyPrivate = addrs.find((a) => isPrivateIpv4(a.ip));
  if (anyPrivate) return anyPrivate.ip;

  return addrs[0]?.ip ?? null;
}

/**
 * IPv4 phones on the same Wi‑Fi should use for Metro + API.
 * Order: HOMEBASE_ADVERTISE_HOST → best non-VPN LAN (192.168 preferred) → VPN → any.
 */
export function advertiseHost(): string | null {
  return pickAdvertiseHost(
    listIpv4Interfaces(),
    process.env.HOMEBASE_ADVERTISE_HOST || "",
  );
}

let lanHostForTests: (() => string | null) | null = null;

/** Tests substitute the live LAN read. Production always reads the interfaces. */
export function _setLanHostForTests(fn: (() => string | null) | null): void {
  lanHostForTests = fn;
}

/** Best non-VPN private IPv4 (Wi‑Fi / Ethernet), or null. */
export function lanHost(): string | null {
  if (lanHostForTests) return lanHostForTests();
  const lan = listIpv4Interfaces()
    .filter((a) => !isVpnIface(a.iface) && isPrivateIpv4(a.ip))
    .sort((a, b) => lanScore(b.iface, b.ip) - lanScore(a.iface, a.ip));
  return lan[0]?.ip ?? null;
}

/** First WireGuard / VPN iface IPv4 (phone clients should use this for :8888). */
export function vpnHost(): string | null {
  const vpn = listIpv4Interfaces().find((a) => isVpnIface(a.iface));
  return vpn?.ip ?? null;
}

/** Access URLs for the control plane (health / Settings). */
export function accessHosts(
  port: number,
  opts: { httpsPort?: number | null } = {},
): {
  lanHost: string | null;
  vpnHost: string | null;
  advertiseHost: string | null;
  port: number;
  httpsPort: number | null;
  urls: {
    lan: string | null;
    vpn: string | null;
    lanHttps: string | null;
    vpnHttps: string | null;
  };
} {
  const lan = lanHost();
  const vpn = vpnHost();
  const httpsPort =
    opts.httpsPort != null && opts.httpsPort > 0 ? opts.httpsPort : null;
  return {
    lanHost: lan,
    vpnHost: vpn,
    advertiseHost: advertiseHost(),
    port,
    httpsPort,
    urls: {
      lan: lan ? `http://${lan}:${port}/` : null,
      vpn: vpn ? `http://${vpn}:${port}/` : null,
      lanHttps: httpsPort && lan ? `https://${lan}:${httpsPort}/` : null,
      vpnHttps: httpsPort && vpn ? `https://${vpn}:${httpsPort}/` : null,
    },
  };
}

/** Env injected into run/expo PTYs (Metro QR + EXPO/NEXT public API). */
export function projectLanEnv(
  projectPorts: { id: string; port: number }[],
): Record<string, string> {
  const env: Record<string, string> = { HOSTNAME: "0.0.0.0" };
  const ports = new Map(projectPorts.map((p) => [p.id, p.port]));
  // Unity: always flow workspace ports into action PTYs (never rely on hard-coded 8410).
  const webglPort = ports.get("webgl");
  const bridgePort = ports.get("mcp-bridge");
  if (webglPort) env.UNITY_WEBGL_PORT = String(webglPort);
  if (bridgePort) env.UNITY_MCP_PORT = String(bridgePort);

  const host = advertiseHost();
  if (!host) return env;

  env.HOMEBASE_ADVERTISE_HOST = host;
  env.REACT_NATIVE_PACKAGER_HOSTNAME = host;

  const apiPort = ports.get("api");
  const webPort = ports.get("web");

  if (apiPort) {
    const apiBase = `http://${host}:${apiPort}/api/v1`;
    env.EXPO_PUBLIC_API_URL = apiBase;
    env.NEXT_PUBLIC_API_URL = apiBase;
  }
  if (webPort) {
    const webOrigin = `http://${host}:${webPort}`;
    env.WEB_ORIGIN = webOrigin;
    env.NEXT_PUBLIC_SITE_URL = webOrigin;
  }
  return env;
}
