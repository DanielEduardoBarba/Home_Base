/**
 * Each remote tool through the HTTP routes, with the other CLIs absent.
 * Fakes stand in for tailscale, cloudflared, wg, and systemctl.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";
import { bindPort, RUNTIME_DIR } from "../../src/config";
import { reconcileWireguardPeers } from "../../src/wireguard";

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
  rmSync(join(RUNTIME_DIR, "remote_access.json"), { force: true });
  rmSync(join(RUNTIME_DIR, "cloudflare_tunnel.json"), { force: true });
  rmSync(join(RUNTIME_DIR, "wireguard"), { recursive: true, force: true });
});

function writeBin(dir: string, name: string, body: string): void {
  const path = join(dir, name);
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
}

/** Tools the fakes and `command -v` actually exec. Never wg, tailscale, or cloudflared. */
const SYSTEM_TOOLS = ["sh", "bash", "cat", "chmod", "grep", "mkdir", "rm", "sleep", "touch", "which"];

function usePath(dir: string): void {
  for (const name of SYSTEM_TOOLS) {
    const dest = join(dir, name);
    if (existsSync(dest)) continue;
    const src = ["/bin", "/usr/bin"].map((root) => join(root, name)).find((path) => existsSync(path));
    if (src) symlinkSync(src, dest);
  }
  // Only this directory. `/bin` is `/usr/bin` on merged systems, so a real wg would win.
  process.env.PATH = dir;
}

async function session(): Promise<Record<string, string>> {
  if (!passwordIsSet()) bootstrapPassword("Remote-tools-test-1!");
  const issued = await issueJwt({ kind: "session" });
  return { authorization: `Bearer ${issued.token}` };
}

function runningTailscale(dir: string, log: string): void {
  const running = join(dir, "running.json");
  const loggedOut = join(dir, "logged-out.json");
  writeFileSync(
    running,
    JSON.stringify({
      BackendState: "Running",
      Self: {
        Online: true,
        DNSName: "host.example.ts.net.",
        TailscaleIPs: ["100.101.102.103"],
        HostName: "host",
      },
    }),
  );
  writeFileSync(loggedOut, JSON.stringify({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/abc" }));
  const flag = join(dir, "down");
  writeBin(
    dir,
    "tailscale",
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "down" ]; then touch ${JSON.stringify(flag)}; exit 0; fi
if [ "$1" = "status" ]; then
  if [ -f ${JSON.stringify(flag)} ]; then cat ${JSON.stringify(loggedOut)}; else cat ${JSON.stringify(running)}; fi
  exit 0
fi
if [ "$1" = "serve" ]; then echo '{}'; exit 0; fi
if [ "$1" = "up" ]; then exit 0; fi
exit 0
`,
  );
}

function systemctl(dir: string, log: string): void {
  const stopped = join(dir, "stopped");
  writeBin(
    dir,
    "systemctl",
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "stop" ]; then echo "$2" >> ${JSON.stringify(stopped)}; exit 0; fi
if [ "$1" = "is-active" ]; then
  if grep -qx "$2" ${JSON.stringify(stopped)} 2>/dev/null; then echo inactive; exit 3; fi
  echo active
  exit 0
fi
exit 0
`,
  );
}

function wireguardBins(dir: string, log: string): void {
  writeBin(
    dir,
    "wg",
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "pubkey" ]; then echo SERVERPUB; exit 0; fi
if [ "$1" = "genkey" ]; then echo GENPRIV; exit 0; fi
exit 0
`,
  );
  writeBin(dir, "wg-quick", "#!/bin/sh\nexit 0\n");
}

function seedWg(): void {
  const dir = mkdtempSync(join(tmpdir(), "hb-wg-route-"));
  bins.push(dir);
  process.env.HB_WG_DIR = dir;
  process.env.HB_WG_TEST = "1";
  writeFileSync(
    join(dir, "wg0.conf"),
    "[Interface]\nPrivateKey = wM8Zkf+oRlp9wa5/HDSRIOMfy2ojFf0FA5DGm5SKAEc=\nListenPort = 51820\n",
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
      endpoint: "vpn.example.net:51820",
      endpointPinned: true,
      lanCidr: "192.168.1.0/24",
      lanHost: "192.168.1.201",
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
      createdAt: 1,
    }),
  );
}

describe("remote tools through the API", () => {
  test("tailscale alone, with wireguard and cloudflared missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-ts-"));
    bins.push(dir);
    const log = join(dir, "tailscale.log");
    runningTailscale(dir, log);
    systemctl(dir, join(dir, "systemctl.log"));
    usePath(dir);
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/remote-access", { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      selected: string;
      remoteUrl: string;
      tailscale: { installed: boolean; up: boolean; magicDns: string };
      wireguard: { installed: boolean };
      cloudflare: { installed: boolean };
      errors: { id: string }[];
    };
    expect(body.tailscale.installed).toBe(true);
    expect(body.tailscale.up).toBe(true);
    expect(body.tailscale.magicDns).toBe("host.example.ts.net");
    expect(body.remoteUrl).toBe(`http://host.example.ts.net:${bindPort()}`);
    expect(body.selected).toBe("tailscale");
    expect(body.wireguard.installed).toBe(false);
    expect(body.cloudflare.installed).toBe(false);
    expect(body.errors).toEqual([]);
    const up = await app.request("http://127.0.0.1/api/remote-access/tailscale/up", {
      method: "POST",
      headers,
    });
    expect(up.status).toBe(200);
    const flags = readFileSync(log, "utf8");
    expect(flags).toContain("--accept-dns=false");
    expect(flags).toContain("--accept-routes=false");
    expect(flags).toContain("--netfilter-mode=off");
    expect(flags).not.toContain("--advertise-exit-node=true");
  });

  test("wireguard alone, with tailscale and cloudflared missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-wg-only-"));
    bins.push(dir);
    const log = join(dir, "wg.log");
    wireguardBins(dir, log);
    systemctl(dir, join(dir, "systemctl.log"));
    usePath(dir);
    seedWg();
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/remote-access", { headers });
    const body = (await res.json()) as {
      selected: string;
      wireguard: { installed: boolean; up: boolean };
      tailscale: { installed: boolean };
      cloudflare: { installed: boolean };
    };
    expect(body.tailscale.installed).toBe(false);
    expect(body.cloudflare.installed).toBe(false);
    expect(body.wireguard.installed).toBe(true);
    expect(body.selected).toBeNull();
    const config = await app.request("http://127.0.0.1/api/remote-access/wireguard/config", { headers });
    expect(config.status).toBe(200);
    const issued = (await config.json()) as { text: string };
    const dns = issued.text.split("\n").find((line) => line.startsWith("DNS ="));
    expect(dns).toBe("DNS = 1.1.1.1, 8.8.8.8");
    expect(dns).not.toContain("ts.net");
    expect(readFileSync(log, "utf8")).toContain("set");
    const key = readFileSync(join(process.env.HB_WG_DIR || "", "wg0.conf"), "utf8");
    expect(key).toContain("PrivateKey = wM8Zkf+oRlp9wa5/HDSRIOMfy2ojFf0FA5DGm5SKAEc=");
  });

  test("cloudflare alone, with tailscale and wireguard missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-cf-"));
    bins.push(dir);
    writeBin(dir, "cloudflared", "#!/bin/sh\nexit 0\n");
    systemctl(dir, join(dir, "systemctl.log"));
    usePath(dir);
    writeFileSync(
      join(RUNTIME_DIR, "cloudflare_tunnel.json"),
      JSON.stringify({ hostname: "home.example.com", mode: "token" }) + "\n",
    );
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/remote-access", { headers });
    const body = (await res.json()) as {
      selected: string;
      cloudflare: { installed: boolean; up: boolean; url: string };
      tailscale: { installed: boolean };
      wireguard: { installed: boolean };
    };
    expect(body.tailscale.installed).toBe(false);
    expect(body.wireguard.installed).toBe(false);
    expect(body.cloudflare.installed).toBe(true);
    expect(body.cloudflare.up).toBe(true);
    expect(body.cloudflare.url).toBe("https://home.example.com");
    expect(body.selected).toBeNull();
  });

  test("all three together, and one failure does not hide the others", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-all-"));
    bins.push(dir);
    const tsLog = join(dir, "tailscale.log");
    runningTailscale(dir, tsLog);
    wireguardBins(dir, join(dir, "wg.log"));
    writeBin(dir, "cloudflared", "#!/bin/sh\nexit 0\n");
    const scLog = join(dir, "systemctl.log");
    systemctl(dir, scLog);
    usePath(dir);
    seedWg();
    writeFileSync(
      join(RUNTIME_DIR, "cloudflare_tunnel.json"),
      JSON.stringify({ hostname: "home.example.com" }) + "\n",
    );
    const headers = await session();
    const together = (await (await app.request("http://127.0.0.1/api/remote-access", { headers })).json()) as {
      selected: string;
      errors: { id: string; error: string }[];
      tailscale: { up: boolean };
      wireguard: { up: boolean };
      cloudflare: { up: boolean };
    };
    expect(together.tailscale.up).toBe(true);
    expect(together.wireguard.up).toBe(true);
    expect(together.cloudflare.up).toBe(true);
    expect(together.selected).toBe("tailscale");
    expect(together.errors).toEqual([]);

    writeBin(
      dir,
      "tailscale",
      `#!/bin/sh
echo "tailscaled is not running" >&2
exit 1
`,
    );
    const failed = (await (await app.request("http://127.0.0.1/api/remote-access", { headers })).json()) as {
      selected: string;
      errors: { id: string; error: string }[];
      wireguard: { up: boolean };
      cloudflare: { url: string };
    };
    expect(failed.errors.some((item) => item.id === "tailscale" && item.error.includes("not running"))).toBe(true);
    expect(failed.wireguard.up).toBe(true);
    expect(failed.cloudflare.url).toBe("https://home.example.com");
    expect(failed.selected).toBeNull();

    const down = await app.request("http://127.0.0.1/api/remote-access/wireguard/down", {
      method: "POST",
      headers,
    });
    expect(down.status).toBe(200);
    expect(readFileSync(scLog, "utf8")).toContain("stop wg-quick@wg0");
    expect(readFileSync(join(RUNTIME_DIR, "cloudflare_tunnel.json"), "utf8")).toContain("home.example.com");
  });

  test("tailscale up has no auth key, and the old auth-key route is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-key-"));
    bins.push(dir);
    const log = join(dir, "tailscale.log");
    runningTailscale(dir, log);
    systemctl(dir, join(dir, "systemctl.log"));
    usePath(dir);
    const headers = {
      ...(await session()),
      "content-type": "application/json",
    };
    const gone = await app.request("http://127.0.0.1/api/remote-access/tailscale/auth-key", {
      method: "POST",
      headers,
      body: JSON.stringify({ authKey: "not-used" }),
    });
    expect(gone.status).toBe(404);
    const up = await app.request("http://127.0.0.1/api/remote-access/tailscale/up", {
      method: "POST",
      headers,
    });
    expect(up.status).toBe(200);
    expect(readFileSync(log, "utf8")).not.toContain("--auth-key=");
    expect(existsSync(join(RUNTIME_DIR, "tailscale_auth_key.enc"))).toBe(false);
  });

  test("daemon reconcile keeps the server key and registers the existing peers", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-reconcile-"));
    bins.push(dir);
    const log = join(dir, "wg.log");
    wireguardBins(dir, log);
    systemctl(dir, join(dir, "systemctl.log"));
    usePath(dir);
    process.env.HB_WG_DIR = dir;
    const peers: [string, string][] = [
      ["TESTPEER1aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=", "10.6.0.2/32"],
      ["TESTPEER2bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb=", "10.6.0.3/32"],
      ["TESTPEER3cccccccccccccccccccccccccccccccc=", "10.6.0.4/32"],
    ];
    const conf = [
      "[Interface]",
      "PrivateKey = wM8Zkf+oRlp9wa5/HDSRIOMfy2ojFf0FA5DGm5SKAEc=",
      "ListenPort = 51821",
      "",
      ...peers.flatMap(([key, ip]) => ["[Peer]", `PublicKey = ${key}`, `AllowedIPs = ${ip}`, ""]),
    ].join("\n");
    writeFileSync(join(dir, "wg0.conf"), conf);
    const result = reconcileWireguardPeers();
    const written = readFileSync(join(dir, "wg0.conf"), "utf8");
    expect(written).toContain("PrivateKey = wM8Zkf+oRlp9wa5/HDSRIOMfy2ojFf0FA5DGm5SKAEc=");
    expect(written).toContain("ListenPort = 51820");
    expect(written).not.toContain("51821");
    for (const [key] of peers) expect(written).toContain(key);
    expect(result.serverKeyUnchanged).toBe(true);
    expect(result.portNormalized).toBe(true);
    expect(readFileSync(log, "utf8")).toContain("syncconf");
    const clients = join(RUNTIME_DIR, "wireguard", "clients");
    const saved = readdirSync(clients).map((name) => readFileSync(join(clients, name), "utf8")).join("\n");
    for (const [key] of peers) expect(saved).toContain(key);
  });
});
