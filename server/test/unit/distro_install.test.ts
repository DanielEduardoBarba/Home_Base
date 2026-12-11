/**
 * Package installs through the HTTP routes. apt/dnf and pkexec are fakes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";
import { buildInstallScript, familyFromOs, parseOsRelease } from "../../src/distro_install";

const bins: string[] = [];
const savedPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = savedPath;
  delete process.env.HB_INSTALL_MODE;
  for (const dir of bins.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakePkexec(dir: string, log: string): void {
  writeFileSync(
    join(dir, "pkexec"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
if [ "$HB_INSTALL_MODE" = "deny" ]; then echo "Not authorized" >&2; exit 126; fi
if [ "$HB_INSTALL_MODE" = "fail" ]; then echo "E: Unable to locate package" >&2; exit 100; fi
# success: the package names in the script become binaries
for name in tailscale cloudflared wg; do
  printf '%s\\n' '#!/bin/sh' 'echo 1.2.3' > '${dir}'/$name
  chmod 755 '${dir}'/$name
done
exit 0
`,
    { mode: 0o755 },
  );
  chmodSync(join(dir, "pkexec"), 0o755);
}

/** Tools the fakes and `command -v` actually exec. Never wg, tailscale, or cloudflared. */
const SYSTEM_TOOLS = ["sh", "bash", "cat", "chmod", "grep", "mkdir", "rm", "sleep", "touch", "which"];

function linkSystemTools(dir: string): void {
  for (const name of SYSTEM_TOOLS) {
    const dest = join(dir, name);
    if (existsSync(dest)) continue;
    const src = ["/bin", "/usr/bin"].map((root) => join(root, name)).find((path) => existsSync(path));
    if (src) symlinkSync(src, dest);
  }
}

function useBin(dir: string): void {
  bins.push(dir);
  linkSystemTools(dir);
  // Only this directory. `/bin` is `/usr/bin` on merged systems, so a real wg would win.
  process.env.PATH = dir;
}

async function session(): Promise<Record<string, string>> {
  if (!passwordIsSet()) bootstrapPassword("Install-test-pass-1!");
  const issued = await issueJwt({ kind: "session" });
  return { authorization: `Bearer ${issued.token}`, "content-type": "application/json" };
}

async function install(path: string, headers: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await app.request(path, { method: "POST", headers, body: "{}" });
  const text = await res.text();
  const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const done = lines.find((line) => line.done === true);
  if (!done) throw new Error(`no done event in ${text}`);
  return done;
}

describe("distro detection and install scripts", () => {
  test("ubuntu is apt and fedora is dnf", () => {
    const ubuntu = parseOsRelease('ID=ubuntu\nID_LIKE=debian\nVERSION_CODENAME=noble\n');
    expect(familyFromOs(ubuntu, "linux")).toBe("apt");
    expect(ubuntu.codename).toBe("noble");
    const fedora = parseOsRelease('ID=fedora\nVERSION_ID=40\n');
    expect(familyFromOs(fedora, "linux")).toBe("dnf");
    expect(familyFromOs(parseOsRelease(""), "darwin")).toBe("brew");
  });

  test("each tool's apt script uses the vendor key and package", () => {
    const tailscale = buildInstallScript(
      {
        binary: "tailscale",
        packages: ["tailscale"],
        keyUrl: "https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg",
        repoLine:
          "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu noble main",
        brewPackage: "tailscale",
        afterInstall: "systemctl enable --now tailscaled",
      },
      "apt",
    );
    expect(tailscale).toContain("https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg");
    expect(tailscale).toContain("apt-get install -y tailscale");
    expect(tailscale).toContain("systemctl enable --now tailscaled");
    expect(tailscale).not.toContain("curl -fsSL https://tailscale.com/install.sh | sh");

    const cloud = buildInstallScript(
      {
        binary: "cloudflared",
        packages: ["cloudflared"],
        keyUrl: "https://pkg.cloudflare.com/cloudflare-main.gpg",
        repoLine:
          "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main",
        brewPackage: "cloudflared",
      },
      "apt",
    );
    expect(cloud).toContain("https://pkg.cloudflare.com/cloudflare-main.gpg");
    expect(cloud).toContain("apt-get install -y cloudflared");

    const wg = buildInstallScript(
      {
        binary: "wg",
        packages: ["wireguard-tools"],
        keyUrl: null,
        repoLine: null,
        brewPackage: "wireguard-tools",
      },
      "apt",
    );
    expect(wg).toContain("apt-get install -y wireguard-tools");
    expect(wg).not.toContain("curl");
  });
});

describe("install routes", () => {
  test("already installed does not run pkexec", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-inst-have-"));
    useBin(dir);
    writeFileSync(join(dir, "tailscale"), "#!/bin/sh\necho 1.76.0\n", { mode: 0o755 });
    chmodSync(join(dir, "tailscale"), 0o755);
    fakePkexec(dir, join(dir, "pkexec.log"));
    const headers = await session();
    const done = await install("http://127.0.0.1/api/remote-access/tailscale/install", headers);
    if (done.ok !== true) throw new Error(JSON.stringify(done));
    expect(done.already).toBe(true);
    expect(String(done.version)).toContain("1.76.0");
    expect(() => readFileSync(join(dir, "pkexec.log"), "utf8")).toThrow();
  });

  test("a missing tool builds the vendor install command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-inst-miss-"));
    useBin(dir);
    fakePkexec(dir, join(dir, "pkexec.log"));
    process.env.HB_INSTALL_MODE = "ok";
    const headers = await session();
    const done = await install("http://127.0.0.1/api/remote-access/tailscale/install", headers);
    expect(done.ok).toBe(true);
    expect(done.already).toBe(false);
    const script = String(done.script);
    expect(script).toContain("https://pkgs.tailscale.com/stable/");
    expect(script).toContain(".noarmor.gpg");
    expect(script).toContain("apt-get install -y tailscale");
    expect(readFileSync(join(dir, "pkexec.log"), "utf8")).toContain("pkgs.tailscale.com");
  });

  test("a failed install returns the package manager error", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-inst-fail-"));
    useBin(dir);
    fakePkexec(dir, join(dir, "pkexec.log"));
    process.env.HB_INSTALL_MODE = "fail";
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/wireguard/install", {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain("Unable to locate package");
  });

  test("a denied password prompt is visible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-inst-deny-"));
    useBin(dir);
    fakePkexec(dir, join(dir, "pkexec.log"));
    process.env.HB_INSTALL_MODE = "deny";
    const headers = await session();
    const done = await install("http://127.0.0.1/api/remote-access/wireguard/install", headers);
    expect(done.ok).toBe(false);
    expect(String(done.error)).toContain("Not authorized");
    expect(String(done.manualCommand)).toContain("sudo bash -c");
    expect(String(done.script)).toContain("apt-get install -y wireguard-tools");
  });

  test("cloudflared install uses the Cloudflare key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-inst-cf-"));
    useBin(dir);
    fakePkexec(dir, join(dir, "pkexec.log"));
    process.env.HB_INSTALL_MODE = "ok";
    const headers = await session();
    const res = await app.request("http://127.0.0.1/api/cloudflare/install", {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { script: string };
    expect(body.script).toContain("https://pkg.cloudflare.com/cloudflare-main.gpg");
    expect(body.script).toContain("apt-get install -y cloudflared");
  });
});
