/**
 * WireGuard laptop VPN. Home Base is the only writer of wg0: the server key
 * is generated only when wg0 has none, and a client config is returned only
 * after `wg set` has registered that peer (and the conf and state agree).
 * Daemon start runs `wg syncconf`. State lives under RUNTIME_DIR/wireguard
 * (mode 0600). The server key lives in the wg0 conf (HB_WG_DIR in tests).
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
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
import { RUNTIME_DIR, bindPort, ensureRuntimeDirs } from "./config";
import { installDistroPackage } from "./distro_install";
import type { RouteClientConfig, RouteStatus } from "./remote_routes";
import { listIpv4Interfaces, lanHost, vpnHost } from "./network";
import { decryptSecret, encryptSecret } from "./secrets_vault";
import { appendTrace } from "./trace";

export const DEFAULT_IFACE = "wg0";
export const DEFAULT_LISTEN_PORT = 51820;
export const DEFAULT_VPN_CIDR = "10.6.0.0/24";
export const DEFAULT_SERVER_ADDR = "10.6.0.1/24";

/** Server conf dir; HB_WG_DIR overrides it (tests point it at a temp dir). */
function wgDir(): string {
  return process.env.HB_WG_DIR?.trim() || "/etc/wireguard";
}

const SYSCTL_FORWARD = "/etc/sysctl.d/99-homebase-wireguard.conf";
const SYSCTL_VPN = "/etc/sysctl.d/99-homebase-vpn.conf";

export type WgClientRecord = {
  id: string;
  name: string;
  address: string; // e.g. 10.6.0.2/32
  publicKey: string;
  privateKey: string;
  createdAt: number;
};

export type WgState = {
  iface: string;
  listenPort: number;
  vpnCidr: string;
  serverAddress: string;
  /** host:port of the user-set public endpoint. Empty until they set one. */
  endpoint: string;
  /** Hostname or public address the user saved. Never filled from the LAN. */
  publicHost?: string;
  /** True once the user has saved a public endpoint. */
  endpointPinned?: boolean;
  lanCidr: string;
  /** Legacy cached LAN address. Stripped on load and save. */
  lanHost?: string;
  outboundIface: string;
  managedByHomebase: boolean;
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
  if (process.getuid?.() === 0) return;
  // Tests point HB_WG_DIR at a temp dir. Production /etc/wireguard stays root-only.
  const dir = process.env.HB_WG_DIR?.trim() || "";
  if (process.env.HB_WG_TEST === "1" && dir && dir !== "/etc/wireguard") return;
  throw new HttpError(
    403,
    "WireGuard setup needs root (production homebased runs as root)",
  );
}

function assertWg0(iface: string): string {
  const id = sanitizeIface(iface || DEFAULT_IFACE);
  if (id !== DEFAULT_IFACE) {
    throw new HttpError(400, "Home Base manages wg0 only");
  }
  return id;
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

function chmodTraced(path: string, mode: number, label: string): void {
  try {
    chmodSync(path, mode);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    appendTrace("warn", `WireGuard could not set ${label} mode: ${detail}`, "wireguard");
  }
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

/** Host of "192.0.2.1:51820" or "name:51820". Bracketed IPv6 is returned inside the brackets. */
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

export const PUBLIC_ENDPOINT_PROMPT =
  "Set your public endpoint (hostname or address) first";

const HANDSHAKE_WINDOW_SEC = 180;

export type EndpointHostClass =
  | "public"
  | "name"
  | "private"
  | "loopback"
  | "cgnat"
  | "invalid";

/** Public addresses and hostnames are usable. Private, loopback, and CGNAT are not. */
export function classifyEndpointHost(host: string): EndpointHostClass {
  const h = host.trim().replace(/^\[|\]$/g, "");
  if (!h || /[\s/]/.test(h)) return "invalid";
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return "name";
  const parts = h.split(".").map(Number);
  if (parts.some((n) => n > 255)) return "invalid";
  const a = parts[0] ?? -1;
  const b = parts[1] ?? -1;
  if (a === 127) return "loopback";
  if (a === 0 || a === 10) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 169 && b === 254) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat";
  return "public";
}

function publicHostOf(state: { publicHost?: string; endpoint?: string }): string {
  const raw = (state.publicHost || hostOfEndpoint(state.endpoint || "")).trim();
  const kind = classifyEndpointHost(raw);
  return kind === "public" || kind === "name" ? raw : "";
}

function acceptPublicHost(raw: string): string {
  const host = hostOfEndpoint(raw.trim());
  const kind = classifyEndpointHost(host);
  if (kind === "public" || kind === "name") return host;
  if (kind === "private" || kind === "loopback" || kind === "cgnat") {
    throw new HttpError(
      400,
      "That address is private, loopback, or CGNAT. Set a public hostname or address.",
    );
  }
  throw new HttpError(400, PUBLIC_ENDPOINT_PROMPT);
}

function storedPublicEndpoint(state: WgState): string {
  const host = publicHostOf(state);
  if (!host) return "";
  const port =
    state.listenPort === 51821
      ? DEFAULT_LISTEN_PORT
      : state.listenPort || DEFAULT_LISTEN_PORT;
  return `${host}:${port}`;
}

/** Drop a cached LAN address. Keep only a user-set public host or DDNS name. */
function withoutCachedLan(state: WgState): WgState {
  const host = publicHostOf(state);
  const next: WgState = {
    ...state,
    publicHost: host,
    endpoint: storedPublicEndpoint({ ...state, publicHost: host }),
    endpointPinned: Boolean(host),
    lanCidr: "",
  };
  delete next.lanHost;
  return next;
}

function reachabilityHint(
  clients: { publicKey: string; createdAt: number }[],
  peers: { publicKey: string; latestHandshake: number | null }[],
  listenPort: number,
): string | null {
  if (!clients.length) return null;
  const now = Date.now() / 1000;
  const byKey = new Map(peers.map((peer) => [peer.publicKey, peer]));
  const waiting = clients.some((client) => {
    const handshake = byKey.get(client.publicKey)?.latestHandshake ?? 0;
    const never = !handshake;
    const young = now - client.createdAt <= HANDSHAKE_WINDOW_SEC;
    const quiet = !handshake || now - handshake > HANDSHAKE_WINDOW_SEC;
    return never || (young && quiet);
  });
  if (!waiting) return null;
  return `UDP ${listenPort} must be reachable from the internet. Use Tailscale if it is not.`;
}

/**
 * Public resolvers for a client when nothing is listening on the tunnel.
 * Never written into the server wg0 [Interface]: wg-quick would replace the laptop resolver.
 */
export const PUBLIC_CLIENT_DNS = "1.1.1.1, 8.8.8.8";

/** Drop `DNS=` from a server [Interface] only. Peer sections are left as they are. */
export function stripInterfaceDns(text: string): { text: string; stripped: boolean } {
  let section = "";
  let stripped = false;
  const kept: string[] = [];
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed === "[Interface]") section = "interface";
    else if (trimmed.startsWith("[") && trimmed.endsWith("]")) section = trimmed;
    if (section === "interface" && /^DNS\s*=/i.test(trimmed)) {
      stripped = true;
      continue;
    }
    kept.push(raw);
  }
  if (!stripped) return { text, stripped: false };
  const next = kept.join("\n");
  return { text: next.endsWith("\n") ? next : `${next}\n`, stripped: true };
}

function hostIsLocal(host: string): boolean {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && entry.address === host) return true;
    }
  }
  return false;
}

function dnsPortOpen(host: string): Promise<boolean> {
  // A connect that leaves via the default route is not a resolver on the tunnel.
  if (!hostIsLocal(host)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    const socket = createConnection({ host, port: 53 });
    socket.setTimeout(300);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

let tunnelDnsProbe: (host: string) => Promise<boolean> = dnsPortOpen;

/** Tests substitute the port-53 check. Production uses a short TCP connect. */
export function _setTunnelDnsProbeForTests(probe: ((host: string) => Promise<boolean>) | null): void {
  tunnelDnsProbe = probe || dnsPortOpen;
}

/**
 * The WireGuard address when something accepts port 53 there.
 * Otherwise null, and the client config uses the public resolvers.
 */
export async function tunnelResolver(serverAddress: string): Promise<string | null> {
  const host = serverAddress.split("/")[0]?.trim() || "";
  if (!host) return null;
  if (await tunnelDnsProbe(host)) return host;
  return null;
}

export function clientDnsValue(tunnelDns: string | null): string {
  if (tunnelDns) return tunnelDns;
  appendTrace(
    "warn",
    "WireGuard client DNS fell back to public resolvers",
    "wireguard",
  );
  return PUBLIC_CLIENT_DNS;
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
  const text = `${lines.join("\n").trim()}\n`;
  if (stripInterfaceDns(text).stripped) {
    throw new HttpError(500, "server WireGuard config must not set DNS");
  }
  return text;
}

export function buildClientConf(opts: {
  clientPrivateKey: string;
  clientAddress: string;
  serverPublicKey: string;
  endpoint: string;
  vpnCidr: string;
  lanCidr: string;
  /** Null omits DNS. Omit the field to use the public resolvers. */
  dns?: string | null;
}): string {
  const allowed = [opts.vpnCidr, opts.lanCidr].filter(Boolean).join(", ");
  const dns = opts.dns === undefined ? PUBLIC_CLIENT_DNS : opts.dns;
  const lines = [
    "[Interface]",
    `PrivateKey = ${opts.clientPrivateKey}`,
    `Address = ${opts.clientAddress}`,
  ];
  if (dns) lines.push(`DNS = ${dns}`);
  lines.push(
    "",
    "[Peer]",
    `PublicKey = ${opts.serverPublicKey}`,
    `Endpoint = ${opts.endpoint}`,
    `AllowedIPs = ${allowed}`,
    "PersistentKeepalive = 25",
    "",
  );
  return lines.join("\n");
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
  chmodTraced(stateDir(), 0o700, "the state directory");
  chmodTraced(clientsDir(), 0o700, "the client directory");
}

export function loadState(): WgState | null {
  try {
    if (!existsSync(statePath())) return null;
    return withoutCachedLan(JSON.parse(readFileSync(statePath(), "utf8")) as WgState);
  } catch {
    return null;
  }
}

function saveState(state: WgState): void {
  ensureStateDirs();
  const stored = withoutCachedLan(state);
  writeFileSync(statePath(), `${JSON.stringify(stored, null, 2)}\n`, {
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
  const found = spawnSync("which", [bin], {
    encoding: "utf8",
    env: process.env,
    timeout: 2_000,
  });
  if (found.status === 0) return true;
  // `which` itself is missing. A stripped PATH can still use the known location.
  const missingWhich = (found.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  if (!missingWhich) return false;
  return fallbackPaths.some((path) => existsSync(path));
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
  text = stripInterfaceDns(text).text;
  mkdirSync(wgDir(), { recursive: true, mode: 0o700 });
  chmodTraced(wgDir(), 0o700, "the config directory");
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

function allowedIps(address: string): string {
  return address.includes("/") ? address : `${address}/32`;
}

function publicKeyOfPrivate(privateKey: string): string | null {
  const pub = spawnSync("wg", ["pubkey"], {
    encoding: "utf8",
    input: `${privateKey}\n`,
    timeout: 5_000,
  });
  return pub.status === 0 ? (pub.stdout || "").trim() || null : null;
}

export function serverKeyFingerprint(publicKey: string): string {
  return createHash("sha256").update(publicKey).digest("hex").slice(0, 16);
}

function registerPeerLive(iface: string, publicKey: string, address: string): void {
  const set = run("wg", [
    "set",
    iface,
    "peer",
    publicKey,
    "allowed-ips",
    allowedIps(address),
  ]);
  if (!set.ok) {
    throw new HttpError(
      500,
      `WireGuard did not register the peer: ${set.out || "wg set failed"}`,
    );
  }
}

/** Live `wg set`, then wg0.conf and the state file. Rolls back the live peer if the write fails. */
function commitPeer(state: WgState, rec: WgClientRecord): void {
  const iface = assertWg0(state.iface);
  const path = confPath(iface);
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  const priv = readServerPrivateKey(iface);
  if (!priv) throw new HttpError(500, "server private key missing");
  const others = listClientRecords().filter(
    (c) => c.id !== rec.id && c.publicKey !== rec.publicKey,
  );
  const listenPort = state.listenPort === 51821 ? DEFAULT_LISTEN_PORT : state.listenPort;
  const text = buildServerConf({
    serverPrivateKey: priv,
    serverAddress: state.serverAddress,
    listenPort,
    outboundIface: state.outboundIface,
    iface,
    peers: [...others, rec].map((c) => ({
      publicKey: c.publicKey,
      address: allowedIps(c.address),
      name: c.name,
    })),
  });
  const already = Boolean(before?.includes(`PublicKey = ${rec.publicKey}`));
  registerPeerLive(iface, rec.publicKey, rec.address);
  try {
    writeServerConf(iface, text);
    saveClient(rec);
    saveState({ ...state, listenPort, updatedAt: Date.now() / 1000 });
    if (readServerPrivateKey(iface) !== priv) {
      throw new HttpError(500, "refusing to change the WireGuard server key");
    }
  } catch (err) {
    if (!already) run("wg", ["set", iface, "peer", rec.publicKey, "remove"]);
    if (before != null) writeServerConf(iface, before);
    throw err;
  }
}

function stripConfForSync(text: string): string {
  const parsed = parseServerConf(text);
  if (!parsed.privateKey) throw new HttpError(500, "server private key missing");
  const lines = ["[Interface]", `PrivateKey = ${parsed.privateKey}`];
  if (parsed.listenPort) lines.push(`ListenPort = ${parsed.listenPort}`);
  lines.push("");
  for (const peer of parsed.peers) {
    lines.push("[Peer]");
    if (peer.comment) lines.push(`# ${peer.comment}`);
    lines.push(`PublicKey = ${peer.publicKey}`);
    lines.push(`AllowedIPs = ${peer.allowedIps}`);
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

export function syncWireguardConf(iface: string): { ok: boolean; out: string } {
  const id = assertWg0(iface);
  const path = confPath(id);
  if (!existsSync(path)) return { ok: false, out: `${id}.conf not found` };
  const stripped = stripConfForSync(readFileSync(path, "utf8"));
  ensureStateDirs();
  const tmp = join(stateDir(), `${id}.syncconf`);
  writeFileSync(tmp, stripped, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  try {
    return run("wg", ["syncconf", id, tmp]);
  } finally {
    try {
      unlinkSync(tmp);
    } catch (err) {
      appendTrace(
        "warn",
        `could not remove the WireGuard sync file: ${err instanceof Error ? err.message : String(err)}`,
        "wireguard",
      );
    }
  }
}

export type WgPeerHealth = {
  publicKey: string;
  allowedIps: string | null;
  latestHandshake: number | null;
  rxBytes: number | null;
  txBytes: number | null;
};

export type WgHealth = {
  configured: boolean;
  active: boolean;
  serverPublicKey: string | null;
  fingerprint: string | null;
  listenPort: number | null;
  peers: WgPeerHealth[];
  mismatch: string[];
  error: string | null;
};

function parseWgDump(text: string): {
  publicKey: string | null;
  listenPort: number | null;
  peers: WgPeerHealth[];
} {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return { publicKey: null, listenPort: null, peers: [] };
  const iface = lines[0]!.split("\t");
  // Column 0 is the interface private key. It is never returned.
  const peers = lines.slice(1).map((line) => {
    const field = line.split("\t");
    const handshake = Number(field[4]);
    const rx = Number(field[5]);
    const tx = Number(field[6]);
    return {
      publicKey: field[0] || "",
      allowedIps: field[3] || null,
      latestHandshake: Number.isFinite(handshake) ? handshake : null,
      rxBytes: Number.isFinite(rx) ? rx : null,
      txBytes: Number.isFinite(tx) ? tx : null,
    };
  }).filter((peer) => peer.publicKey);
  return {
    publicKey: iface[1] || null,
    listenPort: Number(iface[2]) || null,
    peers,
  };
}

export function peerMismatch(opts: {
  conf: string[];
  state: string[];
  live: string[] | null;
  listenPort: number | null;
}): string[] {
  const msgs: string[] = [];
  if (opts.listenPort && opts.listenPort !== DEFAULT_LISTEN_PORT) {
    msgs.push(
      `WireGuard is listening on UDP ${opts.listenPort}; Home Base uses ${DEFAULT_LISTEN_PORT}`,
    );
  }
  const conf = new Set(opts.conf);
  const state = new Set(opts.state);
  for (const key of state) {
    if (!conf.has(key)) msgs.push(`peer ${key} is in Home Base state but not wg0.conf`);
  }
  for (const key of conf) {
    if (!state.has(key)) msgs.push(`peer ${key} is in wg0.conf but not Home Base state`);
  }
  if (opts.live) {
    const live = new Set(opts.live);
    for (const key of conf) {
      if (!live.has(key)) msgs.push(`peer ${key} is in wg0.conf but not live`);
    }
    for (const key of live) {
      if (!conf.has(key)) msgs.push(`peer ${key} is live but not in wg0.conf`);
    }
  }
  return msgs;
}

export function wireguardHealthDetail(): WgHealth {
  const iface = DEFAULT_IFACE;
  const configured = existsSync(confPath(iface));
  if (!configured) {
    return {
      configured: false,
      active: false,
      serverPublicKey: null,
      fingerprint: null,
      listenPort: null,
      peers: [],
      mismatch: [],
      error: null,
    };
  }
  let confPeers: { publicKey: string; allowedIps: string }[] = [];
  let listenPort: number | null = null;
  let serverPublicKey: string | null = null;
  try {
    const parsed = parseServerConf(readFileSync(confPath(iface), "utf8"));
    listenPort = parsed.listenPort;
    confPeers = parsed.peers.map((peer) => ({
      publicKey: peer.publicKey,
      allowedIps: peer.allowedIps,
    }));
    if (parsed.privateKey) serverPublicKey = publicKeyOfPrivate(parsed.privateKey);
  } catch (err) {
    return {
      configured: true,
      active: false,
      serverPublicKey: null,
      fingerprint: null,
      listenPort: null,
      peers: [],
      mismatch: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const dump = run("wg", ["show", iface, "dump"], { timeoutMs: 5_000 });
  const live = dump.ok ? parseWgDump(dump.out) : null;
  if (live?.publicKey) serverPublicKey = live.publicKey;
  if (live?.listenPort) listenPort = live.listenPort;
  const stateKeys = listClientRecords().map((client) => client.publicKey);
  const mismatch = peerMismatch({
    conf: confPeers.map((peer) => peer.publicKey),
    state: stateKeys,
    live: live ? live.peers.map((peer) => peer.publicKey) : null,
    listenPort,
  });
  const peers: WgPeerHealth[] = live
    ? live.peers
    : confPeers.map((peer) => ({
        publicKey: peer.publicKey,
        allowedIps: peer.allowedIps,
        latestHandshake: null,
        rxBytes: null,
        txBytes: null,
      }));
  return {
    configured: true,
    active: Boolean(live),
    serverPublicKey,
    fingerprint: serverPublicKey ? serverKeyFingerprint(serverPublicKey) : null,
    listenPort,
    peers,
    mismatch,
    error: live ? null : dump.out || "wg0 is not up",
  };
}

function peerFileId(publicKey: string, comment: string): string {
  const fromComment = comment.trim() ? sanitizeClientId(comment) : "";
  if (fromComment && !existsSync(join(clientsDir(), `${fromComment}.json`))) {
    return fromComment;
  }
  const compact = publicKey.replace(/[^a-zA-Z0-9]/g, "").slice(0, 10).toLowerCase();
  return sanitizeClientId(`peer-${compact || "key"}`);
}

export type WgReconcile = WgHealth & {
  ok: boolean;
  serverKeyUnchanged: boolean;
  portNormalized: boolean;
};

/** Union conf and state peers, keep the server key, then `wg syncconf` when wg0 is up. */
export function reconcileWireguardPeers(): WgReconcile {
  const iface = DEFAULT_IFACE;
  const path = confPath(iface);
  if (!existsSync(path)) {
    return {
      ...wireguardHealthDetail(),
      ok: true,
      serverKeyUnchanged: true,
      portNormalized: false,
    };
  }
  repairServerDns(iface);
  const original = readFileSync(path, "utf8");
  const parsed = parseServerConf(original);
  const originalKey = parsed.privateKey;
  if (!originalKey) {
    const health = wireguardHealthDetail();
    return {
      ...health,
      ok: false,
      serverKeyUnchanged: false,
      portNormalized: false,
      error: "server private key missing",
    };
  }
  let port = parsed.listenPort || DEFAULT_LISTEN_PORT;
  const portNormalized = port === 51821;
  if (portNormalized) port = DEFAULT_LISTEN_PORT;

  const state = loadState();
  const byKey = new Map<string, { publicKey: string; address: string; name: string }>();
  for (const peer of parsed.peers) {
    byKey.set(peer.publicKey, {
      publicKey: peer.publicKey,
      address: allowedIps(peer.allowedIps),
      name: peer.comment || peerFileId(peer.publicKey, ""),
    });
  }
  for (const client of listClientRecords()) {
    if (!byKey.has(client.publicKey)) {
      byKey.set(client.publicKey, {
        publicKey: client.publicKey,
        address: allowedIps(client.address),
        name: client.name,
      });
    }
  }
  ensureStateDirs();
  const known = new Set(listClientRecords().map((client) => client.publicKey));
  const now = Date.now() / 1000;
  for (const peer of byKey.values()) {
    if (known.has(peer.publicKey)) continue;
    const id = peerFileId(peer.publicKey, peer.name);
    saveClient({
      id,
      name: peer.name || id,
      address: allowedIps(peer.address),
      publicKey: peer.publicKey,
      privateKey: "",
      createdAt: now,
    });
  }

  const outbound = state?.outboundIface || detectOutboundIface()?.iface || "eth0";
  const nextText = buildServerConf({
    serverPrivateKey: originalKey,
    serverAddress: state?.serverAddress || parsed.address || DEFAULT_SERVER_ADDR,
    listenPort: port,
    outboundIface: outbound,
    iface,
    peers: [...byKey.values()].map((peer) => ({
      publicKey: peer.publicKey,
      address: peer.address,
      name: peer.name,
    })),
  });
  if (nextText !== original) {
    writeServerConf(iface, nextText);
    if (readServerPrivateKey(iface) !== originalKey) {
      writeServerConf(iface, original);
      throw new HttpError(500, "refusing to change the WireGuard server key");
    }
  }

  // Read the LAN address at boot and do not store it.
  lanHost();
  const host = state ? publicHostOf(state) : "";
  const endpoint = host ? `${host}:${port}` : "";
  const base: WgState = state || {
    iface,
    listenPort: port,
    vpnCidr: DEFAULT_VPN_CIDR,
    serverAddress: parsed.address || DEFAULT_SERVER_ADDR,
    endpoint,
    publicHost: host,
    endpointPinned: Boolean(host),
    lanCidr: "",
    outboundIface: outbound,
    managedByHomebase: true,
    createdAt: now,
    updatedAt: now,
  };
  saveState({
    ...base,
    listenPort: port,
    publicHost: host,
    endpoint,
    updatedAt: now,
  });

  const show = run("wg", ["show", iface], { timeoutMs: 5_000 });
  let error: string | null = null;
  let ok = true;
  if (!show.ok) {
    ok = false;
    error = show.out || "wg0 is not up";
  } else {
    const sync = syncWireguardConf(iface);
    if (!sync.ok) {
      ok = false;
      error = sync.out || "wg syncconf failed";
    }
  }
  const health = wireguardHealthDetail();
  return {
    ...health,
    ok: ok && !health.error,
    serverKeyUnchanged: readServerPrivateKey(iface) === originalKey,
    portNormalized,
    error: error || health.error,
  };
}

/** Undo wg-quick's resolvconf / systemd-resolved DNS for this interface. Does not restart homebased. */
function clearResolverHook(iface: string): void {
  const removed = [
    run("resolvconf", ["-d", iface], { timeoutMs: 5_000 }),
    run("resolvectl", ["revert", iface], { timeoutMs: 5_000 }),
    run("systemd-resolve", ["--revert", iface], { timeoutMs: 5_000 }),
  ];
  if (removed.some((result) => result.ok)) return;
  appendTrace(
    "warn",
    `WireGuard ${iface} resolver hook was not cleared; resolvconf, resolvectl, and systemd-resolve did not succeed`,
    "wireguard",
  );
}

/**
 * If wg0.conf [Interface] has DNS=, delete those lines and drop the live resolver hook.
 * The rest of the file stays. homebased is not restarted.
 */
export function repairServerDns(iface?: string): { stripped: boolean } {
  const id = assertWg0(iface || DEFAULT_IFACE);
  const path = confPath(id);
  if (!existsSync(path)) return { stripped: false };
  const original = readFileSync(path, "utf8");
  const stripped = stripInterfaceDns(original);
  if (!stripped.stripped) return { stripped: false };
  clearResolverHook(id);
  writeFileSync(path, stripped.text, { mode: 0o600 });
  chmodTraced(path, 0o600, "the server config");
  appendTrace("info", `WireGuard ${id} DNS line removed from the server interface`, "wireguard");
  return { stripped: true };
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
  fingerprint: string | null;
  listenPort: number | null;
  peerCount: number;
  mismatch: string[];
} {
  const tools = toolsInstalled();
  const installed = tools.wg && tools.wgQuick;
  const state = loadState();
  const iface =
    state?.iface ||
    (existsSync(confPath(DEFAULT_IFACE)) ? DEFAULT_IFACE : null);
  const configured = Boolean(iface && existsSync(confPath(iface)));
  const active = configured && iface ? unitActive(iface) : false;
  const detail = configured ? wireguardHealthDetail() : null;
  return {
    installed,
    configured,
    active,
    iface,
    host: active ? vpnHost() : null,
    fingerprint: detail?.fingerprint ?? null,
    listenPort: detail?.listenPort ?? null,
    peerCount: detail?.peers.length ?? 0,
    mismatch: detail?.mismatch ?? [],
  };
}

export async function wireguardStatus(opts?: {
  readLan?: () => string | null;
}): Promise<Record<string, unknown>> {
  const tools = toolsInstalled();
  const installed = tools.wg && tools.wgQuick;
  const state = loadState();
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
  const lan = lanHost(opts?.readLan);
  const outbound = detectOutboundIface();
  const port = state?.listenPort || DEFAULT_LISTEN_PORT;
  const publicHost = state ? publicHostOf(state) : "";
  const publicEndpoint = publicHost ? `${publicHost}:${port}` : null;
  const clients = listClientRecords().map((c) => ({
    id: c.id,
    name: c.name,
    address: c.address,
    publicKey: c.publicKey,
    createdAt: c.createdAt,
    hasConfig: Boolean(c.privateKey),
  }));
  const health = wireguardHealthDetail();

  const access = {
    lanHost: lan,
    vpnHost: vpnHost(),
    publicEndpoint,
    publicEndpointSource: publicHost ? ("configured" as const) : null,
    publicEndpointError: publicHost ? null : PUBLIC_ENDPOINT_PROMPT,
    suggestedEndpoint: publicEndpoint,
    outboundIface: outbound?.iface ?? null,
    lanCidr: lan ? lanCidrFromHost(lan) : null,
    dns: PUBLIC_CLIENT_DNS,
    reachabilityHint: reachabilityHint(clients, health.peers, port),
  };

  const portForward = {
    proto: "UDP",
    wanPort: port,
    lanIp: lan,
    lanPort: port,
  };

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
    health,
  };
}

export function installWireguardPackages(
  elevate: "pkexec" | "sudo" | "none" = "pkexec",
  onLine?: (line: string) => void,
) {
  return installDistroPackage(
    {
      binary: "wg",
      packages: ["wireguard-tools"],
      keyUrl: null,
      repoLine: null,
      brewPackage: "wireguard-tools",
      versionArgs: ["--version"],
      elevate,
    },
    onLine,
  );
}

export async function setupWireguard(input: {
  endpoint?: string;
  listenPort?: number;
  iface?: string;
  clientName?: string;
  vpnCidr?: string;
  force?: boolean;
  /** Explicit confirmation. Without this, an existing server key is kept. */
  rotateServerKey?: boolean;
}): Promise<Record<string, unknown>> {
  requireRoot();
  const tools = toolsInstalled();
  if (!tools.wg || !tools.wgQuick) {
    const installed = await installWireguardPackages("none");
    if (!installed.ok) {
      throw new HttpError(500, installed.error || "WireGuard install failed");
    }
  }

  const iface = assertWg0(input.iface || DEFAULT_IFACE);
  const requestedPort = Number(input.listenPort) || DEFAULT_LISTEN_PORT;
  if (requestedPort !== DEFAULT_LISTEN_PORT && requestedPort !== 51821) {
    throw new HttpError(
      400,
      `Home Base WireGuard listens on UDP ${DEFAULT_LISTEN_PORT}`,
    );
  }
  const listenPort = DEFAULT_LISTEN_PORT;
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
  const liveLan = lanHost();
  const publicHost = input.endpoint?.trim() ? acceptPublicHost(input.endpoint) : "";
  const endpoint = publicHost ? `${publicHost}:${listenPort}` : "";

  const existingKey = readServerPrivateKey(iface);
  let serverKeys: { privateKey: string; publicKey: string };
  if (input.rotateServerKey === true) {
    serverKeys = genKeypair();
  } else if (existingKey) {
    const publicKey = publicKeyOfPrivate(existingKey);
    if (!publicKey) {
      throw new HttpError(500, "could not read the existing WireGuard server key");
    }
    serverKeys = { privateKey: existingKey, publicKey };
  } else {
    serverKeys = genKeypair();
  }
  const priorClients = listClientRecords();
  const clientName = sanitizeClientId(input.clientName || "phone");
  const clientKeys = priorClients.length === 0 ? genKeypair() : null;
  const clientAddress =
    priorClients.length === 0
      ? nextClientAddress(vpnCidr, [])
      : priorClients[0]!.address;
  const lanCidr = liveLan ? lanCidrFromHost(liveLan) : "";

  const now = Date.now() / 1000;
  const state: WgState = {
    iface,
    listenPort,
    vpnCidr,
    serverAddress,
    endpoint,
    publicHost,
    endpointPinned: Boolean(publicHost),
    lanCidr: "",
    outboundIface: outbound.iface,
    managedByHomebase: true,
    createdAt: now,
    updatedAt: now,
  };

  const client: WgClientRecord | null = clientKeys
    ? {
        id: clientName,
        name: clientName,
        address: clientAddress,
        publicKey: clientKeys.publicKey,
        privateKey: clientKeys.privateKey,
        createdAt: now,
      }
    : null;

  const peers = [
    ...priorClients.map((existing) => ({
      publicKey: existing.publicKey,
      address: existing.address,
      name: existing.name,
    })),
    ...(client
      ? [{ publicKey: client.publicKey, address: client.address, name: client.name }]
      : []),
  ];
  const serverConf = buildServerConf({
    serverPrivateKey: serverKeys.privateKey,
    serverAddress,
    listenPort,
    outboundIface: outbound.iface,
    iface,
    peers,
  });

  enableIpForward();
  repairServerDns(iface);
  ufwAllowUdp(listenPort);
  const previousConf = existsSync(confPath(iface))
    ? readFileSync(confPath(iface), "utf8")
    : null;
  writeServerConf(iface, serverConf);
  if (readServerPrivateKey(iface) !== serverKeys.privateKey) {
    if (previousConf != null) writeServerConf(iface, previousConf);
    throw new HttpError(500, "refusing to change the WireGuard server key");
  }
  saveState(state);
  if (client) saveClient(client);

  const enable = systemctl("enable", "--now", unitName(iface));
  if (!enable.ok) systemctl("start", unitName(iface));
  applyVpnAccessHelper();

  const active = unitActive(iface);
  if (!active) {
    appendTrace("warn", `WireGuard setup did not start ${iface}: ${enable.out}`, "wireguard");
    throw new HttpError(500, `WireGuard did not start: ${enable.out || "unit not active"}`);
  }
  const sync = syncWireguardConf(iface);
  if (!sync.ok) {
    appendTrace("warn", `WireGuard syncconf failed: ${sync.out}`, "wireguard");
    throw new HttpError(500, `WireGuard peers were not synced: ${sync.out || "wg syncconf failed"}`);
  }
  appendTrace("info", `WireGuard setup active on ${iface}`, "wireguard");

  const serverPub = serverKeys.publicKey;
  const issued =
    client && endpoint
      ? buildClientConf({
          clientPrivateKey: client.privateKey,
          clientAddress: client.address,
          serverPublicKey: serverPub,
          endpoint,
          vpnCidr,
          lanCidr,
          dns: clientDnsValue(await tunnelResolver(serverAddress)),
        })
      : null;

  return {
    ok: true,
    active: true,
    state,
    rotatedServerKey: input.rotateServerKey === true,
    client: client
      ? {
          id: client.id,
          name: client.name,
          address: client.address,
          config: issued,
        }
      : null,
    portForward: {
      proto: "UDP",
      wanPort: listenPort,
      lanIp: liveLan,
      lanPort: listenPort,
    },
    message: endpoint
      ? "WireGuard is up. Phone configs use the public endpoint you saved."
      : PUBLIC_ENDPOINT_PROMPT,
  };
}

/** Adopt an existing /etc/wireguard conf into Home Base state (no key regen). */
export async function adoptWireguard(input: {
  iface?: string;
  endpoint?: string;
}): Promise<Record<string, unknown>> {
  requireRoot();
  const iface = assertWg0(input.iface || DEFAULT_IFACE);
  const conf = confPath(iface);
  if (!existsSync(conf)) {
    throw new HttpError(404, `${iface}.conf not found`);
  }
  const parsed = parseServerConf(readFileSync(conf, "utf8"));
  lanHost();
  const outbound = detectOutboundIface();
  const listenPort =
    parsed.listenPort === 51821 || !parsed.listenPort
      ? DEFAULT_LISTEN_PORT
      : parsed.listenPort;
  const publicHost = input.endpoint?.trim() ? acceptPublicHost(input.endpoint) : "";
  const endpoint = publicHost ? `${publicHost}:${listenPort}` : "";

  const now = Date.now() / 1000;
  const state: WgState = {
    iface,
    listenPort,
    vpnCidr: DEFAULT_VPN_CIDR,
    serverAddress: parsed.address || DEFAULT_SERVER_ADDR,
    endpoint,
    publicHost,
    endpointPinned: Boolean(publicHost),
    lanCidr: "",
    outboundIface: outbound?.iface || "eth0",
    managedByHomebase: true,
    createdAt: now,
    updatedAt: now,
  };

  saveState(state);
  const reconciled = reconcileWireguardPeers();
  return {
    ok: reconciled.ok,
    error: reconciled.error,
    state: loadState(),
    clients: listClientRecords().map((c) => ({
      id: c.id,
      name: c.name,
      hasConfig: Boolean(c.privateKey),
    })),
  };
}

export function startWireguard(iface?: string): Record<string, unknown> {
  requireRoot();
  const id = assertWg0(iface || loadState()?.iface || DEFAULT_IFACE);
  if (!existsSync(confPath(id))) {
    throw new HttpError(404, `${id}.conf not found — run setup first`);
  }
  repairServerDns(id);
  const r = systemctl("enable", "--now", unitName(id));
  applyVpnAccessHelper();
  const active = unitActive(id);
  if (!active) {
    appendTrace("warn", `WireGuard start ${id} failed: ${r.out}`, "wireguard");
    throw new HttpError(500, `WireGuard did not start: ${r.out || "unit not active"}`);
  }
  const sync = syncWireguardConf(id);
  if (!sync.ok) {
    appendTrace("warn", `WireGuard syncconf failed: ${sync.out}`, "wireguard");
    throw new HttpError(500, `WireGuard peers were not synced: ${sync.out || "wg syncconf failed"}`);
  }
  appendTrace("info", `WireGuard start ${id} active=${active}`, "wireguard");
  return { ok: true, active, unit: unitName(id), stdout: r.out };
}

export function stopWireguard(iface?: string): Record<string, unknown> {
  requireRoot();
  const id = assertWg0(iface || loadState()?.iface || DEFAULT_IFACE);
  const r = systemctl("stop", unitName(id));
  appendTrace("info", `WireGuard stop ${id}`, "wireguard");
  return { ok: r.ok || !unitActive(id), active: unitActive(id), unit: unitName(id), stdout: r.out };
}

export function restartWireguardIface(iface?: string): Record<string, unknown> {
  requireRoot();
  const id = assertWg0(iface || loadState()?.iface || DEFAULT_IFACE);
  if (!existsSync(confPath(id))) {
    throw new HttpError(404, `${id}.conf not found`);
  }
  repairServerDns(id);
  const r = systemctl("restart", unitName(id));
  applyVpnAccessHelper();
  const active = unitActive(id);
  if (!active) {
    appendTrace("warn", `WireGuard restart ${id} failed: ${r.out}`, "wireguard");
    throw new HttpError(500, `WireGuard did not start: ${r.out || "unit not active"}`);
  }
  const sync = syncWireguardConf(id);
  if (!sync.ok) {
    throw new HttpError(500, `WireGuard peers were not synced: ${sync.out || "wg syncconf failed"}`);
  }
  appendTrace("info", `WireGuard restart ${id} active=${active}`, "wireguard");
  return { ok: true, active, unit: unitName(id), stdout: r.out };
}

function clientTunnelEndpoint(state: WgState, lanIp: string | null): { endpoint: string; lanCidr: string } {
  const endpoint = storedPublicEndpoint(state);
  if (!endpoint) throw new HttpError(400, PUBLIC_ENDPOINT_PROMPT);
  const lan = (lanIp || lanHost() || "").trim();
  const kind = lan ? classifyEndpointHost(lan) : "invalid";
  const lanCidr =
    lan && kind !== "invalid" ? lanCidrFromHost(lan) : "";
  return { endpoint, lanCidr };
}

export async function addWireguardClient(
  input: {
    name?: string;
    rotateId?: string;
  },
  lan?: { lanIp?: string | null },
): Promise<Record<string, unknown>> {
  requireRoot();
  const state = loadState();
  if (!state) {
    throw new HttpError(400, "WireGuard not managed yet — run setup or adopt first");
  }
  const tools = toolsInstalled();
  if (!tools.wg) throw new HttpError(500, "wg not installed");

  let id: string;
  let previous: WgClientRecord | null = null;
  if (input.rotateId) {
    id = sanitizeClientId(input.rotateId);
    previous = listClientRecords().find((c) => c.id === id) || null;
  } else {
    id = sanitizeClientId(input.name || `phone-${Date.now().toString(36)}`);
  }

  const existing = listClientRecords().filter((c) => c.id !== id);
  const address = nextClientAddress(
    state.vpnCidr,
    existing.map((c) => c.address),
  );
  const keys = genKeypair();
  const rec: WgClientRecord = {
    id,
    name: input.name?.trim() || id,
    address,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    createdAt: Date.now() / 1000,
  };
  const tunnel = clientTunnelEndpoint(state, lan?.lanIp ?? null);
  const stamped = { ...state, updatedAt: Date.now() / 1000 };
  commitPeer(stamped, rec);
  if (previous && previous.publicKey !== rec.publicKey) {
    const removed = run("wg", ["set", stamped.iface, "peer", previous.publicKey, "remove"]);
    if (!removed.ok) {
      throw new HttpError(
        500,
        `replaced peer was not removed: ${removed.out || "wg set remove failed"}`,
      );
    }
  }

  const serverPub = serverPublicKeyFromConf(stamped.iface);
  if (!serverPub) throw new HttpError(500, "could not derive server public key");
  const config = buildClientConf({
    clientPrivateKey: rec.privateKey,
    clientAddress: rec.address,
    serverPublicKey: serverPub,
    endpoint: tunnel.endpoint,
    vpnCidr: stamped.vpnCidr,
    lanCidr: tunnel.lanCidr,
    dns: clientDnsValue(await tunnelResolver(stamped.serverAddress)),
  });
  appendTrace("info", `WireGuard client added: ${rec.id}`, "wireguard");
  return {
    ok: true,
    client: {
      id: rec.id,
      name: rec.name,
      address: rec.address,
      config,
    },
  };
}

export async function getWireguardClientConfig(
  clientId: string,
  lan?: { lanIp?: string | null },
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
  const tunnel = clientTunnelEndpoint(loaded, lan?.lanIp ?? null);
  commitPeer(loaded, rec);
  const serverPub = serverPublicKeyFromConf(loaded.iface);
  if (!serverPub) throw new HttpError(500, "could not derive server public key");
  const config = buildClientConf({
    clientPrivateKey: rec.privateKey,
    clientAddress: rec.address,
    serverPublicKey: serverPub,
    endpoint: tunnel.endpoint,
    vpnCidr: loaded.vpnCidr,
    lanCidr: tunnel.lanCidr,
    dns: clientDnsValue(await tunnelResolver(loaded.serverAddress)),
  });
  return {
    ok: true,
    client: { id: rec.id, name: rec.name, address: rec.address, config },
  };
}

export function removeWireguardClient(clientId: string): Record<string, unknown> {
  requireRoot();
  const state = loadState();
  if (!state) throw new HttpError(400, "WireGuard not managed yet");
  const id = sanitizeClientId(clientId);
  const rec = listClientRecords().find((c) => c.id === id);
  if (!rec) throw new HttpError(404, "client not found");
  const before = listClientRecords().length;
  const removed = run("wg", ["set", state.iface, "peer", rec.publicKey, "remove"]);
  if (!removed.ok) {
    throw new HttpError(500, `WireGuard did not remove the peer: ${removed.out || "wg set failed"}`);
  }
  const confFile = confPath(state.iface);
  const previousConf = existsSync(confFile) ? readFileSync(confFile, "utf8") : null;
  try {
    deleteClientFile(id);
    rebuildServerConfFromState({ ...state, updatedAt: Date.now() / 1000 });
    saveState({ ...state, updatedAt: Date.now() / 1000 });
  } catch (err) {
    saveClient(rec);
    if (previousConf != null) writeServerConf(state.iface, previousConf);
    registerPeerLive(state.iface, rec.publicKey, rec.address);
    throw err;
  }
  appendTrace("info", `WireGuard client removed: ${id}`, "wireguard");
  return { ok: true, removed: id, remaining: before - 1 };
}

export function updateWireguardEndpoint(endpoint: string): Record<string, unknown> {
  const state = loadState();
  if (!state) throw new HttpError(400, "WireGuard not managed yet");
  const ep = endpoint.trim();
  const publicHost = ep ? acceptPublicHost(ep) : "";
  const next = {
    ...state,
    publicHost,
    endpoint: publicHost ? `${publicHost}:${state.listenPort || DEFAULT_LISTEN_PORT}` : "",
    endpointPinned: Boolean(publicHost),
    updatedAt: Date.now() / 1000,
  };
  saveState(next);
  return { ok: true, state: loadState() };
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

function routeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** WireGuard route status. Does not call Tailscale or cloudflared. */
export function status(): RouteStatus & WgHealth & { version: string | null } {
  const health = wireguardHealthDetail();
  const installed =
    cmdExists("wg", ["/usr/bin/wg"]) && cmdExists("wg-quick", ["/usr/bin/wg-quick"]);
  const port = bindPort();
  let version: string | null = null;
  if (installed) {
    const reported = spawnSync("wg", ["--version"], {
      encoding: "utf8",
      env: process.env,
      timeout: 5_000,
    });
    const line = `${reported.stdout || ""}${reported.stderr || ""}`.trim().split("\n")[0]?.trim();
    version = reported.status === 0 ? line || null : null;
  }
  return {
    ...health,
    id: "wireguard",
    installed,
    version,
    up: health.active,
    url: health.active ? `http://10.6.0.1:${port}` : null,
    error: health.error,
  };
}

export function up(): RouteStatus & WgHealth {
  try {
    startWireguard();
  } catch (err) {
    const current = status();
    return { ...current, up: false, error: routeError(err) };
  }
  return status();
}

export function down(): RouteStatus & WgHealth {
  try {
    stopWireguard();
  } catch (err) {
    const current = status();
    return { ...current, error: routeError(err) };
  }
  return status();
}

export async function clientConfig(clientId?: string): Promise<RouteClientConfig> {
  try {
    const id =
      clientId ||
      listClientRecords().find((client) => client.privateKey)?.id ||
      "";
    if (!id) {
      return {
        id: "wireguard",
        url: null,
        text: null,
        error: "no WireGuard client config is stored",
      };
    }
    const result = (await getWireguardClientConfig(id)) as {
      client: { config: string };
    };
    const text = result.client.config;
    const dnsLine = text.split("\n").find((line) => line.startsWith("DNS =")) || "";
    const publicDns = dnsLine === `DNS = ${PUBLIC_CLIENT_DNS}`;
    const tunnelDns = /^DNS = \d{1,3}(?:\.\d{1,3}){3}$/.test(dnsLine);
    if (
      (!publicDns && !tunnelDns) ||
      dnsLine.includes("100.100.100.100") ||
      dnsLine.toLowerCase().includes("ts.net")
    ) {
      return {
        id: "wireguard",
        url: null,
        text: null,
        error: "MagicDNS must not override WireGuard client DNS",
      };
    }
    return {
      id: "wireguard",
      url: `http://10.6.0.1:${bindPort()}`,
      text,
      error: null,
    };
  } catch (err) {
    return { id: "wireguard", url: null, text: null, error: routeError(err) };
  }
}
