/**
 * One apt/dnf installer for Tailscale, cloudflared, and WireGuard.
 * The key is fetched from the vendor URL and written to a file. Nothing is piped to a shell.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

export type DistroFamily = "apt" | "dnf" | "brew" | "unknown";

export type OsInfo = { id: string; like: string; codename: string };

export function parseOsRelease(text: string): OsInfo {
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eq = trimmed.indexOf("=");
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return {
    id: (values.ID || "").toLowerCase(),
    like: (values.ID_LIKE || "").toLowerCase(),
    codename: values.VERSION_CODENAME || values.UBUNTU_CODENAME || "",
  };
}

export function familyFromOs(info: OsInfo, platform = process.platform): DistroFamily {
  if (platform === "darwin") return "brew";
  const ids = `${info.id} ${info.like}`;
  if (/\b(debian|ubuntu|linuxmint|pop)\b/.test(ids)) return "apt";
  if (/\b(fedora|rhel|centos|rocky|almalinux)\b/.test(ids)) return "dnf";
  return "unknown";
}

export function readOsInfo(): OsInfo {
  try {
    if (existsSync("/etc/os-release")) return parseOsRelease(readFileSync("/etc/os-release", "utf8"));
  } catch {
    /* fall through */
  }
  return { id: "", like: "", codename: "" };
}

export function brewHint(brewPackage: string): string {
  return `On macOS, install with Homebrew: brew install ${brewPackage}`;
}

export type DistroInstall = {
  binary: string;
  packages: string[];
  /** Vendor signing key. Null for a package that is already in the distro repo. */
  keyUrl: string | null;
  /** An apt `deb …` line, or an https URL of a dnf .repo file. */
  repoLine: string | null;
  brewPackage: string;
  versionArgs?: string[];
  /** Extra root shell after the packages, still inside the one password prompt. */
  afterInstall?: string;
};

export type InstallResult = {
  ok: boolean;
  already: boolean;
  version: string | null;
  /** The package-manager script that was or would be run. */
  script: string;
  manualCommand: string;
  output: string;
  error: string | null;
};

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function signedByPath(repoLine: string): string | null {
  const match = /signed-by=([^\s\]]+)/.exec(repoLine);
  return match?.[1] ?? null;
}

/** The root script for this distro. Exported so tests can see the command without running it. */
export function buildInstallScript(input: DistroInstall, family: DistroFamily): string {
  const packages = input.packages.join(" ");
  if (family === "apt") {
    const lines = ["set -euo pipefail", "export DEBIAN_FRONTEND=noninteractive"];
    if (input.repoLine) {
      if (!input.repoLine.startsWith("deb ")) {
        throw new Error(`apt repo line must start with "deb ": ${input.repoLine}`);
      }
      if (!input.keyUrl) throw new Error("apt install is missing the vendor signing key URL");
      const keyPath = signedByPath(input.repoLine);
      if (!keyPath) throw new Error("apt repo line is missing signed-by=");
      lines.push(`mkdir -p /usr/share/keyrings`);
      lines.push(`curl -fsSL ${shQuote(input.keyUrl)} -o ${shQuote(keyPath)}`);
      lines.push(`chmod 644 ${shQuote(keyPath)}`);
      lines.push(
        `printf '%s\\n' ${shQuote(input.repoLine)} > ${shQuote(`/etc/apt/sources.list.d/${input.binary}.list`)}`,
      );
      lines.push("apt-get update -qq");
    }
    lines.push(`apt-get install -y ${packages}`);
    if (input.afterInstall) lines.push(input.afterInstall);
    return lines.join("\n");
  }
  if (family === "dnf") {
    const lines = ["set -euo pipefail"];
    if (input.repoLine) {
      if (!input.repoLine.startsWith("https://")) {
        throw new Error(`dnf repo must be an https URL: ${input.repoLine}`);
      }
      lines.push("mkdir -p /etc/yum.repos.d");
      lines.push(
        `curl -fsSL ${shQuote(input.repoLine)} -o ${shQuote(`/etc/yum.repos.d/${input.binary}.repo`)}`,
      );
    }
    lines.push(`dnf install -y ${packages}`);
    if (input.afterInstall) lines.push(input.afterInstall);
    return lines.join("\n");
  }
  throw new Error(`no package install for ${family}`);
}

function commandOnPath(bin: string): boolean {
  const result = spawnSync("sh", ["-c", `command -v ${bin}`], {
    encoding: "utf8",
    env: process.env,
    timeout: 5_000,
  });
  return result.status === 0 && Boolean((result.stdout || "").trim());
}

function runCapture(
  cmd: string,
  args: string[],
  timeoutMs: number,
  onLine?: (line: string) => void,
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let buf = "";
    const take = (chunk: string) => {
      out += chunk;
      buf += chunk;
      const parts = buf.split("\n");
      buf = parts.pop() || "";
      for (const line of parts) onLine?.(line);
    };
    child.stdout?.on("data", (chunk) => take(String(chunk)));
    child.stderr?.on("data", (chunk) => take(String(chunk)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buf.trim()) onLine?.(buf.trim());
      resolve({ code: code ?? 1, out });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      const text = err.message;
      onLine?.(text);
      resolve({ code: 127, out: text });
    });
  });
}

function binaryVersion(binary: string, args: string[]): string | null {
  const result = spawnSync(binary, args, {
    encoding: "utf8",
    env: process.env,
    timeout: 5_000,
  });
  const text = `${result.stdout || ""}${result.stderr || ""}`.trim();
  if (result.status !== 0 || !text) return null;
  return text.split("\n")[0]?.trim() || null;
}

function passwordDenied(code: number, out: string): boolean {
  return (
    code === 126 ||
    /not authorized|authentication (?:failed|dismissed|required)|dismissed the authentication|polkit/i.test(
      out,
    )
  );
}

function manualCommand(script: string, family: DistroFamily, brewPackage: string): string {
  if (family === "brew") return brewHint(brewPackage);
  return `sudo bash -c ${shQuote(script)}`;
}

/**
 * Skip when `binary` is already on PATH. Otherwise one root command
 * (pkexec in the app, sudo on the CLI, or direct when already root).
 */
export async function installDistroPackage(
  input: DistroInstall & { elevate: "pkexec" | "sudo" | "none"; versionArgs?: string[] },
  onLine?: (line: string) => void,
): Promise<InstallResult> {
  const versionArgs = input.versionArgs || ["--version"];
  if (commandOnPath(input.binary)) {
    const version = binaryVersion(input.binary, versionArgs);
    onLine?.(`${input.binary} is already installed${version ? ` (${version})` : ""}`);
    return {
      ok: true,
      already: true,
      version,
      script: "",
      manualCommand: "",
      output: "",
      error: null,
    };
  }
  const platform = process.platform;
  const info = readOsInfo();
  const family = familyFromOs(info, platform);
  if (family === "brew") {
    const hint = brewHint(input.brewPackage);
    onLine?.(hint);
    return {
      ok: false,
      already: false,
      version: null,
      script: hint,
      manualCommand: hint,
      output: hint,
      error: hint,
    };
  }
  if (family === "unknown") {
    const error = "This Linux distro is not apt or dnf, so Home Base will not guess a package install.";
    onLine?.(error);
    return {
      ok: false,
      already: false,
      version: null,
      script: "",
      manualCommand: "",
      output: error,
      error,
    };
  }
  let script = "";
  try {
    script = buildInstallScript(input, family);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    onLine?.(error);
    return {
      ok: false,
      already: false,
      version: null,
      script: "",
      manualCommand: "",
      output: error,
      error,
    };
  }
  for (const line of script.split("\n")) onLine?.(line);
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  const elevate = root ? "none" : input.elevate;
  if (!root && elevate === "none") {
    const error = "Install needs the administrator password.";
    const manual = manualCommand(script, family, input.brewPackage);
    onLine?.(error);
    return { ok: false, already: false, version: null, script, manualCommand: manual, output: error, error };
  }
  const argv =
    elevate === "pkexec"
      ? ["pkexec", "bash", "-c", script]
      : elevate === "sudo"
        ? ["sudo", "bash", "-c", script]
        : ["bash", "-c", script];
  onLine?.(`${argv[0]} bash -c <install>`);
  const ran = await runCapture(argv[0]!, argv.slice(1), 300_000, onLine);
  if (passwordDenied(ran.code, ran.out)) {
    const error = ran.out.trim() || "The administrator password prompt was denied.";
    return {
      ok: false,
      already: false,
      version: null,
      script,
      manualCommand: manualCommand(script, family, input.brewPackage),
      output: ran.out,
      error,
    };
  }
  if (ran.code !== 0) {
    const error = ran.out.trim() || `${input.binary} install failed (${ran.code})`;
    return {
      ok: false,
      already: false,
      version: null,
      script,
      manualCommand: manualCommand(script, family, input.brewPackage),
      output: ran.out,
      error,
    };
  }
  if (!commandOnPath(input.binary)) {
    const error = `${input.binary} is still not installed.\n${ran.out}`.trim();
    return {
      ok: false,
      already: false,
      version: null,
      script,
      manualCommand: manualCommand(script, family, input.brewPackage),
      output: ran.out,
      error,
    };
  }
  return {
    ok: true,
    already: false,
    version: binaryVersion(input.binary, versionArgs),
    script,
    manualCommand: manualCommand(script, family, input.brewPackage),
    output: ran.out,
    error: null,
  };
}
