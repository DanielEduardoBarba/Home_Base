/**
 * Tailscale sign-in through the login route. The CLI is faked.
 * No OAuth callback is started.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";
import { bindPort, RUNTIME_DIR } from "../../src/config";
import { parseTailscaleLoginUrl, runTailscaleLoginCli, _resetTailscaleLoginForTests } from "../../src/tailscale";
import { listTrace } from "../../src/trace";

const bins: string[] = [];
const savedPath = process.env.PATH;
const LOGIN = "https://login.tailscale.com/a/abc123test";

afterEach(() => {
  _resetTailscaleLoginForTests();
  process.env.PATH = savedPath;
  delete process.env.HB_TAILSCALE_LOGIN_TIMEOUT_MS;
  for (const dir of bins.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(join(RUNTIME_DIR, "remote_access.json"), { force: true });
  rmSync(join(RUNTIME_DIR, "wireguard", "state.json"), { force: true });
});

function writeBin(dir: string, body: string): void {
  const path = join(dir, "tailscale");
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
  process.env.PATH = `${dir}:/bin`;
}

async function session(): Promise<Record<string, string>> {
  if (!passwordIsSet()) bootstrapPassword("Tailscale-login-test-1!");
  const issued = await issueJwt({ kind: "session" });
  return { authorization: `Bearer ${issued.token}`, "content-type": "application/json" };
}

describe("parseTailscaleLoginUrl", () => {
  test("reads the URL Tailscale prints", () => {
    const text = "\nTo authenticate, visit:\n\n\t" + LOGIN + "\n\n";
    expect(parseTailscaleLoginUrl(text)).toBe(LOGIN);
    expect(parseTailscaleLoginUrl("no link here")).toBeNull();
  });
});

describe("tailscale login route", () => {
  test("the sign-in URL appears", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-login-url-"));
    bins.push(dir);
    const log = join(dir, "log");
    const status = join(dir, "status.json");
    writeFileSync(status, JSON.stringify({ BackendState: "NeedsLogin" }));
    writeBin(
      dir,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "status" ]; then cat ${JSON.stringify(status)}; exit 0; fi
if [ "$1" = "up" ]; then
  echo "To authenticate, visit:"
  echo ${JSON.stringify(LOGIN)}
  echo "tskey-auth-should-not-stick"
  sleep 30
fi
exit 0
`,
    );
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/remote-access/tailscale/login", {
      method: "POST",
      headers,
      body: "{}",
    });
    const body = (await res.json()) as { state: string; loginUrl: string | null };
    expect(res.status).toBe(200);
    expect(body.state).toBe("needs_login");
    expect(body.loginUrl).toBe(LOGIN);
    writeFileSync(
      status,
      JSON.stringify({
        BackendState: "Running",
        Self: {
          Online: true,
          DNSName: "host.example.ts.net.",
          TailscaleIPs: ["100.70.0.9"],
        },
      }),
    );
    const polled = (await (
      await app.request("http://127.0.0.1/api/remote-access/tailscale/login", { headers })
    ).json()) as { state: string; remoteUrl: string | null };
    expect(polled.state).toBe("running");
    expect(polled.remoteUrl).toBe(`http://host.example.ts.net:${bindPort()}`);
    expect(readFileSync(log, "utf8")).not.toContain("--auth-key=");
    const traced = listTrace(200).items.map((line) => line.message).join("\n");
    expect(traced).not.toContain("tskey-auth-should-not-stick");
    expect(traced).not.toContain(LOGIN);
    expect(traced).not.toContain("login.tailscale.com");
    const remote = join(RUNTIME_DIR, "remote_access.json");
    const state = join(RUNTIME_DIR, "wireguard", "state.json");
    for (const file of [remote, state]) {
      if (!exists(file)) continue;
      const text = readFileSync(file, "utf8");
      expect(text).not.toContain("tskey-");
      expect(text).not.toContain(LOGIN);
      expect(text).not.toContain("login.tailscale.com");
    }
  });

  test("sign-in times out and retry starts again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-login-timeout-"));
    bins.push(dir);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ BackendState: "NeedsLogin" }));
    writeBin(
      dir,
      `#!/bin/sh
if [ "$1" = "status" ]; then cat ${JSON.stringify(join(dir, "status.json"))}; exit 0; fi
if [ "$1" = "up" ]; then echo ${JSON.stringify(LOGIN)}; sleep 30; fi
exit 0
`,
    );
    process.env.HB_TAILSCALE_LOGIN_TIMEOUT_MS = "40";
    const headers = await session();
    const started = (await (
      await app.request("http://127.0.0.1/api/remote-access/tailscale/login", {
        method: "POST",
        headers,
        body: "{}",
      })
    ).json()) as { state: string; loginUrl: string | null };
    expect(started.loginUrl).toBe(LOGIN);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const res = await app.request("http://127.0.0.1/api/remote-access/tailscale/login", { headers });
    const body = (await res.json()) as { state: string; message: string | null };
    expect(body.state).toBe("timeout");
    expect(body.message).toMatch(/timed out/i);
    delete process.env.HB_TAILSCALE_LOGIN_TIMEOUT_MS;
    const again = await app.request("http://127.0.0.1/api/remote-access/tailscale/login", {
      method: "POST",
      headers,
      body: "{}",
    });
    const retried = (await again.json()) as { state: string; loginUrl: string | null };
    expect(retried.state).toBe("needs_login");
    expect(retried.loginUrl).toBe(LOGIN);
  });

  test("an already logged-in machine skips the sign-in link", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-login-in-"));
    bins.push(dir);
    const log = join(dir, "log");
    writeBin(
      dir,
      `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$1" = "status" ]; then
  echo '{"BackendState":"Running","Self":{"Online":true,"DNSName":"host.example.ts.net.","TailscaleIPs":["100.70.0.5"]}}'
  exit 0
fi
if [ "$1" = "serve" ]; then echo '{}'; exit 0; fi
exit 0
`,
    );
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/remote-access/tailscale/login", {
      method: "POST",
      headers,
      body: "{}",
    });
    const body = (await res.json()) as { state: string; remoteUrl: string; loginUrl: string | null };
    expect(body.state).toBe("running");
    expect(body.remoteUrl).toBe(`http://host.example.ts.net:${bindPort()}`);
    expect(body.loginUrl).toBeNull();
    expect(readFileSync(log, "utf8")).not.toContain("up ");
    const polled = await app.request("http://127.0.0.1/api/remote-access/tailscale/login", { headers });
    const again = (await polled.json()) as { state: string };
    expect(again.state).toBe("running");
  });

  test("login expired and not installed are visible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-login-exp-"));
    bins.push(dir);
    writeFileSync(
      join(dir, "status.json"),
      JSON.stringify({ BackendState: "NeedsLogin", AuthURL: LOGIN }) + "\n",
    );
    writeBin(
      dir,
      `#!/bin/sh
if [ "$1" = "status" ]; then
  echo "login expired" >&2
  cat ${JSON.stringify(join(dir, "status.json"))}
  exit 0
fi
if [ "$1" = "up" ]; then echo ${JSON.stringify(LOGIN)}; sleep 30; fi
exit 0
`,
    );
    const headers = await session();
    const expired = (await (
      await app.request("http://127.0.0.1/api/remote-access/tailscale/login", {
        method: "POST",
        headers,
        body: "{}",
      })
    ).json()) as { state: string; loginUrl: string | null; message: string | null };
    expect(expired.state).toBe("login_expired");
    expect(expired.loginUrl).toBe(LOGIN);
    expect(expired.message).toMatch(/expired/i);

    _resetTailscaleLoginForTests();
    process.env.PATH = "/bin";
    const missing = (await (
      await app.request("http://127.0.0.1/api/remote-access/tailscale/login", { headers })
    ).json()) as { state: string; installs: { os: string }[] };
    expect(missing.state).toBe("not_installed");
    expect(missing.installs.map((item) => item.os)).toEqual([
      "Linux",
      "macOS",
      "Windows",
      "iPhone",
      "Android",
    ]);
  });

  test("the CLI prints the MagicDNS URL when Tailscale is already signed in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-login-cli-"));
    bins.push(dir);
    writeBin(
      dir,
      `#!/bin/sh
if [ "$1" = "status" ]; then
  echo '{"BackendState":"Running","Self":{"Online":true,"DNSName":"host.example.ts.net.","TailscaleIPs":["100.70.0.8"]}}'
  exit 0
fi
if [ "$1" = "serve" ]; then echo '{}'; exit 0; fi
exit 0
`,
    );
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      expect(await runTailscaleLoginCli()).toBe(0);
    } finally {
      console.log = orig;
    }
    expect(lines.join("\n")).toContain(`http://host.example.ts.net:${bindPort()}`);
  });
});

function exists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
