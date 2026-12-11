/**
 * WireGuard laptop VPN: install, setup, start/stop, clients + QR config, uninstall.
 * State (client private keys for re-QR) lives under RUNTIME_DIR/wireguard (mode 0600).
 * Server keys live in /etc/wireguard/<iface>.conf like a normal wg-quick install.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { HttpError } from "./auth";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { listIpv4Interfaces, lanHost, vpnHost } from "./network";
import { decryptSecret, encryptSecret } from "./secrets_vault";
import { appendTrace } from "./trace";

export const DEFAULT_IFACE = "wg0";
/**
 * Default WAN/listen UDP port. Avoid 51820 — several residential ISPs
 * (notably Comcast/Xfinity) silently drop inbound UDP/51820, so WireGuard
 * looks "configured" while cellular never handshakes.
 */
export const DEFAULT_LISTEN_PORT = 51821;
/** Ports known to be filtered on common residential ISP paths. */
export const ISP_RISKY_UDP_PORTS: ReadonlySet<number> = new Set([51820]);
export const DEFAULT_VPN_CIDR = "10.6.0.0/24";
export const DEFAULT_SERVER_ADDR = "10.6.0.1/24";

/** Server conf dir; HB_WG_DIR overrides it (tests point it at a temp dir). */
function wgDir(): string {
  return process.env.HB_WG_DIR?.trim() || "/etc/wireguard";
}

const SYSCTL_FORWARD = "/etc/sysctl.d/99-homebase-wireguard.conf";
const SYSCTL_VPN = "/etc/sysctl.d/99-homebase-vpn.conf";

/** Snapshot of the tunnel parameters baked into a device's last QR/config. */
export type WgClientIssue = {
  endpoint: string;
  host: string;
  listenPort: number;
  lanCidr: string;
  serverPublicKey: string;
  /** Public IPv4 observed when this config was issued, when known. */
  publicIp: string | null;
  issuedAt: number;
};

export type WgClientRecord = {
  id: string;
  name: string;
  address: string; // e.g. 10.6.0.2/32
  publicKey: string;
  privateKey: string;
  createdAt: number;
  /** Last config Home Base generated/downloaded for this device. */
  lastIssued?: WgClientIssue;
};

export type WgClientDrift = {
  needsReconfigure: boolean;
  reasons: string[];
  issued: WgClientIssue | null;
  current: {
    endpoint: string;
    host: string;
    listenPort: number;
    lanCidr: string;
    serverPublicKey: string | null;
    publicIp: string | null;
  };
};

export type WgState = {
  iface: string;
  listenPort: number;
  vpnCidr: string;
  serverAddress: string;
  endpoint: string;
  /**
   * User chose this endpoint (DDNS hostname, or a manual address via
   * update / setup). A later public-IP lookup must not replace it.
   * Absent on state written before the pin existed; a non-IPv4 endpoint
   * is still treated as an override.
   */
  endpointPinned?: boolean;
  lanCidr: string;
  lanHost: string;
  outboundIface: string;
  managedByHomebase: boolean;
  /** Last detected WAN IPv4 (informational; per-client issue tracks configs). */
  lastSeenPublicIp?: string | null;
  lastSeenPublicIpAt?: number;
  createdAt: number;
  updatedAt: number;
};

function stateDir(): string {
  return join(RUNTIME_DIR, "wireguard");
}

function clientsDir(): string {
  return join(stateDir(), "clients");
}

function statePath(): string {
  return join(stateDir(), "state.json");
}

function confPath(iface: string): string {
  return join(wgDir(), `${iface}.conf`);
}

function unitName(iface: string): string {
  return `wg-quick@${iface}`;
}

function requireRoot(): void {
  if (process.getuid?.() !== 0) {
    throw new HttpError(
      403,
      "WireGuard setup needs root (production homebased runs as root)",
    );
  }
}

function run(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number; env?: Record<string, string> } = {},
): { ok: boolean; out: string; code: number } {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
    env: { ...process.env, ...opts.env },
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`.trim();
  return { ok: r.status === 0, out, code: r.status ?? 1 };
}

function systemctl(...args: string[]): { ok: boolean; out: string } {
  const r = run("systemctl", args, { timeoutMs: 60_000 });
  return { ok: r.ok, out: r.out };
}

export function sanitizeIface(name: string): string {
  const s = name.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,14}$/.test(s)) {
    throw new HttpError(400, "invalid interface name");
  }
  return s;
}

export function sanitizeClientId(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!s) throw new HttpError(400, "invalid client name");
  return s;
}

/** Parse "10.6.0.0/24" → network parts + prefix. */
export function parseCidr(cidr: string): {
  a: number;
  b: number;
  c: number;
  d: number;
  prefix: number;
} {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(
    cidr.trim(),
  );
  if (!m) throw new HttpError(400, `invalid CIDR: ${cidr}`);
  const nums = m.slice(1, 5).map(Number);
  const prefix = Number(m[5]);
  if (nums.some((n) => n > 255) || prefix < 8 || prefix > 30) {
    throw new HttpError(400, `invalid CIDR: ${cidr}`);
  }
  return { a: nums[0]!, b: nums[1]!, c: nums[2]!, d: nums[3]!, prefix };
}

export function lanCidrFromHost(ip: string): string {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return "192.168.0.0/24";
  }
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

const IPV4_HOST = /^\d{1,3}(?:\.\d{1,3}){3}$/;

function isIpv4Host(host: string): boolean {
  if (!IPV4_HOST.test(host)) return false;
  return host.split(".").every((n) => Number(n) <= 255);
}

/** Host of "1.2.3.4:51820" or "name:51820". Bracketed IPv6 is returned inside the brackets. */
function hostOfEndpoint(endpoint: string): string {
  const ep = endpoint.trim();
  if (!ep) return "";
  if (ep.startsWith("[")) {
    const end = ep.indexOf("]");
    return end > 0 ? ep.slice(1, end) : ep;
  }
  const colon = ep.lastIndexOf(":");
  if (colon > 0 && /^\d{1,5}$/.test(ep.slice(colon + 1))) return ep.slice(0, colon);
  return ep;
}

function endpointListenPort(endpoint: string, fallback: number): number {
  const ep = endpoint.trim();
  if (ep.startsWith("[")) {
    const end = ep.indexOf("]");
    if (end > 0 && ep[end + 1] === ":") {
      const n = Number(ep.slice(end + 2));
      if (Number.isFinite(n) && n >= 1 && n <= 65535) return n;
    }
    return fallback;
  }
  const colon = ep.lastIndexOf(":");
  if (colon > 0 && /^\d{1,5}$/.test(ep.slice(colon + 1))) {
    const n = Number(ep.slice(colon + 1));
    if (n >= 1 && n <= 65535) return n;
  }
  return fallback;
}

/** Build `host:port` or `[ipv6]:port` from a bare host (brackets optional). */
export function formatEndpoint(host: string, port: number): string {
  const h = host.trim().replace(/^\[|\]$/g, "");
  if (!h) return `0.0.0.0:${port}`;
  if (h.includes(":")) return `[${h}]:${port}`;
  return `${h}:${port}`;
}

/** Keep the endpoint host, force the UDP port to match the server listen port. */
export function endpointWithListenPort(endpoint: string, listenPort: number): string {
  const host = hostOfEndpoint(endpoint);
  return formatEndpoint(host || endpoint.trim() || "0.0.0.0", listenPort);
}

/**
 * DDNS / hostname endpoints are explicit overrides, as is anything the user
 * pinned. A bare public IPv4 stored at setup is a snapshot and may be replaced.
 */
function isExplicitEndpointOverride(state: Pick<WgState, "endpoint" | "endpointPinned">): boolean {
  if (state.endpointPinned) return true;
  const host = hostOfEndpoint(state.endpoint);
  return Boolean(host) && !isIpv4Host(host);
}

/**
 * Pin when setup/adopt was given a hostname, or an IPv4 that is not the
 * public address detected at that moment. The Settings field is prefilled
 * with the detected IP, so that value must not stick forever.
 */
function endpointShouldPin(requested: string | undefined, publicIp: string): boolean {
  const raw = (requested || "").trim();
  if (!raw) return false;
  const host = hostOfEndpoint(raw);
  if (!host) return false;
  if (!isIpv4Host(host)) return true;
  const detected = publicIp.trim();
  return Boolean(detected) && host !== detected;
}

/** Public resolvers for client configs, so a remote device keeps internet over the VPN. */
export const PUBLIC_CLIENT_DNS = "1.1.1.1, 8.8.8.8";

export function buildClientIssue(opts: {
  endpoint: string;
  lanCidr: string;
  serverPublicKey: string;
  listenPort?: number;
  publicIp?: string | null;
  issuedAt?: number;
}): WgClientIssue {
  const endpoint = opts.endpoint.trim();
  const host = hostOfEndpoint(endpoint);
  const listenPort =
    opts.listenPort ?? endpointListenPort(endpoint, DEFAULT_LISTEN_PORT);
  const publicIpRaw = (opts.publicIp ?? "").trim();
  const publicIp =
    publicIpRaw && isIpv4Host(publicIpRaw) ? publicIpRaw : null;
  return {
    endpoint,
    host,
    listenPort,
    lanCidr: opts.lanCidr.trim(),
    serverPublicKey: opts.serverPublicKey.trim(),
    publicIp,
    issuedAt: opts.issuedAt ?? Date.now() / 1000,
  };
}

/** Compare a device's last issued config against the live Home Base endpoint. */
export function clientConfigDrift(
  rec: Pick<WgClientRecord, "lastIssued">,
  current: {
    endpoint: string;
    lanCidr: string;
    listenPort: number;
    serverPublicKey: string | null;
    publicIp?: string | null;
  },
): WgClientDrift {
  const host = hostOfEndpoint(current.endpoint);
  const publicIpRaw = (current.publicIp ?? "").trim();
  const publicIp =
    publicIpRaw && isIpv4Host(publicIpRaw) ? publicIpRaw : null;
  const cur = {
    endpoint: current.endpoint.trim(),
    host,
    listenPort: current.listenPort,
    lanCidr: current.lanCidr.trim(),
    serverPublicKey: current.serverPublicKey
      ? current.serverPublicKey.trim()
      : null,
    publicIp,
  };
  const issued = rec.lastIssued ?? null;
  const reasons: string[] = [];
  if (!issued) {
    reasons.push(
      "No issued config tracked yet — download the QR once to bind this device to the current endpoint.",
    );
  } else {
    if (issued.endpoint !== cur.endpoint) {
      reasons.push(
        `Endpoint moved ${issued.endpoint} → ${cur.endpoint || "(empty)"}.`,
      );
    } else if (
      issued.publicIp &&
      cur.publicIp &&
      issued.publicIp !== cur.publicIp &&
      isIpv4Host(issued.host)
    ) {
      // Raw-IP endpoints break when WAN DHCP rotates; DDNS hostnames do not.
      reasons.push(
        `Public IP moved ${issued.publicIp} → ${cur.publicIp} (device still targets ${issued.host}).`,
      );
    }
    if (issued.listenPort !== cur.listenPort) {
      reasons.push(
        `Listen port moved UDP ${issued.listenPort} → ${cur.listenPort}.`,
      );
    }
    if (issued.lanCidr && cur.lanCidr && issued.lanCidr !== cur.lanCidr) {
      reasons.push(`LAN CIDR moved ${issued.lanCidr} → ${cur.lanCidr}.`);
    }
    if (
      issued.serverPublicKey &&
      cur.serverPublicKey &&
      issued.serverPublicKey !== cur.serverPublicKey
    ) {
      reasons.push("Server public key changed — phone still has the old peer key.");
    }
  }
  return {
    needsReconfigure: reasons.length > 0,
    reasons,
    issued,
    current: cur,
  };
}

function stampClientIssued(
  rec: WgClientRecord,
  issue: WgClientIssue,
): WgClientRecord {
  const next = { ...rec, lastIssued: issue };
  saveClient(next);
  return next;
}

/** Allocate next free host in /24 VPN (skip .0 and .1 server). */
export function nextClientAddress(
  vpnCidr: string,
  used: string[],
): string {
  const net = parseCidr(vpnCidr);
  if (net.prefix !== 24) {
    throw new HttpError(400, "only /24 VPN networks are supported");
  }
  const usedHosts = new Set(
    used.map((a) => {
      const ip = a.split("/")[0] || "";
      return ip.split(".").pop() || "";
    }),
  );
  usedHosts.add("0");
  usedHosts.add("1"); // server
  usedHosts.add("255");
  for (let host = 2; host <= 254; host++) {
    if (!usedHosts.has(String(host))) {
      return `${net.a}.${net.b}.${net.c}.${host}/32`;
    }
  }
  throw new HttpError(409, "no free client addresses in VPN subnet");
}

export function genKeypair(): { privateKey: string; publicKey: string } {
  const priv = run("wg", ["genkey"], { timeoutMs: 5_000 });
  if (!priv.ok || !priv.out.trim()) {
    throw new HttpError(500, `wg genkey failed: ${priv.out || "unknown"}`);
  }
  const privateKey = priv.out.trim().split("\n")[0]!.trim();
  const pub = spawnSync("wg", ["pubkey"], {
    encoding: "utf8",
    input: `${privateKey}\n`,
    timeout: 5_000,
  });
  const publicKey = (pub.stdout || "").trim();
  if (pub.status !== 0 || !publicKey) {
    throw new HttpError(500, "wg pubkey failed");
  }
  return { privateKey, publicKey };
}

export function buildServerConf(opts: {
  serverPrivateKey: string;
  serverAddress: string;
  listenPort: number;
  outboundIface: string;
  iface: string;
  peers: { publicKey: string; address: string; name?: string }[];
}): string {
  const { serverPrivateKey, serverAddress, listenPort, outboundIface, iface, peers } =
    opts;
  const lines = [
    "[Interface]",
    `Address = ${serverAddress}`,
    `ListenPort = ${listenPort}`,
    `PrivateKey = ${serverPrivateKey}`,
    `# Forward + NAT so phone can reach LAN`,
    `PostUp = sysctl -w net.ipv4.ip_forward=1; iptables -A FORWARD -i ${iface} -j ACCEPT; iptables -A FORWARD -o ${iface} -j ACCEPT; iptables -t nat -A POSTROUTING -o ${outboundIface} -j MASQUERADE`,
    `PostDown = iptables -D FORWARD -i ${iface} -j ACCEPT; iptables -D FORWARD -o ${iface} -j ACCEPT; iptables -t nat -D POSTROUTING -o ${outboundIface} -j MASQUERADE`,
    "",
  ];
  for (const p of peers) {
    lines.push("[Peer]");
    if (p.name) lines.push(`# ${p.name}`);
    lines.push(`PublicKey = ${p.publicKey}`);
    lines.push(`AllowedIPs = ${p.address.includes("/") ? p.address : `${p.address}/32`}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

export function buildClientConf(opts: {
  clientPrivateKey: string;
  clientAddress: string;
  serverPublicKey: string;
  endpoint: string;
  vpnCidr: string;
  lanCidr: string;
}): string {
  const allowed = [opts.vpnCidr, opts.lanCidr].filter(Boolean).join(", ");
  return [
    "[Interface]",
    `PrivateKey = ${opts.clientPrivateKey}`,
    `Address = ${opts.clientAddress}`,
    `DNS = ${PUBLIC_CLIENT_DNS}`,
    "",
    "[Peer]",
    `PublicKey = ${opts.serverPublicKey}`,
    `Endpoint = ${opts.endpoint}`,
    `AllowedIPs = ${allowed}`,
    "PersistentKeepalive = 25",
    "",
  ].join("\n");
}

export function parseServerConf(text: string): {
  privateKey: string | null;
  address: string | null;
  listenPort: number | null;
  peers: { publicKey: string; allowedIps: string; comment: string }[];
} {
  let privateKey: string | null = null;
  let address: string | null = null;
  let listenPort: number | null = null;
  const peers: { publicKey: string; allowedIps: string; comment: string }[] = [];
  let section = "";
  let cur: { publicKey: string; allowedIps: string; comment: string } | null =
    null;

  const flushPeer = () => {
    if (cur?.publicKey) peers.push(cur);
    cur = null;
  };

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const comment = line.replace(/^#\s*/, "");
      // Peer name comments sit under [Peer] (before PublicKey)
      if (section === "peer" && cur && !cur.comment) cur.comment = comment;
      continue;
    }
    if (line === "[Interface]") {
      flushPeer();
      section = "interface";
      continue;
    }
    if (line === "[Peer]") {
      flushPeer();
      section = "peer";
      cur = { publicKey: "", allowedIps: "", comment: "" };
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (section === "interface") {
      if (key === "privatekey") privateKey = val;
      else if (key === "address") address = val.split(",")[0]!.trim();
      else if (key === "listenport") listenPort = Number(val) || null;
    } else if (section === "peer" && cur) {
      if (key === "publickey") cur.publicKey = val;
      else if (key === "allowedips") cur.allowedIps = val.split(",")[0]!.trim();
    }
  }
  flushPeer();
  return { privateKey, address, listenPort, peers };
}

function ensureStateDirs(): void {
  ensureRuntimeDirs();
  mkdirSync(clientsDir(), { recursive: true, mode: 0o700 });
  try {
    chmodSync(stateDir(), 0o700);
    chmodSync(clientsDir(), 0o700);
  } catch {
    /* ignore */
  }
}

export function loadState(): WgState | null {
  try {
    if (!existsSync(statePath())) return null;
    return JSON.parse(readFileSync(statePath(), "utf8")) as WgState;
  } catch {
    return null;
  }
}

function saveState(state: WgState): void {
  ensureStateDirs();
  writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, {
    mode: 0o600,
  });
  chmodSync(statePath(), 0o600);
}

export function listClientRecords(): WgClientRecord[] {
  ensureStateDirs();
  const out: WgClientRecord[] = [];
  if (!existsSync(clientsDir())) return out;
  for (const name of readdirSync(clientsDir())) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(
        readFileSync(join(clientsDir(), name), "utf8"),
      ) as WgClientRecord;
      if (rec?.id && rec.publicKey) {
        const opened = openClientPrivateKey(rec.privateKey);
        out.push({ ...rec, privateKey: opened });
        // Migrate plaintext private keys on read.
        if (rec.privateKey && !String(rec.privateKey).trim().startsWith("{") && opened) {
          try {
            saveClient({ ...rec, privateKey: opened });
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

function sealClientPrivateKey(plain: string): string {
  const p = String(plain || "");
  if (!p) return p;
  if (p.trim().startsWith("{")) return p;
  try {
    return encryptSecret(p);
  } catch {
    return p;
  }
}

function openClientPrivateKey(stored: string): string {
  const s = String(stored || "");
  if (!s) return s;
  if (!s.trim().startsWith("{")) return s;
  try {
    return decryptSecret(s) || "";
  } catch {
    return "";
  }
}

function saveClient(rec: WgClientRecord): void {
  ensureStateDirs();
  const path = join(clientsDir(), `${rec.id}.json`);
  const sealed: WgClientRecord = {
    ...rec,
    privateKey: sealClientPrivateKey(rec.privateKey),
  };
  writeFileSync(path, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function deleteClientFile(id: string): void {
  const path = join(clientsDir(), `${id}.json`);
  if (existsSync(path)) unlinkSync(path);
}

function cmdExists(bin: string, fallbackPaths: string[]): boolean {
  for (const p of fallbackPaths) {
    if (existsSync(p)) return true;
  }
  return run("which", [bin], { timeoutMs: 2_000 }).ok;
}

export function toolsInstalled(): {
  wg: boolean;
  wgQuick: boolean;
  iptables: boolean;
} {
  return {
    wg: cmdExists("wg", ["/usr/bin/wg"]),
    wgQuick: cmdExists("wg-quick", ["/usr/bin/wg-quick"]),
    iptables: cmdExists("iptables", ["/usr/sbin/iptables", "/usr/bin/iptables"]),
  };
}

function detectOutboundIface(): { iface: string; ip: string } | null {
  const r = run("ip", ["route", "get", "1.1.1.1"], { timeoutMs: 5_000 });
  if (r.ok) {
    const m = /\bdev\s+(\S+)/.exec(r.out);
    const src = /\bsrc\s+(\S+)/.exec(r.out);
    if (m?.[1]) {
      return { iface: m[1], ip: src?.[1] || lanHost() || "" };
    }
  }
  const lan = listIpv4Interfaces()
    .filter((a) => !a.iface.startsWith("wg") && !a.iface.startsWith("tun"))
    .sort((a, b) => {
      const score = (x: { iface: string; ip: string }) =>
        (x.ip.startsWith("192.168.") ? 100 : 0) +
        (x.iface.startsWith("wl") || x.iface.startsWith("en") ? 50 : 0);
      return score(b) - score(a);
    });
  return lan[0] ? { iface: lan[0].iface, ip: lan[0].ip } : null;
}

/** LAN address of the current default route. Same source setup uses. */
function lanIpFromDefaultRoute(): string | null {
  const outbound = detectOutboundIface();
  const ip = (outbound?.ip || lanHost() || "").trim();
  return ip || null;
}

async function detectPublicIp(): Promise<string | null> {
  const urls = [
    "https://api.ipify.org",
    "https://ifconfig.me/ip",
    "https://icanhazip.com",
  ];
  for (const url of urls) {
    try {
      const ctrl = AbortSignal.timeout(4_000);
      const res = await fetch(url, { signal: ctrl });
      if (!res.ok) continue;
      const text = (await res.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return text;
    } catch {
      /* try next */
    }
  }
  // DNS fallback
  const dig = run(
    "dig",
    ["+short", "myip.opendns.com", "@resolver1.opendns.com"],
    { timeoutMs: 5_000 },
  );
  if (dig.ok) {
    const ip = dig.out.trim().split("\n")[0]?.trim();
    if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  }
  return null;
}

function unitActive(iface: string): boolean {
  const r = systemctl("is-active", unitName(iface));
  return r.out.trim() === "active";
}

function unitEnabled(iface: string): boolean {
  const r = systemctl("is-enabled", unitName(iface));
  return r.out.trim() === "enabled";
}

function parseWgShow(text: string): {
  publicKey: string | null;
  listeningPort: number | null;
  peers: {
    publicKey: string;
    endpoint: string | null;
    latestHandshake: string | null;
    transfer: string | null;
    allowedIps: string | null;
  }[];
} {
  let publicKey: string | null = null;
  let listeningPort: number | null = null;
  const peers: {
    publicKey: string;
    endpoint: string | null;
    latestHandshake: string | null;
    transfer: string | null;
    allowedIps: string | null;
  }[] = [];
  let cur: (typeof peers)[0] | null = null;
  const flush = () => {
    if (cur) peers.push(cur);
    cur = null;
  };
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t.startsWith("public key:")) {
      if (!cur) publicKey = t.slice("public key:".length).trim();
      else cur.publicKey = t.slice("public key:".length).trim();
    } else if (t.startsWith("listening port:")) {
      listeningPort = Number(t.slice("listening port:".length).trim()) || null;
    } else if (t.startsWith("peer:")) {
      flush();
      cur = {
        publicKey: t.slice("peer:".length).trim(),
        endpoint: null,
        latestHandshake: null,
        transfer: null,
        allowedIps: null,
      };
    } else if (cur) {
      if (t.startsWith("endpoint:"))
        cur.endpoint = t.slice("endpoint:".length).trim();
      else if (t.startsWith("latest handshake:"))
        cur.latestHandshake = t.slice("latest handshake:".length).trim();
      else if (t.startsWith("transfer:"))
        cur.transfer = t.slice("transfer:".length).trim();
      else if (t.startsWith("allowed ips:"))
        cur.allowedIps = t.slice("allowed ips:".length).trim();
    }
  }
  flush();
  return { publicKey, listeningPort, peers };
}

function readServerPrivateKey(iface: string): string | null {
  const path = confPath(iface);
  if (!existsSync(path)) return null;
  try {
    const parsed = parseServerConf(readFileSync(path, "utf8"));
    return parsed.privateKey;
  } catch {
    return null;
  }
}

function serverPublicKeyFromConf(iface: string): string | null {
  const priv = readServerPrivateKey(iface);
  if (!priv) return null;
  const pub = spawnSync("wg", ["pubkey"], {
    encoding: "utf8",
    input: `${priv}\n`,
    timeout: 5_000,
  });
  return pub.status === 0 ? (pub.stdout || "").trim() || null : null;
}

function writeServerConf(iface: string, text: string): void {
  mkdirSync(wgDir(), { recursive: true, mode: 0o700 });
  try {
    chmodSync(wgDir(), 0o700);
  } catch {
    /* ignore */
  }
  const path = confPath(iface);
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function rebuildServerConfFromState(state: WgState): void {
  const priv = readServerPrivateKey(state.iface);
  if (!priv) throw new HttpError(500, "server private key missing");
  const clients = listClientRecords();
  const text = buildServerConf({
    serverPrivateKey: priv,
    serverAddress: state.serverAddress,
    listenPort: state.listenPort,
    outboundIface: state.outboundIface,
    iface: state.iface,
    peers: clients.map((c) => ({
      publicKey: c.publicKey,
      address: c.address,
      name: c.name,
    })),
  });
  writeServerConf(state.iface, text);
}

function enableIpForward(): void {
  writeFileSync(
    SYSCTL_FORWARD,
    "# Home Base WireGuard\nnet.ipv4.ip_forward=1\n",
    { mode: 0o644 },
  );
  run("sysctl", ["-w", "net.ipv4.ip_forward=1"], { timeoutMs: 5_000 });
  // Loose rp_filter so VPN clients can reach LAN address (same as hb-vpn-access)
  writeFileSync(
    SYSCTL_VPN,
    [
      "# Home Base: loose reverse-path checks for WireGuard → LAN",
      "net.ipv4.conf.all.rp_filter=2",
      "net.ipv4.conf.default.rp_filter=2",
      "",
    ].join("\n"),
    { mode: 0o644 },
  );
  run("sysctl", ["-w", "net.ipv4.conf.all.rp_filter=2"], { timeoutMs: 5_000 });
  run("sysctl", ["-w", "net.ipv4.conf.default.rp_filter=2"], {
    timeoutMs: 5_000,
  });
}

function ufwAllowUdp(port: number): void {
  const st = run("ufw", ["status"], { timeoutMs: 10_000 });
  if (!st.ok || !/Status:\s*active/i.test(st.out)) return;
  run(
    "ufw",
    ["allow", `${port}/udp`, "comment", "Home Base WireGuard"],
    { timeoutMs: 15_000 },
  );
}

function ufwDeleteUdp(port: number): void {
  const st = run("ufw", ["status"], { timeoutMs: 10_000 });
  if (!st.ok || !/Status:\s*active/i.test(st.out)) return;
  run("ufw", ["delete", "allow", `${port}/udp`], { timeoutMs: 15_000 });
}

function applyVpnAccessHelper(): void {
  for (const script of [
    "/usr/share/homebased/hb-vpn-access.sh",
    join(process.cwd(), "scripts/hb-vpn-access.sh"),
  ]) {
    if (!existsSync(script)) continue;
    run("bash", [script, "--apply"], { timeoutMs: 60_000 });
    return;
  }
}

/** Lightweight public summary for /api/health (no secrets). */
export function wireguardHealthSummary(): {
  installed: boolean;
  configured: boolean;
  active: boolean;
  iface: string | null;
  host: string | null;
} {
  const tools = toolsInstalled();
  const installed = tools.wg && tools.wgQuick;
  const state = loadState();
  const iface =
    state?.iface ||
    (existsSync(confPath(DEFAULT_IFACE)) ? DEFAULT_IFACE : null);
  const configured = Boolean(iface && existsSync(confPath(iface)));
  const active = configured && iface ? unitActive(iface) : false;
  return {
    installed,
    configured,
    active,
    iface,
    host: active ? vpnHost() : null,
  };
}

export async function wireguardStatus(): Promise<Record<string, unknown>> {
  const tools = toolsInstalled();
  const installed = tools.wg && tools.wgQuick;
  let state = loadState();
  const ifaceCandidates = new Set<string>();
  if (state?.iface) ifaceCandidates.add(state.iface);
  if (existsSync(wgDir())) {
    try {
      for (const name of readdirSync(wgDir())) {
        if (name.endsWith(".conf"))
          ifaceCandidates.add(name.replace(/\.conf$/, ""));
      }
    } catch {
      /* ignore */
    }
  }
  if (ifaceCandidates.size === 0) ifaceCandidates.add(DEFAULT_IFACE);

  const interfaces: Record<string, unknown>[] = [];
  for (const iface of ifaceCandidates) {
    const conf = confPath(iface);
    const configured = existsSync(conf);
    const active = configured ? unitActive(iface) : false;
    const enabled = configured ? unitEnabled(iface) : false;
    let show: ReturnType<typeof parseWgShow> | null = null;
    if (active && tools.wg) {
      const r = run("wg", ["show", iface], { timeoutMs: 5_000 });
      if (r.ok) show = parseWgShow(r.out);
    }
    let confMeta: ReturnType<typeof parseServerConf> | null = null;
    if (configured) {
      try {
        confMeta = parseServerConf(readFileSync(conf, "utf8"));
      } catch {
        confMeta = null;
      }
    }
    interfaces.push({
      id: iface,
      unit: unitName(iface),
      conf,
      configured,
      active,
      enabled,
      listenPort: state?.listenPort ?? confMeta?.listenPort ?? null,
      address: state?.serverAddress ?? confMeta?.address ?? null,
      publicKey: show?.publicKey ?? serverPublicKeyFromConf(iface),
      peersLive: show?.peers ?? [],
      peersConfigured: confMeta?.peers.length ?? 0,
    });
  }

  const primary =
    interfaces.find((i) => i.id === (state?.iface || DEFAULT_IFACE)) ||
    interfaces[0];
  const lan = lanHost();
  const outbound = detectOutboundIface();
  const publicIp = await detectPublicIp();
  const listenPort = state?.listenPort || DEFAULT_LISTEN_PORT;
  if (state?.endpoint) {
    const synced = endpointWithListenPort(state.endpoint, listenPort);
    if (synced !== state.endpoint) {
      state = {
        ...state,
        endpoint: synced,
        updatedAt: Date.now() / 1000,
      };
      saveState(state);
      appendTrace(
        "info",
        `WireGuard endpoint port synced to listen UDP ${listenPort}`,
        "wireguard",
      );
    }
  }
  const currentEndpoint =
    state?.endpoint ||
    (publicIp
      ? formatEndpoint(publicIp, listenPort)
      : formatEndpoint(lan || "0.0.0.0", listenPort));
  const currentLanCidr =
    state?.lanCidr || (lan ? lanCidrFromHost(lan) : "192.168.0.0/24");
  const serverPub =
    (typeof primary?.publicKey === "string" && primary.publicKey) ||
    (state?.iface ? serverPublicKeyFromConf(state.iface) : null) ||
    null;

  if (state && publicIp && isIpv4Host(publicIp) && state.lastSeenPublicIp !== publicIp) {
    state = {
      ...state,
      lastSeenPublicIp: publicIp,
      lastSeenPublicIpAt: Date.now() / 1000,
      updatedAt: Date.now() / 1000,
    };
    saveState(state);
  }

  const clientRecords = listClientRecords();
  const clients = clientRecords.map((c) => {
    const drift = clientConfigDrift(c, {
      endpoint: currentEndpoint,
      lanCidr: currentLanCidr,
      listenPort,
      serverPublicKey: serverPub,
      publicIp,
    });
    return {
      id: c.id,
      name: c.name,
      address: c.address,
      publicKey: c.publicKey,
      createdAt: c.createdAt,
      hasConfig: Boolean(c.privateKey),
      lastIssued: c.lastIssued ?? null,
      needsReconfigure: drift.needsReconfigure,
      reconfigureReasons: drift.reasons,
      issuedEndpoint: c.lastIssued?.endpoint ?? null,
      currentEndpoint: drift.current.endpoint,
    };
  });

  const access = {
    lanHost: lan,
    vpnHost: vpnHost(),
    publicIp,
    suggestedEndpoint: publicIp
      ? formatEndpoint(publicIp, state?.listenPort || DEFAULT_LISTEN_PORT)
      : null,
    outboundIface: outbound?.iface ?? null,
    lanCidr: lan ? lanCidrFromHost(lan) : null,
    dns: PUBLIC_CLIENT_DNS,
    lastSeenPublicIp: state?.lastSeenPublicIp ?? publicIp ?? null,
  };

  const portForward = {
    proto: "UDP",
    wanPort: listenPort,
    lanIp: state?.lanHost || lan,
    lanPort: listenPort,
  };

  const endpointPort = state?.endpoint
    ? endpointListenPort(state.endpoint, listenPort)
    : listenPort;
  const confListen =
    typeof primary?.listenPort === "number" ? primary.listenPort : null;
  const warnings: string[] = [];
  if (ISP_RISKY_UDP_PORTS.has(listenPort)) {
    warnings.push(
      `UDP ${listenPort} is commonly blocked by residential ISPs (including Comcast/Xfinity). Move the tunnel to ${DEFAULT_LISTEN_PORT} and update the router forward.`,
    );
  }
  if (state && endpointPort !== listenPort) {
    warnings.push(
      `Endpoint port (${endpointPort}) does not match the server listen port (${listenPort}). Phone configs will miss the tunnel until you sync them.`,
    );
  }
  if (
    confListen != null &&
    state?.listenPort != null &&
    confListen !== state.listenPort
  ) {
    warnings.push(
      `wg conf ListenPort (${confListen}) differs from Home Base state (${state.listenPort}). Restart/repair the VPN from Settings.`,
    );
  }
  const livePeers = Array.isArray(primary?.peersLive)
    ? (primary.peersLive as { latestHandshake?: string | null }[])
    : [];
  const peersWithoutHandshake = livePeers.filter((p) => !p.latestHandshake)
    .length;
  if (livePeers.length > 0 && peersWithoutHandshake === livePeers.length) {
    warnings.push(
      "No peer has completed a handshake since the tunnel came up. Re-download the phone QR from Home Base (not an old wireguard-home file), test on cellular, and confirm the router UDP forward matches the port below.",
    );
  }
  const staleClients = clients.filter((c) => c.needsReconfigure);
  if (staleClients.length > 0) {
    warnings.push(
      `${staleClients.length} device config${staleClients.length === 1 ? "" : "s"} out of date (${staleClients.map((c) => c.name).join(", ")}). Re-download each QR after the endpoint/IP settles.`,
    );
  }

  return {
    installed,
    tools,
    root: process.getuid?.() === 0,
    configured: Boolean(primary && primary.configured),
    active: Boolean(primary && primary.active),
    managedByHomebase: Boolean(state?.managedByHomebase),
    state,
    iface: (primary?.id as string) || DEFAULT_IFACE,
    interfaces,
    clients,
    access,
    portForward,
    diagnostics: {
      listenPort,
      endpointPort,
      ispRiskyPort: ISP_RISKY_UDP_PORTS.has(listenPort),
      recommendedListenPort: DEFAULT_LISTEN_PORT,
      peersLive: livePeers.length,
      peersWithoutHandshake,
      clientsNeedingReconfigure: staleClients.length,
      lastSeenPublicIp: state?.lastSeenPublicIp ?? publicIp ?? null,
      warnings,
    },
    appStore: {
      ios: "https://apps.apple.com/app/wireguard/id1441195209",
      android:
        "https://play.google.com/store/apps/details?id=com.wireguard.android",
    },
    defaults: {
      iface: DEFAULT_IFACE,
      listenPort: DEFAULT_LISTEN_PORT,
      vpnCidr: DEFAULT_VPN_CIDR,
      serverAddress: DEFAULT_SERVER_ADDR,
    },
  };
}

export function installWireguardPackages(): Record<string, unknown> {
  requireRoot();
  appendTrace("info", "installing WireGuard packages", "wireguard");
  const update = run(
    "apt-get",
    ["update", "-qq"],
    {
      timeoutMs: 180_000,
      env: { DEBIAN_FRONTEND: "noninteractive" },
    },
  );
  const install = run(
    "apt-get",
    ["install", "-y", "wireguard", "wireguard-tools", "iptables", "qrencode"],
    {
      timeoutMs: 300_000,
      env: { DEBIAN_FRONTEND: "noninteractive" },
    },
  );
  const tools = toolsInstalled();
  const ok = tools.wg && tools.wgQuick;
  if (!ok) {
    throw new HttpError(
      500,
      `package install failed: ${install.out || update.out || "unknown"}`,
    );
  }
  appendTrace("info", "WireGuard packages installed", "wireguard");
  return { ok: true, tools, stdout: install.out.slice(-2_000) };
}

export async function setupWireguard(input: {
  endpoint?: string;
  listenPort?: number;
  iface?: string;
  clientName?: string;
  vpnCidr?: string;
  force?: boolean;
}): Promise<Record<string, unknown>> {
  requireRoot();
  const tools = toolsInstalled();
  if (!tools.wg || !tools.wgQuick) {
    installWireguardPackages();
  }

  const iface = sanitizeIface(input.iface || DEFAULT_IFACE);
  const vpnCidr = (input.vpnCidr || DEFAULT_VPN_CIDR).trim();
  parseCidr(vpnCidr);
  const serverAddress =
    vpnCidr === DEFAULT_VPN_CIDR
      ? DEFAULT_SERVER_ADDR
      : (() => {
          const n = parseCidr(vpnCidr);
          return `${n.a}.${n.b}.${n.c}.1/${n.prefix}`;
        })();

  if (existsSync(confPath(iface)) && !input.force) {
    throw new HttpError(
      409,
      `${iface} already configured — pass force=true to replace`,
    );
  }

  const outbound = detectOutboundIface();
  if (!outbound?.iface) {
    throw new HttpError(500, "could not detect outbound network interface");
  }
  const lan = outbound.ip || lanHost();
  if (!lan) throw new HttpError(500, "could not detect LAN IP");

  const publicIp = (await detectPublicIp()) || "";
  const endpointRaw = (input.endpoint || publicIp || lan).trim();
  if (!endpointRaw) {
    throw new HttpError(400, "endpoint (public IP or hostname) is required");
  }
  // Explicit listenPort wins. Otherwise, if the user pasted host:port, follow that
  // port for the service. Default stays on the ISP-safer port.
  const pastedPort = endpointRaw.includes(":")
    ? endpointListenPort(endpointRaw, 0)
    : 0;
  const listenPort = clampListenPort(
    Number(input.listenPort) ||
      (pastedPort >= 1024 ? pastedPort : DEFAULT_LISTEN_PORT),
  );
  // Port chips / listenPort win over a stale ":51820" suffix on the host field.
  const endpointHost = hostOfEndpoint(endpointRaw) || endpointRaw;
  const endpoint = formatEndpoint(endpointHost, listenPort);

  const serverKeys = genKeypair();
  const clientName = sanitizeClientId(input.clientName || "phone");
  const clientKeys = genKeypair();
  const clientAddress = nextClientAddress(vpnCidr, []);
  const lanCidr = lanCidrFromHost(lan);

  const now = Date.now() / 1000;
  const state: WgState = {
    iface,
    listenPort,
    vpnCidr,
    serverAddress,
    endpoint,
    endpointPinned: endpointShouldPin(input.endpoint, publicIp),
    lanCidr,
    lanHost: lan,
    outboundIface: outbound.iface,
    managedByHomebase: true,
    createdAt: now,
    updatedAt: now,
  };

  // Clear previous managed clients when forcing re-setup
  if (input.force && existsSync(clientsDir())) {
    for (const name of readdirSync(clientsDir())) {
      if (name.endsWith(".json")) unlinkSync(join(clientsDir(), name));
    }
  }

  const client: WgClientRecord = {
    id: clientName,
    name: clientName,
    address: clientAddress,
    publicKey: clientKeys.publicKey,
    privateKey: clientKeys.privateKey,
    createdAt: now,
    lastIssued: buildClientIssue({
      endpoint,
      lanCidr,
      serverPublicKey: serverKeys.publicKey,
      listenPort,
      publicIp,
      issuedAt: now,
    }),
  };

  const serverConf = buildServerConf({
    serverPrivateKey: serverKeys.privateKey,
    serverAddress,
    listenPort,
    outboundIface: outbound.iface,
    iface,
    peers: [
      {
        publicKey: client.publicKey,
        address: client.address,
        name: client.name,
      },
    ],
  });

  enableIpForward();
  ufwAllowUdp(listenPort);
  writeServerConf(iface, serverConf);
  saveState({
    ...state,
    lastSeenPublicIp: publicIp && isIpv4Host(publicIp) ? publicIp : null,
    lastSeenPublicIpAt: now,
  });
  saveClient(client);

  const enable = systemctl("enable", "--now", unitName(iface));
  if (!enable.ok) {
    // try start alone
    systemctl("start", unitName(iface));
  }
  applyVpnAccessHelper();

  const active = unitActive(iface);
  appendTrace(
    active ? "info" : "warn",
    `WireGuard setup ${active ? "active" : "started with issues"} on ${iface}`,
    "wireguard",
  );

  const serverPub = serverKeys.publicKey;
  const clientConfig = buildClientConf({
    clientPrivateKey: client.privateKey,
    clientAddress: client.address,
    serverPublicKey: serverPub,
    endpoint,
    vpnCidr,
    lanCidr,
  });

  return {
    ok: active,
    active,
    state,
    client: {
      id: client.id,
      name: client.name,
      address: client.address,
      config: clientConfig,
    },
    portForward: {
      proto: "UDP",
      wanPort: listenPort,
      lanIp: lan,
      lanPort: listenPort,
    },
    message: active
      ? "WireGuard is up. Forward UDP on your router, then scan the phone QR."
      : `WireGuard config written but unit not active: ${enable.out}`,
  };
}

/** Adopt an existing /etc/wireguard conf into Home Base state (no key regen). */
export async function adoptWireguard(input: {
  iface?: string;
  endpoint?: string;
}): Promise<Record<string, unknown>> {
  requireRoot();
  const iface = sanitizeIface(input.iface || DEFAULT_IFACE);
  const conf = confPath(iface);
  if (!existsSync(conf)) {
    throw new HttpError(404, `${iface}.conf not found`);
  }
  const parsed = parseServerConf(readFileSync(conf, "utf8"));
  const lan = lanHost() || "";
  const outbound = detectOutboundIface();
  const publicIp = await detectPublicIp();
  const listenPort = parsed.listenPort || DEFAULT_LISTEN_PORT;
  const endpointRaw = (input.endpoint || publicIp || lan).trim();
  const endpointHost = hostOfEndpoint(endpointRaw) || endpointRaw;
  const endpoint = formatEndpoint(endpointHost, listenPort);

  const now = Date.now() / 1000;
  const state: WgState = {
    iface,
    listenPort,
    vpnCidr: DEFAULT_VPN_CIDR,
    serverAddress: parsed.address || DEFAULT_SERVER_ADDR,
    endpoint,
    endpointPinned: endpointShouldPin(input.endpoint, publicIp || ""),
    lanCidr: lan ? lanCidrFromHost(lan) : "192.168.0.0/24",
    lanHost: lan,
    outboundIface: outbound?.iface || "eth0",
    managedByHomebase: true,
    createdAt: now,
    updatedAt: now,
  };

  // Import peer metadata (without private keys — user can add a fresh phone)
  ensureStateDirs();
  for (const peer of parsed.peers) {
    const id = sanitizeClientId(peer.comment || `peer-${peer.publicKey.slice(0, 6)}`);
    if (existsSync(join(clientsDir(), `${id}.json`))) continue;
    const rec: WgClientRecord = {
      id,
      name: peer.comment || id,
      address: peer.allowedIps.includes("/")
        ? peer.allowedIps
        : `${peer.allowedIps}/32`,
      publicKey: peer.publicKey,
      privateKey: "", // unknown — QR unavailable until rotate
      createdAt: now,
    };
    saveClient(rec);
  }
  saveState(state);
  return { ok: true, state, clients: listClientRecords().map((c) => ({
    id: c.id,
    name: c.name,
    hasConfig: Boolean(c.privateKey),
  })) };
}

export function startWireguard(iface?: string): Record<string, unknown> {
  requireRoot();
  const id = sanitizeIface(iface || loadState()?.iface || DEFAULT_IFACE);
  if (!existsSync(confPath(id))) {
    throw new HttpError(404, `${id}.conf not found — run setup first`);
  }
  const r = systemctl("enable", "--now", unitName(id));
  applyVpnAccessHelper();
  const active = unitActive(id);
  appendTrace("info", `WireGuard start ${id} active=${active}`, "wireguard");
  return { ok: active, active, unit: unitName(id), stdout: r.out };
}

export function stopWireguard(iface?: string): Record<string, unknown> {
  requireRoot();
  const id = sanitizeIface(iface || loadState()?.iface || DEFAULT_IFACE);
  const r = systemctl("stop", unitName(id));
  appendTrace("info", `WireGuard stop ${id}`, "wireguard");
  return { ok: r.ok || !unitActive(id), active: unitActive(id), unit: unitName(id), stdout: r.out };
}

export function restartWireguardIface(iface?: string): Record<string, unknown> {
  requireRoot();
  const id = sanitizeIface(iface || loadState()?.iface || DEFAULT_IFACE);
  if (!existsSync(confPath(id))) {
    throw new HttpError(404, `${id}.conf not found`);
  }
  const r = systemctl("restart", unitName(id));
  applyVpnAccessHelper();
  const active = unitActive(id);
  appendTrace("info", `WireGuard restart ${id} active=${active}`, "wireguard");
  return { ok: active, active, unit: unitName(id), stdout: r.out };
}

/**
 * Detection results for client-config refresh. Omit a key to use the live
 * helper. `null` means that lookup failed (stored value is kept).
 */
export type WgNetDetect = {
  publicIp?: string | null;
  lanIp?: string | null;
};

let warnedPublicIpFallback = false;

function warnPublicIpFallbackOnce(): void {
  if (warnedPublicIpFallback) return;
  warnedPublicIpFallback = true;
  appendTrace(
    "warn",
    "WireGuard public IP lookup failed; client config kept the stored endpoint",
    "wireguard",
  );
}

function injectedDetect(
  detect: WgNetDetect | undefined,
  key: "publicIp" | "lanIp",
): { provided: boolean; value: string | null } {
  if (detect && Object.prototype.hasOwnProperty.call(detect, key)) {
    const raw = detect[key];
    const value = raw == null ? "" : String(raw).trim();
    return { provided: true, value: value || null };
  }
  return { provided: false, value: null };
}

/**
 * Recompute endpoint + LAN for a client config and persist them.
 * Does not rewrite the server conf: PostUp names the outbound interface,
 * not the LAN subnet.
 */
async function refreshClientNetwork(
  state: WgState,
  detect?: WgNetDetect,
): Promise<WgState> {
  const lanInjected = injectedDetect(detect, "lanIp");
  const lan = lanInjected.provided ? lanInjected.value : lanIpFromDefaultRoute();
  const lanCidr = lan ? lanCidrFromHost(lan) : state.lanCidr;
  const lanHostIp = lan || state.lanHost;

  // Listen port is source of truth — never keep a stale port from an old endpoint.
  let endpoint = endpointWithListenPort(state.endpoint, state.listenPort);
  if (!isExplicitEndpointOverride(state)) {
    const ipInjected = injectedDetect(detect, "publicIp");
    const lookedUp = ipInjected.provided ? ipInjected.value : await detectPublicIp();
    const publicIp = lookedUp && isIpv4Host(lookedUp) ? lookedUp : null;
    if (publicIp) {
      endpoint = formatEndpoint(publicIp, state.listenPort);
    } else {
      warnPublicIpFallbackOnce();
    }
  }

  if (
    endpoint === state.endpoint &&
    lanCidr === state.lanCidr &&
    lanHostIp === state.lanHost
  ) {
    return state;
  }
  const next: WgState = {
    ...state,
    endpoint,
    lanCidr,
    lanHost: lanHostIp,
    updatedAt: Date.now() / 1000,
  };
  saveState(next);
  return next;
}

export async function addWireguardClient(
  input: {
    name?: string;
    rotateId?: string;
  },
  detect?: WgNetDetect,
): Promise<Record<string, unknown>> {
  requireRoot();
  const state = loadState();
  if (!state) {
    throw new HttpError(400, "WireGuard not managed yet — run setup or adopt first");
  }
  const tools = toolsInstalled();
  if (!tools.wg) throw new HttpError(500, "wg not installed");

  let id: string;
  if (input.rotateId) {
    id = sanitizeClientId(input.rotateId);
    deleteClientFile(id);
  } else {
    id = sanitizeClientId(input.name || `phone-${Date.now().toString(36)}`);
  }

  const existing = listClientRecords().filter((c) => c.id !== id);
  const address = nextClientAddress(
    state.vpnCidr,
    existing.map((c) => c.address),
  );
  const keys = genKeypair();
  const createdAt = Date.now() / 1000;
  const refreshed = await refreshClientNetwork(state, detect);
  const serverPub = serverPublicKeyFromConf(refreshed.iface);
  if (!serverPub) throw new HttpError(500, "could not derive server public key");
  const publicIp =
    detect && Object.prototype.hasOwnProperty.call(detect, "publicIp")
      ? detect.publicIp
      : await detectPublicIp();
  const rec: WgClientRecord = {
    id,
    name: input.name?.trim() || id,
    address,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    createdAt,
    lastIssued: buildClientIssue({
      endpoint: refreshed.endpoint,
      lanCidr: refreshed.lanCidr,
      serverPublicKey: serverPub,
      listenPort: refreshed.listenPort,
      publicIp,
      issuedAt: createdAt,
    }),
  };
  saveClient(rec);
  const stamped: WgState = {
    ...refreshed,
    lastSeenPublicIp:
      publicIp && isIpv4Host(publicIp) ? publicIp : refreshed.lastSeenPublicIp,
    lastSeenPublicIpAt:
      publicIp && isIpv4Host(publicIp)
        ? createdAt
        : refreshed.lastSeenPublicIpAt,
    updatedAt: createdAt,
  };
  rebuildServerConfFromState(stamped);
  saveState(stamped);
  systemctl("reload-or-restart", unitName(stamped.iface));

  const config = buildClientConf({
    clientPrivateKey: rec.privateKey,
    clientAddress: rec.address,
    serverPublicKey: serverPub,
    endpoint: stamped.endpoint,
    vpnCidr: stamped.vpnCidr,
    lanCidr: stamped.lanCidr,
  });
  appendTrace("info", `WireGuard client added: ${rec.id}`, "wireguard");
  return {
    ok: true,
    client: {
      id: rec.id,
      name: rec.name,
      address: rec.address,
      config,
      lastIssued: rec.lastIssued,
      needsReconfigure: false,
    },
  };
}

export async function getWireguardClientConfig(
  clientId: string,
  detect?: WgNetDetect,
): Promise<Record<string, unknown>> {
  const loaded = loadState();
  if (!loaded) throw new HttpError(400, "WireGuard not managed yet");
  const id = sanitizeClientId(clientId);
  const rec = listClientRecords().find((c) => c.id === id);
  if (!rec) throw new HttpError(404, "client not found");
  if (!rec.privateKey) {
    throw new HttpError(
      409,
      "client private key unknown — use rotate to issue a new QR",
    );
  }
  const state = await refreshClientNetwork(loaded, detect);
  const serverPub = serverPublicKeyFromConf(state.iface);
  if (!serverPub) throw new HttpError(500, "could not derive server public key");
  const publicIp =
    detect && Object.prototype.hasOwnProperty.call(detect, "publicIp")
      ? detect.publicIp
      : await detectPublicIp();
  const config = buildClientConf({
    clientPrivateKey: rec.privateKey,
    clientAddress: rec.address,
    serverPublicKey: serverPub,
    endpoint: state.endpoint,
    vpnCidr: state.vpnCidr,
    lanCidr: state.lanCidr,
  });
  const issued = buildClientIssue({
    endpoint: state.endpoint,
    lanCidr: state.lanCidr,
    serverPublicKey: serverPub,
    listenPort: state.listenPort,
    publicIp,
  });
  stampClientIssued(rec, issued);
  if (publicIp && isIpv4Host(publicIp) && state.lastSeenPublicIp !== publicIp) {
    saveState({
      ...state,
      lastSeenPublicIp: publicIp,
      lastSeenPublicIpAt: issued.issuedAt,
      updatedAt: issued.issuedAt,
    });
  }
  return {
    ok: true,
    client: {
      id: rec.id,
      name: rec.name,
      address: rec.address,
      config,
      lastIssued: issued,
      needsReconfigure: false,
    },
  };
}

export function removeWireguardClient(clientId: string): Record<string, unknown> {
  requireRoot();
  const state = loadState();
  if (!state) throw new HttpError(400, "WireGuard not managed yet");
  const id = sanitizeClientId(clientId);
  const before = listClientRecords().length;
  deleteClientFile(id);
  rebuildServerConfFromState({ ...state, updatedAt: Date.now() / 1000 });
  saveState({ ...state, updatedAt: Date.now() / 1000 });
  systemctl("reload-or-restart", unitName(state.iface));
  appendTrace("info", `WireGuard client removed: ${id}`, "wireguard");
  return { ok: true, removed: id, remaining: before - 1 };
}

function clampListenPort(port: number): number {
  const n = Math.floor(Number(port));
  if (!Number.isFinite(n) || n < 1024 || n > 65535) {
    throw new HttpError(400, "listenPort must be an integer from 1024 to 65535");
  }
  return n;
}

function endpointHostOrFallback(state: WgState, endpoint: string): string {
  const fromEp = hostOfEndpoint(endpoint);
  if (fromEp) return fromEp;
  const fromState = hostOfEndpoint(state.endpoint);
  if (fromState) return fromState;
  return state.lanHost || "0.0.0.0";
}

/**
 * Change the UDP listen / WAN forward port. Rewrites wg conf, migrates UFW,
 * updates the stored endpoint port, and restarts the tunnel. Phone configs
 * must be re-downloaded afterward.
 */
export function updateWireguardListenPort(
  listenPort: number,
): Record<string, unknown> {
  const state = loadState();
  if (!state) throw new HttpError(400, "WireGuard not managed yet");
  const port = clampListenPort(listenPort);
  const oldPort = state.listenPort;
  const host = endpointHostOrFallback(state, state.endpoint);
  const nextEndpoint = formatEndpoint(host, port);
  if (port === oldPort && nextEndpoint === state.endpoint) {
    return {
      ok: true,
      changed: false,
      state,
      portForward: {
        proto: "UDP",
        wanPort: port,
        lanIp: state.lanHost,
        lanPort: port,
      },
      message: `Already listening on UDP ${port}`,
    };
  }
  requireRoot();
  const next: WgState = {
    ...state,
    listenPort: port,
    endpoint: nextEndpoint,
    updatedAt: Date.now() / 1000,
  };
  rebuildServerConfFromState(next);
  saveState(next);
  ufwAllowUdp(port);
  if (oldPort !== port) ufwDeleteUdp(oldPort);
  systemctl("reload-or-restart", unitName(next.iface));
  appendTrace(
    "info",
    `WireGuard listen port ${oldPort} → ${port}`,
    "wireguard",
  );
  const risky = ISP_RISKY_UDP_PORTS.has(port);
  return {
    ok: true,
    changed: true,
    state: next,
    portForward: {
      proto: "UDP",
      wanPort: port,
      lanIp: next.lanHost,
      lanPort: port,
    },
    message: risky
      ? `Moved to UDP ${port}. This port is commonly ISP-filtered — prefer ${DEFAULT_LISTEN_PORT}. Update the router forward and re-download every phone QR.`
      : `Moved to UDP ${port}. Update the router forward to UDP ${port} → ${next.lanHost}:${port}, then re-download every phone QR.`,
  };
}

/**
 * Pin a public endpoint. If the endpoint includes a port that differs from
 * the live listen port, the server conf/UFW/tunnel are updated to match
 * (requires root).
 */
export function updateWireguardEndpoint(endpoint: string): Record<string, unknown> {
  const state = loadState();
  if (!state) throw new HttpError(400, "WireGuard not managed yet");
  const ep = endpoint.trim();
  if (!ep) throw new HttpError(400, "endpoint required");
  const host = endpointHostOrFallback(state, ep);
  // Endpoint port (when present) drives the service listen port so they cannot drift.
  const port = ep.includes(":")
    ? clampListenPort(endpointListenPort(ep, state.listenPort))
    : state.listenPort;
  const normalized = formatEndpoint(host, port);
  const portChanged = port !== state.listenPort;

  if (portChanged) {
    requireRoot();
    const oldPort = state.listenPort;
    const next: WgState = {
      ...state,
      listenPort: port,
      endpoint: normalized,
      endpointPinned: true,
      updatedAt: Date.now() / 1000,
    };
    rebuildServerConfFromState(next);
    saveState(next);
    ufwAllowUdp(port);
    ufwDeleteUdp(oldPort);
    systemctl("reload-or-restart", unitName(next.iface));
    appendTrace(
      "info",
      `WireGuard endpoint/listen port ${oldPort} → ${port} (${normalized})`,
      "wireguard",
    );
    return {
      ok: true,
      state: next,
      listenPortChanged: true,
      portForward: {
        proto: "UDP",
        wanPort: port,
        lanIp: next.lanHost,
        lanPort: port,
      },
      message: `Endpoint pinned to ${normalized} and server listen port updated. Update the router forward and re-download phone QRs.`,
    };
  }

  const next = {
    ...state,
    endpoint: normalized,
    endpointPinned: true,
    updatedAt: Date.now() / 1000,
  };
  saveState(next);
  return { ok: true, state: next, listenPortChanged: false };
}

export function uninstallWireguard(input: {
  removePackages?: boolean;
  iface?: string;
}): Record<string, unknown> {
  requireRoot();
  const state = loadState();
  const iface = sanitizeIface(
    input.iface || state?.iface || DEFAULT_IFACE,
  );
  const port = state?.listenPort || DEFAULT_LISTEN_PORT;

  systemctl("disable", "--now", unitName(iface));
  const conf = confPath(iface);
  if (existsSync(conf)) unlinkSync(conf);

  if (existsSync(stateDir())) {
    rmSync(stateDir(), { recursive: true, force: true });
  }
  for (const f of [SYSCTL_FORWARD]) {
    try {
      if (existsSync(f)) unlinkSync(f);
    } catch {
      /* ignore */
    }
  }
  ufwDeleteUdp(port);

  let packages: Record<string, unknown> | null = null;
  if (input.removePackages) {
    const r = run(
      "apt-get",
      ["remove", "-y", "wireguard", "wireguard-tools"],
      {
        timeoutMs: 180_000,
        env: { DEBIAN_FRONTEND: "noninteractive" },
      },
    );
    packages = { ok: r.ok, stdout: r.out.slice(-1_500) };
  }

  appendTrace("warn", `WireGuard uninstalled (${iface})`, "wireguard");
  return {
    ok: true,
    removedConf: conf,
    packagesRemoved: Boolean(input.removePackages),
    packages,
    active: unitActive(iface),
  };
}
