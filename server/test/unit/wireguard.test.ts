import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

// The server binds RUNTIME_DIR when it loads (the suite preload already points
// that at a throwaway directory). Each test clears WireGuard state and alerts
// there so a previous test cannot leak into the next one.
const savedEnv = {
  HB_WG_DIR: process.env.HB_WG_DIR,
  HOMEBASE_RUNTIME: process.env.HOMEBASE_RUNTIME,
};

const {
  _setTunnelDnsProbeForTests,
  PUBLIC_ENDPOINT_PROMPT,
  buildClientConf,
  buildServerConf,
  getWireguardClientConfig,
  lanCidrFromHost,
  nextClientAddress,
  parseCidr,
  parseServerConf,
  repairServerDns,
  sanitizeClientId,
  sanitizeIface,
  stripInterfaceDns,
} = await import("../../src/wireguard");
const { RUNTIME_DIR } = await import("../../src/config");
const { _setLanHostForTests } = await import("../../src/network");
const { listTrace } = await import("../../src/trace");

const FAKE_WG_PRIVATE_KEY = "not-a-real-wireguard-private-key";

const PUBLIC_DNS_FALLBACK = "WireGuard client DNS fell back to public resolvers";
const HOOK_NOT_CLEARED = "resolver hook was not cleared";

function traceMessages(): string[] {
  return listTrace(300).items.map((line) => line.message);
}

const tempDirs: string[] = [];
let savedPath: string | undefined;

function useFakeWg(): void {
  const bin = mkdtempSync(join(tmpdir(), "hb-wg-bin-"));
  const script = `#!/bin/sh
if [ "$1" = "pubkey" ]; then
  echo SERVERPUB
  exit 0
fi
exit 0
`;
  writeFileSync(join(bin, "wg"), script, { mode: 0o755 });
  chmodSync(join(bin, "wg"), 0o755);
  if (savedPath === undefined) savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  tempDirs.push(bin);
}

function isUnderTmp(path: string): boolean {
  const root = resolve(path);
  const tmp = resolve(tmpdir());
  return root === tmp || root.startsWith(`${tmp}${sep}`);
}

beforeEach(() => {
  rmSync(join(RUNTIME_DIR, "wireguard"), { recursive: true, force: true });
  rmSync(join(RUNTIME_DIR, "notifications.jsonl"), { force: true });
  rmSync(join(RUNTIME_DIR, "security_monitor.json"), { force: true });
});

afterEach(() => {
  _setTunnelDnsProbeForTests(null);
  _setLanHostForTests(null);
  if (savedPath !== undefined) {
    process.env.PATH = savedPath;
    savedPath = undefined;
  }
  for (const key of ["HB_WG_DIR", "HOMEBASE_RUNTIME"] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(join(RUNTIME_DIR, "wireguard"), { recursive: true, force: true });
});

describe("wireguard helpers", () => {
  test("sanitizeIface accepts wg0", () => {
    expect(sanitizeIface("wg0")).toBe("wg0");
  });

  test("sanitizeIface rejects path tricks", () => {
    expect(() => sanitizeIface("../evil")).toThrow();
    expect(() => sanitizeIface("wg 0")).toThrow();
  });

  test("sanitizeClientId normalizes", () => {
    expect(sanitizeClientId("My Phone!")).toBe("my-phone");
  });

  test("parseCidr / lan helpers", () => {
    expect(parseCidr("10.6.0.0/24")).toEqual({
      a: 10,
      b: 6,
      c: 0,
      d: 0,
      prefix: 24,
    });
    expect(lanCidrFromHost("192.0.2.201")).toBe("192.0.2.0/24");
  });

  test("nextClientAddress skips used hosts", () => {
    expect(nextClientAddress("10.6.0.0/24", [])).toBe("10.6.0.2/32");
    expect(
      nextClientAddress("10.6.0.0/24", ["10.6.0.2/32", "10.6.0.3/32"]),
    ).toBe("10.6.0.4/32");
  });

  test("buildServerConf includes peer and NAT", () => {
    const conf = buildServerConf({
      serverPrivateKey: "SERVERPRIV",
      serverAddress: "10.6.0.1/24",
      listenPort: 51820,
      outboundIface: "wlp1s0",
      iface: "wg0",
      peers: [
        {
          publicKey: "CLIENTPUB",
          address: "10.6.0.2/32",
          name: "phone",
        },
      ],
    });
    expect(conf).toContain("PrivateKey = SERVERPRIV");
    expect(conf).toContain("ListenPort = 51820");
    expect(conf).toContain("PublicKey = CLIENTPUB");
    expect(conf).toContain("AllowedIPs = 10.6.0.2/32");
    expect(conf).toContain("-o wlp1s0 -j MASQUERADE");
    expect(conf).toContain("# phone");
  });

  test("buildClientConf includes endpoint and LAN allowed", () => {
    const conf = buildClientConf({
      clientPrivateKey: "CLIENTPRIV",
      clientAddress: "10.6.0.2/32",
      serverPublicKey: "SERVERPUB",
      endpoint: "192.0.2.1:51820",
      vpnCidr: "10.6.0.0/24",
      lanCidr: "198.51.100.0/24",
    });
    expect(conf).toContain("PrivateKey = CLIENTPRIV");
    expect(conf).toContain("Endpoint = 192.0.2.1:51820");
    expect(conf).toContain("AllowedIPs = 10.6.0.0/24, 198.51.100.0/24");
    expect(conf).toContain("PersistentKeepalive = 25");
  });

  test("parseServerConf round-trips peers", () => {
    const text = buildServerConf({
      serverPrivateKey: "SERVERPRIV",
      serverAddress: "10.6.0.1/24",
      listenPort: 51820,
      outboundIface: "eth0",
      iface: "wg0",
      peers: [
        { publicKey: "AAA", address: "10.6.0.2/32", name: "iphone" },
        { publicKey: "BBB", address: "10.6.0.3/32" },
      ],
    });
    const parsed = parseServerConf(text);
    expect(parsed.privateKey).toBe("SERVERPRIV");
    expect(parsed.listenPort).toBe(51820);
    expect(parsed.peers).toHaveLength(2);
    expect(parsed.peers[0]?.comment).toBe("iphone");
    expect(parsed.peers[0]?.publicKey).toBe("AAA");
  });
});

function requireIsolatedRuntime(): string {
  const root = resolve(RUNTIME_DIR);
  const tmp = resolve(tmpdir());
  if (!isUnderTmp(root)) {
    throw new Error(
      `RUNTIME_DIR ${root} is not under os.tmpdir() (${tmp}); refusing to write WireGuard state`,
    );
  }
  return root;
}

function seedPeer(overrides: Record<string, unknown> = {}): void {
  const root = requireIsolatedRuntime();
  const wgDir = mkdtempSync(join(tmpdir(), "hb-wg-conf-"));
  const dir = join(root, "wireguard");
  tempDirs.push(wgDir, dir);
  process.env.HB_WG_DIR = wgDir;
  useFakeWg();
  // Fixed test key; getWireguardClientConfig derives the server public key from it via wg pubkey.
  writeFileSync(
    join(wgDir, "wg0.conf"),
    `[Interface]\nPrivateKey = ${FAKE_WG_PRIVATE_KEY}\n`,
  );
  mkdirSync(join(dir, "clients"), { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      iface: "wg0",
      listenPort: 51820,
      vpnCidr: "10.6.0.0/24",
      serverAddress: "10.6.0.1/24",
      endpoint: "203.0.113.10:51820",
      publicHost: "203.0.113.10",
      lanCidr: "198.51.100.0/24",
      outboundIface: "eth0",
      managedByHomebase: true,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }),
  );
  writeFileSync(
    join(dir, "clients", "phone.json"),
    JSON.stringify({
      id: "phone",
      name: "phone",
      address: "10.6.0.2/32",
      publicKey: "CPUB",
      privateKey: "CPRIV",
      createdAt: 1,
    }),
  );
}

function readSavedState(): {
  endpoint: string;
  lanCidr: string;
  lanHost?: string;
  endpointPinned?: boolean;
} {
  return JSON.parse(
    readFileSync(join(requireIsolatedRuntime(), "wireguard", "state.json"), "utf8"),
  ) as {
    endpoint: string;
    lanCidr: string;
    lanHost?: string;
    endpointPinned?: boolean;
  };
}

const currentLan = { lanIp: "192.0.2.20" };

describe("server interface DNS", () => {
  test("the generator never emits DNS=", () => {
    const text = buildServerConf({
      serverPrivateKey: "server-test-key",
      serverAddress: "10.6.0.1/24",
      listenPort: 51820,
      outboundIface: "eth0",
      iface: "wg0",
      peers: [{ publicKey: "peer-test-key", address: "10.6.0.2/32", name: "phone" }],
    });
    expect(text).not.toMatch(/^DNS\s*=/im);
    expect(stripInterfaceDns(text).stripped).toBe(false);
  });

  test("a client uses the tunnel address only when port 53 is open there", async () => {
    _setTunnelDnsProbeForTests(async () => false);
    seedPeer();
    const beforeFallback = traceMessages().filter((line) => line === PUBLIC_DNS_FALLBACK).length;
    const closed = (await getWireguardClientConfig("phone", currentLan)) as {
      client: { config: string };
    };
    const closedDns = closed.client.config.split("\n").find((line) => line.startsWith("DNS ="));
    expect(closedDns).toBe("DNS = 1.1.1.1, 8.8.8.8");
    expect(closed.client.config).not.toContain("DNS = 10.6.0.1");
    const afterFallback = traceMessages().filter((line) => line === PUBLIC_DNS_FALLBACK).length;
    expect(afterFallback).toBe(beforeFallback + 1);

    _setTunnelDnsProbeForTests(async () => true);
    const open = (await getWireguardClientConfig("phone", currentLan)) as {
      client: { config: string };
    };
    expect(open.client.config.split("\n").find((line) => line.startsWith("DNS ="))).toBe(
      "DNS = 10.6.0.1",
    );
    expect(traceMessages().filter((line) => line === PUBLIC_DNS_FALLBACK).length).toBe(afterFallback);

    const omitted = buildClientConf({
      clientPrivateKey: "client-test-key",
      clientAddress: "10.6.0.2/32",
      serverPublicKey: "server-public",
      endpoint: "192.0.2.20:51820",
      vpnCidr: "10.6.0.0/24",
      lanCidr: "192.0.2.0/24",
      dns: null,
    });
    expect(omitted).not.toMatch(/^DNS\s*=/im);
  });

  test("enable repair strips DNS= from the server interface and drops the resolver hook", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-wg-dns-"));
    tempDirs.push(dir);
    process.env.HB_WG_DIR = dir;
    const log = join(dir, "hook.log");
    const hook = `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> ${JSON.stringify(log)}\nexit 0\n`;
    for (const name of ["resolvconf", "resolvectl", "systemd-resolve", "systemctl"]) {
      writeFileSync(join(dir, name), hook, { mode: 0o755 });
      chmodSync(join(dir, name), 0o755);
    }
    if (savedPath === undefined) savedPath = process.env.PATH;
    process.env.PATH = dir;
    writeFileSync(
      join(dir, "wg0.conf"),
      [
        "[Interface]",
        "PrivateKey = server-test-key",
        "Address = 10.6.0.1/24",
        "DNS = 1.1.1.1",
        "ListenPort = 51820",
        "",
        "[Peer]",
        "PublicKey = peer-test-key",
        "AllowedIPs = 10.6.0.2/32",
        "",
      ].join("\n"),
    );
    const hooksBefore = traceMessages().filter((line) => line.includes(HOOK_NOT_CLEARED)).length;
    const result = repairServerDns("wg0");
    expect(result.stripped).toBe(true);
    const written = readFileSync(join(dir, "wg0.conf"), "utf8");
    expect(written).not.toMatch(/^DNS\s*=/im);
    expect(written).toContain("PrivateKey = server-test-key");
    expect(written).toContain("PublicKey = peer-test-key");
    const hooks = readFileSync(log, "utf8");
    expect(hooks).toContain("resolvconf -d wg0");
    expect(hooks).toContain("resolvectl revert wg0");
    expect(hooks).toContain("systemd-resolve --revert wg0");
    expect(hooks).not.toContain("systemctl");
    expect(hooks).not.toContain("homebased");
    expect(traceMessages().filter((line) => line.includes(HOOK_NOT_CLEARED)).length).toBe(hooksBefore);
  });

  test("a failed resolver hook cleanup is traced", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-wg-dns-fail-"));
    tempDirs.push(dir);
    process.env.HB_WG_DIR = dir;
    const fail = "#!/bin/sh\nexit 1\n";
    for (const name of ["resolvconf", "resolvectl", "systemd-resolve"]) {
      writeFileSync(join(dir, name), fail, { mode: 0o755 });
      chmodSync(join(dir, name), 0o755);
    }
    if (savedPath === undefined) savedPath = process.env.PATH;
    process.env.PATH = dir;
    writeFileSync(
      join(dir, "wg0.conf"),
      "[Interface]\nPrivateKey = server-test-key\nDNS = 1.1.1.1\n\n[Peer]\nPublicKey = peer-test-key\nAllowedIPs = 10.6.0.2/32\n",
    );
    const before = traceMessages().filter((line) => line.includes(HOOK_NOT_CLEARED)).length;
    expect(repairServerDns("wg0").stripped).toBe(true);
    expect(readFileSync(join(dir, "wg0.conf"), "utf8")).not.toMatch(/^DNS\s*=/im);
    const warnings = traceMessages().filter((line) => line.includes(HOOK_NOT_CLEARED));
    expect(warnings.length).toBe(before + 1);
    expect(warnings.at(-1)).toContain("wg0");
  });
});

describe("client config DNS", () => {
  const base = {
    clientPrivateKey: "CLIENTPRIV",
    clientAddress: "10.6.0.2/32",
    serverPublicKey: "SERVERPUB",
    endpoint: "192.0.2.1:51820",
    vpnCidr: "10.6.0.0/24",
    lanCidr: "198.51.100.0/24",
  };

  test("new peer config uses public DNS", () => {
    expect(buildClientConf(base)).toContain("\nDNS = 1.1.1.1, 8.8.8.8\n");
  });

  test("existing peer whose stored dns is a LAN address still gets public DNS", async () => {
    seedPeer({
      endpoint: "203.0.113.5:51820",
      publicHost: "203.0.113.5",
      dns: "198.51.100.1",
    });
    const result = (await getWireguardClientConfig("phone", {
      lanIp: "192.0.2.20",
    })) as { client: { config: string } };
    expect(result.client.config).toContain("\nDNS = 1.1.1.1, 8.8.8.8\n");
    expect(result.client.config).not.toContain("198.51.100.1");
  });
});

describe("client config endpoint", () => {
  test("uses the saved public host and does not write the live LAN address", async () => {
    seedPeer();
    _setLanHostForTests(() => "192.0.2.20");
    const before = readSavedState();
    const result = (await getWireguardClientConfig("phone", {
      lanIp: "198.51.100.20",
    })) as {
      client: { config: string };
    };
    const config = result.client.config;
    const endpoint = config.split("\n").find((line) => line.startsWith("Endpoint ="));
    expect(endpoint).toBe("Endpoint = 203.0.113.10:51820");
    expect(config).toContain("AllowedIPs = 10.6.0.0/24, 198.51.100.0/24");
    expect(endpoint).not.toContain("192.0.2.20");
    expect(endpoint).not.toContain("198.51.100.20");
    const saved = readSavedState();
    expect(saved.endpoint).toBe(before.endpoint);
    expect(saved.lanHost).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("192.0.2.20");
  });

  test("does not use Tailscale or the LAN when no public host is saved", async () => {
    seedPeer({ endpoint: "", publicHost: "", lanHost: "192.0.2.20" });
    const bin = process.env.PATH!.split(":")[0]!;
    writeFileSync(
      join(bin, "tailscale"),
      `#!/bin/sh
if [ "$1" = "status" ]; then
  echo '{"BackendState":"Running","Self":{"Online":true,"DNSName":"host.example.test.","TailscaleIPs":["192.0.2.8"]}}'
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );
    chmodSync(join(bin, "tailscale"), 0o755);
    await expect(getWireguardClientConfig("phone", currentLan)).rejects.toThrow(PUBLIC_ENDPOINT_PROMPT);
  });

  test("a saved hostname is the endpoint and DNS stays on the public resolvers", async () => {
    seedPeer({
      endpoint: "gw.example.test:51820",
      publicHost: "gw.example.test",
      endpointPinned: true,
    });
    const result = (await getWireguardClientConfig("phone", currentLan)) as {
      client: { config: string };
    };
    const dns = result.client.config.split("\n").find((line) => line.startsWith("DNS ="));
    expect(dns).toBe("DNS = 1.1.1.1, 8.8.8.8");
    expect(dns).not.toContain("example.test");
    expect(result.client.config).toContain("Endpoint = gw.example.test:51820");
    expect(result.client.config.split("\n").find((line) => line.startsWith("Endpoint ="))).not.toContain(
      "192.0.2.20",
    );
  });
});
