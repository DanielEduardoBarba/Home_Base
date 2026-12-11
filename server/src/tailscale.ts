/**
 * Tailscale is the default remote path: no port forward, no DMZ, no static
 * public IP. Home Base does not run sudo. When this process is root (the
 * production homebased unit), it enables tailscaled and runs `tailscale up`.
 * Otherwise the status carries the exact command to copy.
 * Auth keys stay in the secrets vault (0600) and are never logged.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bindPort, RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { lanHost } from "./network";
import { registerExtraValueRedactor, redactSecrets } from "./redact";
import type { RouteClientConfig } from "./remote_routes";
import { tailscaleUpArgs } from "./remote_routes";
import {
  decryptFromFile,
  encryptToFile,
  secretDisplayHint,
} from "./secrets_vault";
import { appendTrace } from "./trace";

const AUTH_KEY_PATH = join(RUNTIME_DIR, "tailscale_auth_key.enc");
const STATE_PATH = join(RUNTIME_DIR, "remote_access.json");

type StoredTailscale = {
  remoteUrl: string | null;
  serveUrl: string | null;
  magicDns: string | null;
  tailscaleIp: string | null;
  advertiseLan: boolean;
};

function emptyStored(): StoredTailscale {
  return {
    remoteUrl: null,
    serveUrl: null,
    magicDns: null,
    tailscaleIp: null,
    advertiseLan: false,
  };
}

function loadStored(): StoredTailscale {
  if (!existsSync(STATE_PATH)) return emptyStored();
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Partial<StoredTailscale>;
    return {
      ...emptyStored(),
      remoteUrl: raw.remoteUrl ?? null,
      serveUrl: raw.serveUrl ?? null,
      magicDns: raw.magicDns ?? null,
      tailscaleIp: raw.tailscaleIp ?? null,
      advertiseLan: raw.advertiseLan === true,
    };
  } catch (err) {
    throw new Error(
      `remote access settings could not be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function saveStored(next: StoredTailscale): void {
  ensureRuntimeDirs();
  writeFileSync(STATE_PATH, JSON.stringify({ ...next, source: "tailscale", updatedAt: Date.now() / 1000 }, null, 2) + "\n", {
    mode: 0o600,
  });
  chmodSync(STATE_PATH, 0o600);
}

function currentLanCidr(): string {
  const ip = lanHost();
  const parts = (ip || "").split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return "192.168.1.0/24";
  }
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

export const TAILSCALE_INSTALL_COMMAND =
  "curl -fsSL https://tailscale.com/install.sh | sh";
export const TAILSCALE_UP_COMMAND = "sudo tailscale up";

export type TailscalePublic = {
  id: "tailscale";
  up: boolean;
  url: string | null;
  installed: boolean;
  connected: boolean;
  needsLogin: boolean;
  backendState: string | null;
  tailscaleIp: string | null;
  magicDns: string | null;
  remoteUrl: string | null;
  serveUrl: string | null;
  authUrl: string | null;
  authKeyHint: string | null;
  advertiseLan: boolean;
  lanCidr: string | null;
  routeApproval: string | null;
  installCommand: string;
  upCommand: string;
  bootError: string | null;
  serveError: string | null;
  error: string | null;
};

type ParsedStatus = {
  backendState: string | null;
  authUrl: string | null;
  online: boolean;
  magicDns: string | null;
  tailscaleIp: string | null;
  hostName: string | null;
};

function scrub(text: string, secret: string | null): string {
  let out = redactSecrets(text);
  const key = secret?.trim() || "";
  if (key) out = out.split(key).join("[redacted]");
  return out;
}

function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
): { ok: boolean; stdout: string; stderr: string; code: number } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs });
  return {
    ok: r.status === 0,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    code: r.status ?? 1,
  };
}

function commandOnPath(bin: string): boolean {
  // `sh -c` inherits PATH. A login shell (`bash -lc`) would reset it and hide a test double.
  const r = run("sh", ["-c", `command -v ${bin}`], 5_000);
  return r.ok && Boolean(r.stdout.trim());
}

export function tailscaleAuthKeyHint(): string | null {
  if (!existsSync(AUTH_KEY_PATH)) return null;
  const plain = decryptFromFile(AUTH_KEY_PATH);
  if (!plain) return null;
  armAuthKeyRedactor(plain);
  return secretDisplayHint(plain);
}

function readAuthKey(): string | null {
  if (!existsSync(AUTH_KEY_PATH)) return null;
  const plain = decryptFromFile(AUTH_KEY_PATH);
  if (!plain?.trim()) return null;
  armAuthKeyRedactor(plain.trim());
  return plain.trim();
}

export function armAuthKeyRedactor(secret: string | null): void {
  const key = secret?.trim() || "";
  if (!key) return;
  registerExtraValueRedactor((s) => (s.includes(key) ? s.split(key).join("[redacted]") : s));
}

export function storeTailscaleAuthKey(key: string): { hint: string } {
  const trimmed = key.trim();
  if (trimmed.length < 8) {
    throw new Error("Tailscale auth key is too short");
  }
  ensureRuntimeDirs();
  armAuthKeyRedactor(trimmed);
  encryptToFile(AUTH_KEY_PATH, trimmed);
  try {
    chmodSync(AUTH_KEY_PATH, 0o600);
  } catch {
    throw new Error("could not set tailscale auth key file to mode 0600");
  }
  appendTrace("info", "Tailscale auth key stored", "tailscale");
  return { hint: secretDisplayHint(trimmed) };
}

export function clearTailscaleAuthKey(): void {
  if (existsSync(AUTH_KEY_PATH)) unlinkSync(AUTH_KEY_PATH);
  appendTrace("info", "Tailscale auth key cleared", "tailscale");
}

function dnsName(raw: string | null | undefined): string | null {
  const name = (raw || "").trim().replace(/\.$/, "").toLowerCase();
  return name || null;
}

function parseStatus(stdout: string): ParsedStatus | null {
  try {
    const json = JSON.parse(stdout) as {
      BackendState?: string;
      AuthURL?: string;
      Self?: {
        Online?: boolean;
        DNSName?: string;
        HostName?: string;
        TailscaleIPs?: string[];
      } | null;
    };
    const ips = json.Self?.TailscaleIPs || [];
    const v4 = ips.find((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip)) || null;
    return {
      backendState: json.BackendState || null,
      authUrl: (json.AuthURL || "").trim() || null,
      online: Boolean(json.Self?.Online),
      magicDns: dnsName(json.Self?.DNSName),
      tailscaleIp: v4,
      hostName: json.Self?.HostName || null,
    };
  } catch {
    return null;
  }
}

function serveUrlFrom(stdout: string, magicDns: string | null): { url: string | null; error: string | null } {
  if (!magicDns) return { url: null, error: null };
  const text = stdout.trim();
  if (!text) return { url: null, error: null };
  try {
    const json = JSON.parse(text) as { Web?: Record<string, unknown>; TCP?: Record<string, { HTTPS?: boolean }> };
    const web = json.Web || {};
    for (const key of Object.keys(web)) {
      if (key.toLowerCase().includes(magicDns) || key.endsWith(":443")) {
        return { url: `https://${magicDns}`, error: null };
      }
    }
    const tcp = json.TCP?.["443"];
    if (tcp?.HTTPS) return { url: `https://${magicDns}`, error: null };
    return { url: null, error: null };
  } catch {
    return { url: null, error: "tailscale serve status was not JSON" };
  }
}

function upCommand(advertiseLan: boolean, lanCidr: string | null): string {
  const planned = tailscaleUpArgs({ advertiseLan, lanCidr, authKey: null });
  return `sudo tailscale ${planned.args.join(" ")}`;
}

function routeApproval(advertiseLan: boolean, lanCidr: string | null): string | null {
  if (!advertiseLan || !lanCidr) return null;
  return `Approve ${lanCidr} in the Tailscale admin console before other devices can use that route.`;
}

function publish(
  partial: Partial<TailscalePublic> & Pick<TailscalePublic, "installed">,
  advertiseLan: boolean,
  lanCidr: string | null,
): TailscalePublic {
  const body = {
    connected: false,
    needsLogin: false,
    backendState: null,
    tailscaleIp: null,
    magicDns: null,
    remoteUrl: null,
    serveUrl: null,
    authUrl: null,
    authKeyHint: tailscaleAuthKeyHint(),
    advertiseLan,
    lanCidr,
    routeApproval: routeApproval(advertiseLan, lanCidr),
    installCommand: TAILSCALE_INSTALL_COMMAND,
    upCommand: upCommand(advertiseLan, lanCidr),
    bootError: null,
    serveError: null,
    error: null,
    ...partial,
  };
  return {
    ...body,
    id: "tailscale",
    up: body.connected,
    url: body.remoteUrl,
  };
}

function remoteUrlFor(magicDns: string | null): string | null {
  if (!magicDns) return null;
  return `http://${magicDns}:${bindPort()}`;
}

export function tailscaleStatus(opts: {
  advertiseLan: boolean;
  lanCidr: string | null;
} = { advertiseLan: false, lanCidr: null }): TailscalePublic {
  if (!commandOnPath("tailscale")) {
    return publish({ installed: false }, opts.advertiseLan, opts.lanCidr);
  }
  const status = run("tailscale", ["status", "--json"], 8_000);
  const parsed = parseStatus(status.stdout);
  if (!parsed) {
    return publish(
      {
        installed: true,
        error: scrub(status.stderr || status.stdout || "tailscale status failed", readAuthKey()),
      },
      opts.advertiseLan,
      opts.lanCidr,
    );
  }
  const connected = parsed.backendState === "Running" && parsed.online && Boolean(parsed.magicDns);
  let serveUrl: string | null = null;
  let serveError: string | null = null;
  if (connected) {
    const serve = run("tailscale", ["serve", "status", "--json"], 8_000);
    if (!serve.ok && (serve.stderr.trim() || serve.stdout.trim())) {
      serveError = scrub(serve.stderr || serve.stdout, readAuthKey());
    } else {
      const parsedServe = serveUrlFrom(serve.stdout, parsed.magicDns);
      serveUrl = parsedServe.url;
      serveError = parsedServe.error;
    }
  }
  return publish(
    {
      installed: true,
      connected,
      needsLogin: !connected,
      backendState: parsed.backendState,
      tailscaleIp: parsed.tailscaleIp,
      magicDns: parsed.magicDns,
      remoteUrl: remoteUrlFor(parsed.magicDns),
      serveUrl,
      authUrl: connected ? null : parsed.authUrl,
      serveError,
    },
    opts.advertiseLan,
    opts.lanCidr,
  );
}

function remember(live: TailscalePublic): TailscalePublic {
  const stored = loadStored();
  const magicDns = live.magicDns || stored.magicDns;
  const remoteUrl = live.remoteUrl || stored.remoteUrl;
  const next: TailscalePublic = {
    ...live,
    magicDns,
    remoteUrl,
    serveUrl: live.serveUrl || stored.serveUrl,
    tailscaleIp: live.tailscaleIp || stored.tailscaleIp,
    advertiseLan: stored.advertiseLan,
    url: remoteUrl,
    up: live.connected,
  };
  if (live.magicDns && live.remoteUrl) {
    saveStored({
      remoteUrl: live.remoteUrl,
      serveUrl: live.serveUrl,
      magicDns: live.magicDns,
      tailscaleIp: live.tailscaleIp,
      advertiseLan: stored.advertiseLan,
    });
  }
  return next;
}

/** Tailscale route status. Does not start or stop WireGuard or Cloudflare. */
export function status(): TailscalePublic {
  const stored = loadStored();
  const live = tailscaleStatus({
    advertiseLan: stored.advertiseLan,
    lanCidr: currentLanCidr(),
  });
  return remember(live);
}

/**
 * Enable tailscaled and bring this node up. Auth keys are never logged.
 * Flags refuse MagicDNS-on-the-host, accepted routes, exit nodes, and
 * Tailscale iptables so wg0 and the LAN stay as they are.
 */
export function up(): TailscalePublic {
  const stored = loadStored();
  const opts = { advertiseLan: stored.advertiseLan, lanCidr: currentLanCidr() };
  armAuthKeyRedactor(readAuthKey());
  if (!commandOnPath("tailscale")) {
    return remember(publish({ installed: false }, opts.advertiseLan, opts.lanCidr));
  }
  const planned = tailscaleUpArgs({
    authKey: readAuthKey(),
    advertiseLan: opts.advertiseLan,
    lanCidr: opts.lanCidr,
  });
  if (planned.error) {
    appendTrace("warn", planned.error, "tailscale");
    return { ...status(), error: planned.error, up: false };
  }
  let bootError: string | null = null;
  if (commandOnPath("systemctl")) {
    const enabled = run("systemctl", ["enable", "--now", "tailscaled"], 20_000);
    if (!enabled.ok) {
      bootError = scrub(enabled.stderr || enabled.stdout || "systemctl enable tailscaled failed", readAuthKey());
      appendTrace("warn", `tailscaled was not enabled: ${bootError}`, "tailscale");
    }
  } else {
    bootError = "systemctl is not installed, so tailscaled was not enabled for boot";
    appendTrace("warn", bootError, "tailscale");
  }

  const before = tailscaleStatus(opts);
  const secret = readAuthKey();
  if (before.connected || secret) {
    const result = run("tailscale", planned.args, 30_000);
    if (!result.ok) {
      const error = scrub(result.stderr || result.stdout || "tailscale up failed", secret);
      appendTrace("warn", `tailscale up failed: ${error}`, "tailscale");
      return { ...remember(tailscaleStatus(opts)), bootError, error, up: false };
    }
    appendTrace("info", "tailscale up finished", "tailscale");
  }

  return { ...remember(tailscaleStatus(opts)), bootError };
}

/** Log out of Tailscale only. wg0 and cloudflared are left alone. */
export function down(): TailscalePublic {
  if (!commandOnPath("tailscale")) return status();
  const result = run("tailscale", ["down"], 20_000);
  const after = status();
  if (!result.ok) {
    const error = scrub(result.stderr || result.stdout || "tailscale down failed", readAuthKey());
    appendTrace("warn", `tailscale down failed: ${error}`, "tailscale");
    return { ...after, up: false, connected: false, error };
  }
  appendTrace("info", "tailscale down finished", "tailscale");
  return { ...after, up: false, connected: false };
}

export function clientConfig(): RouteClientConfig {
  const current = status();
  if (!current.url) {
    return {
      id: "tailscale",
      url: null,
      text: null,
      error: current.error || (current.installed ? "Tailscale has no MagicDNS name yet" : "tailscale is not installed"),
    };
  }
  const lines = [current.url];
  if (current.serveUrl) lines.push(current.serveUrl);
  return { id: "tailscale", url: current.url, text: lines.join("\n"), error: current.error };
}

export function setAdvertiseLan(on: boolean): TailscalePublic {
  const stored = loadStored();
  saveStored({ ...stored, advertiseLan: on });
  return up();
}
