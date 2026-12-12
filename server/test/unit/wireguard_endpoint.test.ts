/**
 * Public WireGuard endpoint through the HTTP routes.
 * Addresses are documentation ranges only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";
import { RUNTIME_DIR } from "../../src/config";
import { PUBLIC_ENDPOINT_PROMPT, wireguardStatus } from "../../src/wireguard";
import { useIsolatedPath } from "./isolated_path";

const FAKE_WG_PRIVATE_KEY = "not-a-real-wireguard-private-key";
const bins: string[] = [];
const saved = {
  PATH: process.env.PATH,
  HB_WG_DIR: process.env.HB_WG_DIR,
  HB_WG_TEST: process.env.HB_WG_TEST,
};

afterEach(() => {
  process.env.PATH = saved.PATH;
  if (saved.HB_WG_DIR === undefined) delete process.env.HB_WG_DIR;
  else process.env.HB_WG_DIR = saved.HB_WG_DIR;
  if (saved.HB_WG_TEST === undefined) delete process.env.HB_WG_TEST;
  else process.env.HB_WG_TEST = saved.HB_WG_TEST;
  for (const dir of bins.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(join(RUNTIME_DIR, "wireguard"), { recursive: true, force: true });
});

function writeBin(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function fakeWg(handshake: string): void {
  const dir = mkdtempSync(join(tmpdir(), "hb-wg-ep-"));
  bins.push(dir);
  process.env.HB_WG_DIR = dir;
  process.env.HB_WG_TEST = "1";
  const dumpPath = join(dir, "dump.txt");
  writeFileSync(dumpPath, handshake);
  writeBin(
    dir,
    "wg",
    `#!/bin/sh
if [ "$1" = "pubkey" ]; then echo SERVERPUB; exit 0; fi
if [ "$1" = "show" ] && [ "$3" = "dump" ]; then
  cat ${JSON.stringify(dumpPath)}
  exit 0
fi
exit 0
`,
  );
  writeBin(dir, "systemctl", "#!/bin/sh\nexit 0\n");
  useIsolatedPath(dir);
}

function seed(opts: { endpoint?: string; publicHost?: string; createdAt?: number } = {}): void {
  const dir = process.env.HB_WG_DIR!;
  writeFileSync(
    join(dir, "wg0.conf"),
    `[Interface]\nPrivateKey = ${FAKE_WG_PRIVATE_KEY}\nListenPort = 51820\nAddress = 10.6.0.1/24\n\n[Peer]\nPublicKey = CPUB\nAllowedIPs = 10.6.0.2/32\n`,
  );
  const state = join(RUNTIME_DIR, "wireguard");
  mkdirSync(join(state, "clients"), { recursive: true });
  writeFileSync(
    join(state, "state.json"),
    JSON.stringify({
      iface: "wg0",
      listenPort: 51820,
      vpnCidr: "10.6.0.0/24",
      serverAddress: "10.6.0.1/24",
      endpoint: opts.endpoint ?? "",
      publicHost: opts.publicHost ?? "",
      lanCidr: "",
      outboundIface: "eth0",
      managedByHomebase: true,
      createdAt: 1,
      updatedAt: 1,
    }),
  );
  writeFileSync(
    join(state, "clients", "phone.json"),
    JSON.stringify({
      id: "phone",
      name: "phone",
      address: "10.6.0.2/32",
      publicKey: "CPUB",
      privateKey: "CPRIV",
      createdAt: opts.createdAt ?? 1,
    }),
  );
}

async function session(): Promise<Record<string, string>> {
  if (!passwordIsSet()) bootstrapPassword("Wg-endpoint-test-1!");
  const issued = await issueJwt({ kind: "session" });
  return { authorization: `Bearer ${issued.token}`, "content-type": "application/json" };
}

function octets(...parts: number[]): string {
  return parts.join(".");
}

describe("wireguard public endpoint routes", () => {
  test("a saved public host is the only client Endpoint, and the QR text matches it", async () => {
    fakeWg("");
    seed({ endpoint: "203.0.113.10:51820", publicHost: "203.0.113.10" });
    const headers = await session();
    const saved = await app.request("http://127.0.0.1/api/wireguard/endpoint", {
      method: "POST",
      headers,
      body: JSON.stringify({ endpoint: "198.51.100.8" }),
    });
    expect(saved.status).toBe(200);
    const config = await app.request("http://127.0.0.1/api/wireguard/clients/phone/config", { headers });
    expect(config.status).toBe(200);
    const body = (await config.json()) as { client: { config: string } };
    const endpoint = body.client.config.split("\n").find((line) => line.startsWith("Endpoint ="));
    expect(endpoint).toBe("Endpoint = 198.51.100.8:51820");
    expect(endpoint).not.toContain("192.0.2.20");
    expect(endpoint).not.toContain("203.0.113.10");
    expect(body.client.config).toContain("Endpoint = 198.51.100.8:51820");
    const stored = readFileSync(join(RUNTIME_DIR, "wireguard", "state.json"), "utf8");
    expect(stored).not.toContain("lanHost");
    expect(stored).not.toContain("192.0.2.");
  });

  test("private, loopback, and CGNAT addresses are refused", async () => {
    fakeWg("");
    seed({ endpoint: "203.0.113.10:51820", publicHost: "203.0.113.10" });
    const headers = await session();
    for (const endpoint of [octets(10, 1, 2, 3), octets(127, 0, 0, 1), octets(100, 64, 0, 8)]) {
      const res = await app.request("http://127.0.0.1/api/wireguard/endpoint", {
        method: "POST",
        headers,
        body: JSON.stringify({ endpoint }),
      });
      expect(res.status).toBe(400);
      const detail = await res.json();
      expect(JSON.stringify(detail)).not.toContain(endpoint);
    }
    const config = await app.request("http://127.0.0.1/api/wireguard/clients/phone/config", { headers });
    const body = (await config.json()) as { client: { config: string } };
    expect(body.client.config).toContain("Endpoint = 203.0.113.10:51820");
  });

  test("no public host means no client config and no LAN endpoint", async () => {
    fakeWg("");
    seed();
    const headers = await session();
    const config = await app.request("http://127.0.0.1/api/wireguard/clients/phone/config", { headers });
    expect(config.status).toBe(400);
    const detail = JSON.stringify(await config.json());
    expect(detail).toContain(PUBLIC_ENDPOINT_PROMPT);
    expect(detail).not.toContain("Endpoint =");
    expect(detail).not.toContain("192.0.2.20");
    const remote = await app.request("http://127.0.0.1/api/remote-access/wireguard/config", { headers });
    expect(remote.status).toBe(409);
    const issued = (await remote.json()) as { detail: string };
    expect(issued.detail).toContain(PUBLIC_ENDPOINT_PROMPT);
    expect(JSON.stringify(issued)).not.toContain("Endpoint =");
  });

  test("the LAN address is read live and is not written into state", async () => {
    fakeWg("");
    seed({ endpoint: "203.0.113.10:51820", publicHost: "203.0.113.10" });
    const headers = await session();
    const firstBody = (await wireguardStatus({
      readLan: () => "192.0.2.10",
    })) as { access: { lanHost: string | null; publicIp?: unknown } };
    expect(firstBody.access.lanHost).toBe("192.0.2.10");
    expect(firstBody.access.publicIp).toBeUndefined();
    const secondBody = (await wireguardStatus({
      readLan: () => "198.51.100.20",
    })) as {
      access: { lanHost: string | null; publicEndpoint: string | null; publicEndpointSource: string | null };
    };
    expect(secondBody.access.lanHost).toBe("198.51.100.20");
    expect(secondBody.access.publicEndpoint).toBe("203.0.113.10:51820");
    expect(secondBody.access.publicEndpointSource).toBe("configured");
    const http = await app.request("http://127.0.0.1/api/wireguard/status", { headers });
    const httpBody = (await http.json()) as { access: Record<string, unknown> };
    expect(httpBody.access.publicIp).toBeUndefined();
    expect("publicIp" in httpBody.access).toBe(false);
    const stored = readFileSync(join(RUNTIME_DIR, "wireguard", "state.json"), "utf8");
    expect(stored).not.toContain("192.0.2.10");
    expect(stored).not.toContain("198.51.100.20");
  });

  test("a peer that has never handshaken gets the reachability hint", async () => {
    fakeWg("SERVERPUB\tignored\t51820\toff\nCPUB\tnone\t\t10.6.0.2/32\t0\t0\t0\toff");
    seed({ endpoint: "203.0.113.10:51820", publicHost: "203.0.113.10", createdAt: 1 });
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/wireguard/status", { headers });
    const body = (await res.json()) as { access: { reachabilityHint: string | null } };
    expect(body.access.reachabilityHint).toContain("UDP 51820");
    expect(body.access.reachabilityHint).toContain("Tailscale");
    expect(body.access.reachabilityHint?.toLowerCase()).not.toContain("port forward");
  });
});
