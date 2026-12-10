import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClientConf,
  buildServerConf,
  getWireguardClientConfig,
  lanCidrFromHost,
  nextClientAddress,
  parseCidr,
  parseServerConf,
  sanitizeClientId,
  sanitizeIface,
} from "../../src/wireguard";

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

  test("existing peer whose stored dns is a LAN address still gets public DNS", () => {
    // The server public key comes from root-only /etc/wireguard, so re-run in a user namespace
    // with a fake server conf bound over it.
    if (process.env.HB_WG_TEST_FAKE_ETC !== "1") {
      const fakeEtc = mkdtempSync(join(tmpdir(), "hb-wg-etc-"));
      const key = spawnSync("wg", ["genkey"], { encoding: "utf8" });
      expect(key.status).toBe(0);
      writeFileSync(join(fakeEtc, "wg0.conf"), `[Interface]\nPrivateKey = ${key.stdout.trim()}\n`);
      const r = spawnSync(
        "unshare",
        [
          "-rm",
          "bash",
          "-c",
          'mount --bind "$1" /etc/wireguard && shift && exec "$@"',
          "bash",
          fakeEtc,
          process.execPath,
          "test",
          import.meta.path,
        ],
        { encoding: "utf8", env: { ...process.env, HB_WG_TEST_FAKE_ETC: "1" } },
      );
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout + r.stderr).toMatch(/\(pass\) client config DNS > existing peer whose stored dns/);
      expect(r.stdout + r.stderr).not.toContain("(fail)");
      rmSync(fakeEtc, { recursive: true, force: true });
      return;
    }

    const dir = join(process.env.HOMEBASE_RUNTIME!, "wireguard");
    mkdirSync(join(dir, "clients"), { recursive: true });
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        iface: "wg0",
        listenPort: 51820,
        vpnCidr: "10.6.0.0/24",
        serverAddress: "10.6.0.1/24",
        endpoint: "203.0.113.5:51820",
        lanCidr: "192.168.0.0/24",
        lanHost: "192.168.0.201",
        outboundIface: "eth0",
        dns: "172.30.0.1",
        managedByHomebase: true,
        createdAt: 1,
        updatedAt: 1,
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

    const result = getWireguardClientConfig("phone") as { client: { config: string } };
    expect(result.client.config).toContain("\nDNS = 1.1.1.1, 8.8.8.8\n");
    expect(result.client.config).not.toContain("172.30.0.1");
  });
});
