/**
 * Shared route shape for Tailscale, WireGuard, and Cloudflare.
 * selectRoute is the only picker. It does not start or stop anything.
 */
export const WG_NET = "10.6.0.0/24";
export const TS_NET = "100.64.0.0/10";
export const LAN_NET = "192.168.1.0/24";

export const ROUTE_ORDER = ["tailscale", "wireguard", "cloudflare"] as const;

export type RouteId = (typeof ROUTE_ORDER)[number];

export type RouteStatus = {
  id: RouteId;
  installed: boolean;
  up: boolean;
  url: string | null;
  error: string | null;
};

export type RouteClientConfig = {
  id: RouteId;
  url: string | null;
  text: string | null;
  error: string | null;
};

export type RouteChoice = {
  selected: RouteId | null;
  url: string | null;
  errors: { id: RouteId; error: string }[];
};

export const CONNECT_TAILSCALE =
  "Connect Tailscale to reach this computer from outside your home.";

/**
 * Tailscale is the only route from outside the LAN.
 * WireGuard stays on the LAN (or rides the tailnet). Cloudflare is HTTP only
 * and is not a fallback when Tailscale is down.
 */
export function selectRoute(routes: Record<RouteId, RouteStatus>): RouteChoice {
  const errors: RouteChoice["errors"] = [];
  for (const id of ROUTE_ORDER) {
    const route = routes[id];
    if (route.error) errors.push({ id, error: route.error });
    else if (route.up && !route.url) {
      errors.push({ id, error: `${id} is up but has no address` });
    }
  }
  const tailscale = routes.tailscale;
  if (tailscale.up && tailscale.url && !tailscale.error) {
    return { selected: "tailscale", url: tailscale.url, errors };
  }
  if (!errors.some((item) => item.id === "tailscale")) {
    errors.unshift({ id: "tailscale", error: CONNECT_TAILSCALE });
  }
  return { selected: null, url: null, errors };
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    n = (n << 8) + value;
  }
  return n >>> 0;
}

function parseCidr(cidr: string): { base: number; bits: number } | null {
  const [ip, bitsRaw] = cidr.trim().split("/");
  const base = ipv4ToInt(ip || "");
  const bits = Number(bitsRaw);
  if (base == null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: base & mask, bits };
}

export function cidrOverlaps(a: string, b: string): boolean {
  const left = parseCidr(a);
  const right = parseCidr(b);
  if (!left || !right) return false;
  const bits = Math.min(left.bits, right.bits);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (left.base & mask) === (right.base & mask);
}

/**
 * Flags that keep tailscale0 from taking DNS, LAN routes, WireGuard routes,
 * the exit node, or iptables that wg-quick owns.
 */
export function tailscaleUpArgs(opts: {
  authKey?: string | null;
  advertiseLan: boolean;
  lanCidr: string | null;
}): { args: string[]; error: string | null } {
  const args = [
    "up",
    "--timeout=20s",
    "--accept-dns=false",
    "--accept-routes=false",
    "--advertise-exit-node=false",
    "--exit-node=",
    "--netfilter-mode=off",
  ];
  const key = opts.authKey?.trim() || "";
  if (key) args.push(`--auth-key=${key}`);
  if (!opts.advertiseLan) {
    args.push("--advertise-routes=");
    return { args, error: null };
  }
  const cidr = (opts.lanCidr || "").trim();
  if (!cidr) return { args, error: "LAN route requested but no LAN CIDR is known" };
  if (cidrOverlaps(cidr, WG_NET) || cidrOverlaps(cidr, TS_NET)) {
    return {
      args,
      error: `refusing to advertise ${cidr}; it overlaps WireGuard ${WG_NET} or Tailscale ${TS_NET}`,
    };
  }
  args.push(`--advertise-routes=${cidr}`);
  return { args, error: null };
}

/** Host routes that would steal LAN, WireGuard, or the default path. */
export function routeConflicts(table: string): string[] {
  const problems: string[] = [];
  for (const raw of table.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const dev = /\bdev\s+(\S+)/.exec(line)?.[1] || "";
    const dst = line.startsWith("default") ? "0.0.0.0/0" : line.split(/\s+/)[0] || "";
    const viaTailscale = dev === "tailscale0" || dev.startsWith("tailscale");
    const viaWg = dev === "wg0" || dev.startsWith("wg");
    const stealsLan =
      dst === "0.0.0.0/0" || cidrOverlaps(dst, WG_NET) || cidrOverlaps(dst, LAN_NET);
    if (viaTailscale && stealsLan) {
      problems.push(`tailscale route conflicts with WireGuard or the LAN: ${line}`);
    }
    if (viaWg && (dst === "0.0.0.0/0" || cidrOverlaps(dst, TS_NET))) {
      problems.push(`wireguard route conflicts with Tailscale: ${line}`);
    }
  }
  return problems;
}

export function coexistenceProblems(opts: {
  wgClientDns: string;
  liveRoutes?: string;
}): string[] {
  const problems: string[] = [];
  if (cidrOverlaps(WG_NET, TS_NET)) problems.push(`${WG_NET} overlaps ${TS_NET}`);
  const dns = opts.wgClientDns;
  if (!dns.includes("1.1.1.1") || !dns.includes("8.8.8.8")) {
    problems.push("WireGuard client DNS is not the public resolvers 1.1.1.1, 8.8.8.8");
  }
  if (dns.includes("100.100.100.100") || dns.toLowerCase().includes("ts.net")) {
    problems.push("MagicDNS would override WireGuard client DNS");
  }
  const planned = tailscaleUpArgs({ advertiseLan: true, lanCidr: LAN_NET });
  if (planned.error) problems.push(planned.error);
  const text = planned.args.join(" ");
  if (!text.includes("--accept-dns=false")) problems.push("tailscale up would accept MagicDNS on the host");
  if (!text.includes("--accept-routes=false")) problems.push("tailscale up would accept subnet routes");
  if (!text.includes("--netfilter-mode=off")) problems.push("tailscale up would install firewall rules");
  if (text.includes("--advertise-exit-node=true")) problems.push("tailscale up would advertise an exit node");
  if (/--exit-node=\S/.test(text)) problems.push("tailscale up sets an exit node");
  const refused = tailscaleUpArgs({ advertiseLan: true, lanCidr: WG_NET });
  if (!refused.error) problems.push("tailscale up would advertise the WireGuard subnet");
  if (opts.liveRoutes) problems.push(...routeConflicts(opts.liveRoutes));
  return problems;
}
