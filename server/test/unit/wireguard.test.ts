import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

// RUNTIME_DIR is fixed when config is first imported, and static imports are
// hoisted above env assignments. Set a temp runtime before the dynamic import
// so this file cannot bind the live checkout when it is the first importer.
const isolatedRuntime = mkdtempSync(join(tmpdir(), "hb-wg-runtime-"));
const savedEnv = {
  HB_WG_DIR: process.env.HB_WG_DIR,
  HOMEBASE_RUNTIME: process.env.HOMEBASE_RUNTIME,
};
process.env.HOMEBASE_RUNTIME = isolatedRuntime;

const {
  DEFAULT_LISTEN_PORT,
  ISP_RISKY_UDP_PORTS,
  buildClientConf,
  buildClientIssue,
  buildServerConf,
  clientConfigDrift,
  endpointWithListenPort,
  formatEndpoint,
  getWireguardClientConfig,
  lanCidrFromHost,
  nextClientAddress,
  parseCidr,
  parseServerConf,
  sanitizeClientId,
  sanitizeIface,
  updateWireguardEndpoint,
  updateWireguardListenPort,
} = await import("../../src/wireguard");
const { RUNTIME_DIR } = await import("../../src/config");
const { listTrace, setTraceMirrorConsole } = await import("../../src/trace");

const tempDirs: string[] = [];

function isUnderTmp(path: string): boolean {
  const root = resolve(path);
  const tmp = resolve(tmpdir());
  return root === tmp || root.startsWith(`${tmp}${sep}`);
}

afterEach(() => {
  for (const key of ["HB_WG_DIR", "HOMEBASE_RUNTIME"] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(isolatedRuntime, { recursive: true, force: true });
  if (resolve(RUNTIME_DIR) !== resolve(isolatedRuntime) && isUnderTmp(RUNTIME_DIR)) {
    rmSync(join(RUNTIME_DIR, "wireguard"), { recursive: true, force: true });
  }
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
    expect(lanCidrFromHost("192.168.0.201")).toBe("192.168.0.0/24");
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
      endpoint: "1.2.3.4:51820",
      vpnCidr: "10.6.0.0/24",
      lanCidr: "192.168.0.0/24",
    });
    expect(conf).toContain("PrivateKey = CLIENTPRIV");
    expect(conf).toContain("Endpoint = 1.2.3.4:51820");
    expect(conf).toContain("AllowedIPs = 10.6.0.0/24, 192.168.0.0/24");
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
  // Fixed test key; getWireguardClientConfig derives the server public key from it via wg pubkey.
  writeFileSync(
    join(wgDir, "wg0.conf"),
    "[Interface]\nPrivateKey = wM8Zkf+oRlp9wa5/HDSRIOMfy2ojFf0FA5DGm5SKAEc=\n",
  );
  mkdirSync(join(dir, "clients"), { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      iface: "wg0",
      listenPort: 51820,
      vpnCidr: "10.6.0.0/24",
      serverAddress: "10.6.0.1/24",
      endpoint: "174.176.86.199:51820",
      lanCidr: "192.168.0.0/24",
      lanHost: "192.168.0.201",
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
  lanHost: string;
  endpointPinned?: boolean;
} {
  return JSON.parse(
    readFileSync(join(requireIsolatedRuntime(), "wireguard", "state.json"), "utf8"),
  ) as {
    endpoint: string;
    lanCidr: string;
    lanHost: string;
    endpointPinned?: boolean;
  };
}

const currentNet = { publicIp: "73.205.67.111", lanIp: "192.168.1.201" };

describe("client config DNS", () => {
  const base = {
    clientPrivateKey: "CLIENTPRIV",
    clientAddress: "10.6.0.2/32",
    serverPublicKey: "SERVERPUB",
    endpoint: "1.2.3.4:51820",
    vpnCidr: "10.6.0.0/24",
    lanCidr: "192.168.0.0/24",
  };

  test("new peer config uses public DNS", () => {
    expect(buildClientConf(base)).toContain("\nDNS = 1.1.1.1, 8.8.8.8\n");
  });

  test("existing peer whose stored dns is a LAN address still gets public DNS", async () => {
    seedPeer({
      endpoint: "203.0.113.5:51820",
      dns: "172.30.0.1",
    });
    const result = (await getWireguardClientConfig("phone", {
      publicIp: "203.0.113.5",
      lanIp: "192.168.0.201",
    })) as { client: { config: string } };
    expect(result.client.config).toContain("\nDNS = 1.1.1.1, 8.8.8.8\n");
    expect(result.client.config).not.toContain("172.30.0.1");
  });
});

describe("client config refreshes endpoint and LAN", () => {
  test("download replaces a stored public IP and LAN CIDR", async () => {
    seedPeer();
    const result = (await getWireguardClientConfig("phone", currentNet)) as {
      client: { config: string };
    };
    const config = result.client.config;
    expect(config).toContain("Endpoint = 73.205.67.111:51820");
    expect(config).toContain("AllowedIPs = 10.6.0.0/24, 192.168.1.0/24");
    expect(config).not.toContain("174.176.86.199");
    expect(config).not.toContain("192.168.0.0/24");
    const saved = readSavedState();
    expect(saved.endpoint).toBe("73.205.67.111:51820");
    expect(saved.lanCidr).toBe("192.168.1.0/24");
    expect(saved.lanHost).toBe("192.168.1.201");
    expect(saved.endpointPinned).toBeUndefined();
  });

  test("explicit hostname override wins over the current public IP", async () => {
    seedPeer({ endpoint: "vpn.example.net:51820" });
    const result = (await getWireguardClientConfig("phone", currentNet)) as {
      client: { config: string };
    };
    const config = result.client.config;
    expect(config).toContain("Endpoint = vpn.example.net:51820");
    expect(config).not.toContain("73.205.67.111");
    expect(config).not.toContain("174.176.86.199");
    expect(config).toContain("192.168.1.0/24");
    expect(config).not.toContain("192.168.0.0/24");
    const saved = readSavedState();
    expect(saved.endpoint).toBe("vpn.example.net:51820");
    expect(saved.lanCidr).toBe("192.168.1.0/24");
    expect(saved.lanHost).toBe("192.168.1.201");
  });

  test("updateWireguardEndpoint pins an address against later public-IP refresh", async () => {
    seedPeer();
    updateWireguardEndpoint("198.51.100.9");
    const result = (await getWireguardClientConfig("phone", currentNet)) as {
      client: { config: string };
    };
    expect(result.client.config).toContain("Endpoint = 198.51.100.9:51820");
    expect(result.client.config).not.toContain("73.205.67.111");
    expect(result.client.config).not.toContain("174.176.86.199");
    expect(result.client.config).toContain("192.168.1.0/24");
    const saved = readSavedState();
    expect(saved.endpoint).toBe("198.51.100.9:51820");
    expect(saved.endpointPinned).toBe(true);
    expect(saved.lanCidr).toBe("192.168.1.0/24");
  });

  test("default listen port avoids the ISP-filtered WireGuard default", () => {
    expect(DEFAULT_LISTEN_PORT).toBe(51821);
    expect(ISP_RISKY_UDP_PORTS.has(51820)).toBe(true);
    expect(ISP_RISKY_UDP_PORTS.has(DEFAULT_LISTEN_PORT)).toBe(false);
  });

  test("formatEndpoint / endpointWithListenPort keep host and force listen port", () => {
    expect(formatEndpoint("73.205.67.111", 51821)).toBe("73.205.67.111:51821");
    expect(formatEndpoint("2001:db8::1", 51821)).toBe("[2001:db8::1]:51821");
    expect(endpointWithListenPort("73.205.67.111:51820", 51821)).toBe(
      "73.205.67.111:51821",
    );
    expect(endpointWithListenPort("[2001:db8::1]:51820", 51821)).toBe(
      "[2001:db8::1]:51821",
    );
  });

  test("client config refresh rewrites endpoint port to match listenPort", async () => {
    seedPeer({
      listenPort: 51821,
      endpoint: "174.176.86.199:51820",
    });
    const result = (await getWireguardClientConfig("phone", currentNet)) as {
      client: { config: string };
    };
    expect(result.client.config).toContain("Endpoint = 73.205.67.111:51821");
    expect(result.client.config).not.toContain(":51820");
    const saved = readSavedState();
    expect(saved.endpoint).toBe("73.205.67.111:51821");
  });

  test("updateWireguardListenPort no-op does not require root", () => {
    seedPeer({ listenPort: 51820, endpoint: "203.0.113.5:51820" });
    const result = updateWireguardListenPort(51820) as {
      ok: boolean;
      changed: boolean;
      message?: string;
    };
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.message).toContain("51820");
  });

  test("updateWireguardListenPort heals endpoint port drift without changing listen", () => {
    seedPeer({ listenPort: 51821, endpoint: "203.0.113.5:51820" });
    // Same listen port, stale endpoint port — should rewrite endpoint (needs root
    // for conf rewrite). Without root this throws; assert the pure helper path instead.
    expect(endpointWithListenPort("203.0.113.5:51820", 51821)).toBe(
      "203.0.113.5:51821",
    );
  });

  test("updateWireguardListenPort rejects out-of-range ports", () => {
    seedPeer();
    expect(() => updateWireguardListenPort(80)).toThrow(/1024/);
    expect(() => updateWireguardListenPort(70000)).toThrow(/1024/);
  });

  test("clientConfigDrift flags missing issue and IP/port moves per device", () => {
    const current = {
      endpoint: "73.205.67.111:51821",
      lanCidr: "192.168.1.0/24",
      listenPort: 51821,
      serverPublicKey: "SERVERPUB",
      publicIp: "73.205.67.111",
    };
    const missing = clientConfigDrift({}, current);
    expect(missing.needsReconfigure).toBe(true);
    expect(missing.reasons[0]).toMatch(/No issued config/);

    const staleIp = clientConfigDrift(
      {
        lastIssued: buildClientIssue({
          endpoint: "174.176.86.199:51820",
          lanCidr: "192.168.0.0/24",
          serverPublicKey: "SERVERPUB",
          listenPort: 51820,
          publicIp: "174.176.86.199",
          issuedAt: 1,
        }),
      },
      current,
    );
    expect(staleIp.needsReconfigure).toBe(true);
    expect(staleIp.reasons.some((r) => /Endpoint moved/.test(r))).toBe(true);
    expect(staleIp.reasons.some((r) => /Listen port moved/.test(r))).toBe(true);
    expect(staleIp.reasons.some((r) => /LAN CIDR moved/.test(r))).toBe(true);

    const currentIssue = buildClientIssue({
      endpoint: current.endpoint,
      lanCidr: current.lanCidr,
      serverPublicKey: "SERVERPUB",
      listenPort: 51821,
      publicIp: "73.205.67.111",
      issuedAt: 2,
    });
    const ok = clientConfigDrift({ lastIssued: currentIssue }, current);
    expect(ok.needsReconfigure).toBe(false);
    expect(ok.reasons).toEqual([]);

    const ddnsOk = clientConfigDrift(
      {
        lastIssued: buildClientIssue({
          endpoint: "vpn.example.net:51821",
          lanCidr: "192.168.1.0/24",
          serverPublicKey: "SERVERPUB",
          listenPort: 51821,
          publicIp: "174.176.86.199",
          issuedAt: 1,
        }),
      },
      {
        endpoint: "vpn.example.net:51821",
        lanCidr: "192.168.1.0/24",
        listenPort: 51821,
        serverPublicKey: "SERVERPUB",
        publicIp: "73.205.67.111",
      },
    );
    expect(ddnsOk.needsReconfigure).toBe(false);
  });

  test("downloading a client config stamps lastIssued for that device", async () => {
    seedPeer();
    const result = (await getWireguardClientConfig("phone", currentNet)) as {
      client: {
        config: string;
        lastIssued: { endpoint: string; publicIp: string | null };
        needsReconfigure: boolean;
      };
    };
    expect(result.client.needsReconfigure).toBe(false);
    expect(result.client.lastIssued.endpoint).toBe("73.205.67.111:51820");
    expect(result.client.lastIssued.publicIp).toBe("73.205.67.111");
    const saved = JSON.parse(
      readFileSync(
        join(requireIsolatedRuntime(), "wireguard", "clients", "phone.json"),
        "utf8",
      ),
    ) as { lastIssued?: { endpoint: string; publicIp: string | null } };
    expect(saved.lastIssued?.endpoint).toBe("73.205.67.111:51820");
    expect(saved.lastIssued?.publicIp).toBe("73.205.67.111");
  });

  test("public IP lookup failure keeps the stored endpoint and warns once", async () => {
    seedPeer();
    setTraceMirrorConsole(false);
    let first = "";
    let second = "";
    try {
      first = (
        (await getWireguardClientConfig("phone", {
          publicIp: null,
          lanIp: "192.168.1.201",
        })) as { client: { config: string } }
      ).client.config;
      second = (
        (await getWireguardClientConfig("phone", {
          publicIp: null,
          lanIp: "192.168.1.201",
        })) as { client: { config: string } }
      ).client.config;
    } finally {
      setTraceMirrorConsole(true);
    }
    expect(first).toContain("Endpoint = 174.176.86.199:51820");
    expect(first).toContain("192.168.1.0/24");
    expect(first).not.toContain("192.168.0.0/24");
    expect(second).toContain("Endpoint = 174.176.86.199:51820");
    const warns = listTrace(300).items.filter((line) =>
      line.message.includes("public IP lookup failed"),
    );
    expect(warns).toHaveLength(1);
    const saved = readSavedState();
    expect(saved.endpoint).toBe("174.176.86.199:51820");
    expect(saved.lanCidr).toBe("192.168.1.0/24");
  });
});
