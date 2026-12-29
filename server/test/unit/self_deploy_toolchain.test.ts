import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const script = join(import.meta.dir, "../../../scripts/hb-deploy-toolchain.sh");
const lock = join(import.meta.dir, "../../../scripts/hb-toolchain.lock");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    spawnSync("sudo", ["-n", "rm", "-rf", root]);
    rmSync(root, { recursive: true, force: true });
  }
});

function bash(cmd: string, env: Record<string, string>) {
  return spawnSync("/bin/bash", ["-c", cmd, "toolchain", script], {
    encoding: "utf8",
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root", ...env },
  });
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function rootDir(name: string): string {
  const root = `/var/lib/hb-tc-${name}-${process.pid}`;
  roots.push(root);
  spawnSync("sudo", ["-n", "mkdir", "-p", root]);
  spawnSync("sudo", ["-n", "chown", "root:root", root]);
  spawnSync("sudo", ["-n", "chmod", "755", root]);
  return root;
}

function makeFixtures(dir: string, bunBody: string) {
  mkdirSync(dir, { recursive: true });
  const bunSrc = join(dir, "bun-src");
  mkdirSync(join(bunSrc, "bun-linux-x64"), { recursive: true });
  writeFileSync(join(bunSrc, "bun-linux-x64", "bun"), bunBody, { mode: 0o755 });
  const zip = join(dir, "bun.zip");
  const z = spawnSync("zip", ["-qr", zip, "bun-linux-x64"], { cwd: bunSrc, encoding: "utf8" });
  if (z.status !== 0) throw new Error(z.stderr || "zip failed");

  const nodeSrc = join(dir, "node-src", "node-v24.24.0-linux-x64");
  mkdirSync(join(nodeSrc, "bin"), { recursive: true });
  mkdirSync(join(nodeSrc, "lib", "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(nodeSrc, "bin", "node"), "#!/bin/sh\necho trusted-node\n", { mode: 0o755 });
  writeFileSync(join(nodeSrc, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "console.log('npm')\n");
  writeFileSync(join(nodeSrc, "lib", "node_modules", "npm", "bin", "npx-cli.js"), "console.log('npx')\n");
  const tar = join(dir, "node.tar.xz");
  const t = spawnSync("tar", ["-cJf", tar, "-C", join(dir, "node-src"), "node-v24.24.0-linux-x64"], {
    encoding: "utf8",
  });
  if (t.status !== 0) throw new Error(t.stderr || "tar failed");

  const bunHash = sha256File(zip);
  const nodeHash = sha256File(tar);
  const lockPath = join(dir, "lock");
  writeFileSync(
    lockPath,
    [
      "BUN_VERSION=1.5.0",
      `BUN_SHA256_X86_64=${bunHash}`,
      `BUN_SHA256_AARCH64=${bunHash}`,
      "NODE_VERSION=24.24.0",
      `NODE_SHA256_X86_64=${nodeHash}`,
      `NODE_SHA256_AARCH64=${nodeHash}`,
      "",
    ].join("\n"),
  );
  writeFileSync(join(dir, "bun-sums"), `${bunHash}  bun-linux-x64.zip\n`);
  writeFileSync(join(dir, "node-sums"), `${nodeHash}  node-v24.24.0-linux-x64.tar.xz\n`);
  return { zip, tar, lockPath };
}

describe("self-deploy toolchain resolution", () => {
  test("manual lookup uses injected system dirs, not the host", () => {
    const sys = mkdtempSync(join(tmpdir(), "hb-sys-"));
    roots.push(sys);
    writeFileSync(join(sys, "bun"), "#!/bin/sh\necho injected-bun\n", { mode: 0o755 });
    chmodSync(join(sys, "bun"), 0o755);
    const ran = bash(`source "$1" && ensure_bun_on_path && command -v bun && bun`, {
      HOMEBASE_SELF_DEPLOY_TEST: "1",
      HB_TOOLCHAIN_SYSTEM_DIRS: sys,
    });
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain(join(sys, "bun"));
    expect(ran.stdout).toContain("injected-bun");
  });

  test("self-deploy refuses a seat-owned bun and ignores seat env", () => {
    const root = mkdtempSync(join(tmpdir(), "hb-tc-root-"));
    roots.push(root);
    const home = mkdtempSync(join(tmpdir(), "hb-seat-home-"));
    roots.push(home);
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    writeFileSync(join(home, ".bun", "bin", "bun"), "#!/bin/sh\necho swapped\n", { mode: 0o755 });
    const ran = bash(`source "$1" && ensure_bun_on_path`, {
      HOMEBASE_SELF_DEPLOY: "1",
      HOMEBASE_SELF_DEPLOY_TEST: "1",
      HOMEBASE_SELF_DEPLOY_DIR: root,
      HOMEBASE_SEAT_HOME: home,
      HOMEBASE_SEAT_USER: "ubuntu",
      BUN_INSTALL: home,
      SUDO_USER: "ubuntu",
      ROOT: join(root, "src", "repo"),
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("trusted toolchain missing");
    expect(ran.stdout).not.toContain("swapped");
  });

  test("pinned downloads match the repo lock", () => {
    const text = readFileSync(lock, "utf8");
    const bun = text.match(/BUN_SHA256_X86_64=([0-9a-f]{64})/)?.[1];
    const node = text.match(/NODE_SHA256_X86_64=([0-9a-f]{64})/)?.[1];
    const bunVer = text.match(/BUN_VERSION=([0-9.]+)/)?.[1];
    const nodeVer = text.match(/NODE_VERSION=([0-9.]+)/)?.[1];
    expect(bun && node && bunVer && nodeVer).toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), "hb-dl-"));
    roots.push(dir);
    const bunZip = join(dir, "bun.zip");
    const nodeTar = join(dir, "node.tar.xz");
    const bunDl = spawnSync(
      "curl",
      ["-fsSL", `https://github.com/oven-sh/bun/releases/download/bun-v${bunVer}/bun-linux-x64.zip`, "-o", bunZip],
      { encoding: "utf8" },
    );
    const nodeDl = spawnSync(
      "curl",
      ["-fsSL", `https://nodejs.org/dist/v${nodeVer}/node-v${nodeVer}-linux-x64.tar.xz`, "-o", nodeTar],
      { encoding: "utf8" },
    );
    expect(bunDl.status).toBe(0);
    expect(nodeDl.status).toBe(0);
    expect(sha256File(bunZip)).toBe(bun);
    expect(sha256File(nodeTar)).toBe(node);
  });

  test("install refuses a download that misses the pin", () => {
    const root = rootDir("mismatch");
    const fixtures = mkdtempSync(join(tmpdir(), "hb-fix-"));
    roots.push(fixtures);
    const made = makeFixtures(fixtures, "#!/bin/sh\necho fixture-bun\n");
    writeFileSync(
      made.lockPath,
      readFileSync(made.lockPath, "utf8").replace(/BUN_SHA256_X86_64=[0-9a-f]{64}/, `BUN_SHA256_X86_64=${"0".repeat(64)}`),
    );
    const ran = spawnSync(
      "sudo",
      [
        "-n",
        "env",
        "HOMEBASE_SELF_DEPLOY_TEST=1",
        `HOMEBASE_SELF_DEPLOY_DIR=${root}`,
        `HB_TOOLCHAIN_LOCK=${made.lockPath}`,
        `HB_TOOLCHAIN_BUN_ZIP=${made.zip}`,
        `HB_TOOLCHAIN_NODE_TAR=${made.tar}`,
        `HB_TOOLCHAIN_BUN_SHASUMS=${join(fixtures, "bun-sums")}`,
        `HB_TOOLCHAIN_NODE_SHASUMS=${join(fixtures, "node-sums")}`,
        "/bin/bash",
        "-c",
        `source ${JSON.stringify(script)} && install_trusted_toolchain`,
      ],
      { encoding: "utf8" },
    );
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("pinned SHA-256");
  });

  test("install writes a root-owned bun and node tree from pinned fixtures", () => {
    const root = rootDir("install");
    const fixtures = mkdtempSync(join(tmpdir(), "hb-fix-ok-"));
    roots.push(fixtures);
    const made = makeFixtures(fixtures, "#!/bin/sh\necho trusted-bun\n");
    const ran = spawnSync(
      "sudo",
      [
        "-n",
        "env",
        "HOMEBASE_SELF_DEPLOY=1",
        "HOMEBASE_SELF_DEPLOY_TEST=1",
        `HOMEBASE_SELF_DEPLOY_DIR=${root}`,
        `ROOT=${join(root, "src/repo")}`,
        `HB_TOOLCHAIN_LOCK=${made.lockPath}`,
        `HB_TOOLCHAIN_BUN_ZIP=${made.zip}`,
        `HB_TOOLCHAIN_NODE_TAR=${made.tar}`,
        `HB_TOOLCHAIN_BUN_SHASUMS=${join(fixtures, "bun-sums")}`,
        `HB_TOOLCHAIN_NODE_SHASUMS=${join(fixtures, "node-sums")}`,
        "/bin/bash",
        "-c",
        `source ${JSON.stringify(script)} && install_trusted_toolchain && ensure_bun_on_path && ensure_node_on_path && bun && node && test ! -L ${JSON.stringify(join(root, "toolchain/bun"))} && stat -c '%u %a' ${JSON.stringify(join(root, "toolchain/bun.sha256"))}`,
      ],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "install failed");
    expect(ran.stdout).toContain("trusted-bun");
    expect(ran.stdout).toContain("trusted-node");
    expect(ran.stdout).toContain("0 644");
  }, 30000);

  test("self-deploy refuses when trusted node is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "hb-tc-node-"));
    roots.push(root);
    const ran = bash(`source "$1" && ensure_node_on_path`, {
      HOMEBASE_SELF_DEPLOY: "1",
      HOMEBASE_SELF_DEPLOY_TEST: "1",
      HOMEBASE_SELF_DEPLOY_DIR: root,
      ROOT: join(root, "src", "repo"),
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("trusted toolchain missing");
  });

  test("cache dir is root-owned in self-deploy mode", () => {
    const root = rootDir("cache");
    const cmd = `source ${JSON.stringify(script)} && prepare_self_deploy_build_cache && stat -c '%u %a' ${JSON.stringify(join(root, "cache"))}`;
    const ran = spawnSync(
      "sudo",
      [
        "-n",
        "env",
        "HOMEBASE_SELF_DEPLOY=1",
        "HOMEBASE_SELF_DEPLOY_TEST=1",
        `HOMEBASE_SELF_DEPLOY_DIR=${root}`,
        `ROOT=${join(root, "src/repo")}`,
        "/bin/bash",
        "-c",
        cmd,
      ],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "cache failed");
    expect(ran.stdout.trim().startsWith("0 ")).toBe(true);
  });
});
