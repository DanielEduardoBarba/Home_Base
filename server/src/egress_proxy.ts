/**
 * Host-side HTTP CONNECT proxy for the SDK sandbox.
 *
 * The sandbox has no network namespace of its own (--unshare-net). A unix
 * socket is bind-mounted in, and a tiny relay inside the sandbox accepts
 * HTTP_PROXY on 127.0.0.1 and splices those bytes here. This process is the
 * only thing that dials the outside.
 *
 * Allow-list is the Cursor API hostnames @cursor/sdk 1.4.2 actually calls
 * (dist/esm/index.js: CURSOR_BACKEND_URL defaults to https://api2.cursor.sh,
 * CURSOR_WEBSITE_URL defaults to https://cursor.com; the bundle also names
 * api.cursor.com and www.cursor.com). Anything else is refused, including an
 * allowed name whose DNS answers a forbidden address.
 */
import { connect as netConnect, type Socket } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/** Hostnames the SDK is allowed to reach. Exact match, case-insensitive. */
export const CURSOR_EGRESS_HOSTS = [
  "api2.cursor.sh",
  "api.cursor.com",
  "cursor.com",
  "www.cursor.com",
] as const;

export type EgressDecision =
  | { ok: true; ip: string; port: number; host: string }
  | { ok: false; reason: string };

function ipv4ToInt(ip: string): number | null {
  const p = ip.split(".");
  if (p.length !== 4) return null;
  const n = p.map((x) => Number(x));
  if (n.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  return ((n[0]! << 24) | (n[1]! << 16) | (n[2]! << 8) | n[3]!) >>> 0;
}

function inV4(ip: string, base: string, bits: number): boolean {
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a == null || b == null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

/** Unwrap IPv4-mapped IPv6 so ::ffff:127.0.0.1 is judged as 127.0.0.1. */
export function canonicalIp(raw: string): string {
  const ip = raw.trim().toLowerCase();
  if (ip.startsWith("::ffff:")) return ip.slice(7);
  return ip;
}

export function isIpLiteral(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h.includes(":") && !h.includes(".")) return true;
  return ipv4ToInt(canonicalIp(h)) != null || h === "::1" || h === "::";
}

/** Loopback, link-local, RFC1918, ULA, CGNAT, or unspecified. */
export function isForbiddenDestinationIp(raw: string): boolean {
  const ip = canonicalIp(raw);
  if (ip === "::1" || ip === "::" || ip === "0.0.0.0") return true;
  if (ip.includes(":")) {
    if (ip.startsWith("fe80:")) return true; // link-local
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // ULA
    return false;
  }
  if (inV4(ip, "127.0.0.0", 8)) return true;
  if (inV4(ip, "169.254.0.0", 16)) return true;
  if (inV4(ip, "10.0.0.0", 8)) return true;
  if (inV4(ip, "172.16.0.0", 12)) return true;
  if (inV4(ip, "192.168.0.0", 16)) return true;
  if (inV4(ip, "100.64.0.0", 10)) return true;
  return false;
}

export function hostInterfaceIps(): Set<string> {
  const out = new Set<string>();
  const nics = networkInterfaces();
  for (const list of Object.values(nics)) {
    for (const info of list || []) {
      if (!info?.address) continue;
      out.add(canonicalIp(info.address));
    }
  }
  return out;
}

export function decideEgress(
  target: string,
  opts: { allow?: readonly string[]; answers?: string[]; ownIps?: Set<string> } = {},
): EgressDecision {
  const allow = new Set((opts.allow || CURSOR_EGRESS_HOSTS).map((h) => h.toLowerCase()));
  const raw = target.trim();
  const slash = raw.lastIndexOf(":");
  if (slash <= 0) return { ok: false, reason: "bad target" };
  const host = raw.slice(0, slash).replace(/^\[|\]$/g, "");
  const port = Number(raw.slice(slash + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "bad target" };
  if (isIpLiteral(host)) return { ok: false, reason: "ip literal" };
  if (!allow.has(host.toLowerCase())) return { ok: false, reason: "hostname" };
  const answers = opts.answers || [];
  if (!answers.length) return { ok: false, reason: "no address" };
  const own = opts.ownIps || hostInterfaceIps();
  for (const ans of answers) {
    const ip = canonicalIp(ans);
    if (isForbiddenDestinationIp(ip) || own.has(ip)) return { ok: false, reason: "address" };
  }
  return { ok: true, ip: canonicalIp(answers[0]!), port, host };
}

export type EgressProxy = {
  dir: string;
  socketPath: string;
  /** Path inside the sandbox after the directory is bind-mounted. */
  sandboxSock: string;
  stop: () => Promise<void>;
};

export type EgressProxyOptions = {
  allow?: readonly string[];
  /** Test seam. Production resolves with the system resolver at connect time. */
  lookup?: (host: string) => Promise<string[]>;
  /** Test seam. Production dials the resolved IP. */
  dial?: (ip: string, port: number) => Socket;
};

async function defaultLookup(host: string): Promise<string[]> {
  const rows = await dnsLookup(host, { all: true, verbatim: true });
  return rows.map((r) => r.address);
}

type ClientState = { buf: Buffer; remote: Socket | null; ready: boolean; opening: boolean };

export async function startCursorEgressProxy(opts: EgressProxyOptions = {}): Promise<EgressProxy> {
  const dir = join(tmpdir(), `hb-egress-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const socketPath = join(dir, "proxy.sock");
  const lookup = opts.lookup || defaultLookup;
  const states = new Map<unknown, ClientState>();
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      open(client) {
        states.set(client, { buf: Buffer.alloc(0), remote: null, ready: false, opening: false });
      },
      data(client, data) {
        const st = states.get(client);
        if (!st) return;
        if (st.ready && st.remote) {
          st.remote.write(Buffer.from(data));
          return;
        }
        st.buf = Buffer.concat([st.buf, Buffer.from(data)]);
        if (st.opening) return;
        const end = st.buf.indexOf("\r\n\r\n");
        if (end < 0) {
          if (st.buf.length > 8192) client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const head = st.buf.slice(0, end).toString("utf8");
        const rest = st.buf.slice(end + 4);
        st.buf = rest;
        const line = head.split("\r\n")[0] || "";
        const m = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(line);
        if (!m) {
          client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const target = m[1]!;
        st.opening = true;
        void (async () => {
          const host = target.slice(0, target.lastIndexOf(":")).replace(/^\[|\]$/g, "");
          let answers: string[] = [];
          if (host && !isIpLiteral(host)) {
            try {
              answers = await lookup(host);
            } catch {
              answers = [];
            }
          }
          let decision = decideEgress(target, { allow: opts.allow, answers, ownIps: hostInterfaceIps() });
          if (decision.ok && !opts.lookup) {
            try {
              const again = await defaultLookup(decision.host);
              decision = decideEgress(target, { allow: opts.allow, answers: again });
            } catch {
              decision = { ok: false, reason: "no address" };
            }
          }
          if (!decision.ok) {
            client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
            return;
          }
          const remote = opts.dial ? opts.dial(decision.ip, decision.port) : netConnect(decision.port, decision.ip);
          st.remote = remote;
          const fail = () => {
            try { client.end(); } catch { /* gone */ }
            remote.destroy();
          };
          remote.on("error", fail);
          remote.on("data", (chunk) => {
            client.write(chunk);
          });
          remote.on("close", () => {
            try { client.end(); } catch { /* gone */ }
          });
          remote.on("connect", () => {
            st.ready = true;
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (st.buf.length) remote.write(st.buf);
            st.buf = Buffer.alloc(0);
          });
        })();
      },
      close(client) {
        const st = states.get(client);
        st?.remote?.destroy();
        states.delete(client);
      },
    },
  });
  try {
    chmodSync(dir, 0o755);
  } catch {
    /* best effort */
  }
  return {
    dir,
    socketPath,
    sandboxSock: "/run/homebase-egress/proxy.sock",
    stop: () =>
      new Promise((resolve) => {
        try {
          listener.stop(true);
        } catch {
          /* already stopped */
        }
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
        resolve();
      }),
  };
}
