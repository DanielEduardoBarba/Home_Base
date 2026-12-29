import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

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

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function rootDir(name: string): string {
  const root = `/var/lib/hb-tc-${name}-${process.pid}`;
  roots.push(root);
  spawnSync("sudo", ["-n", "mkdir", "-p", root]);
  spawnSync("sudo", ["-n", "chown", "root:root", root]);
  spawnSync("sudo", ["-n", "chmod", "755", root]);
  return root;
}

function tarHeader(name: string, size: number, mode: number): Buffer {
  const buf = Buffer.alloc(512, 0);
  buf.write(name, 0, 100, "utf8");
  buf.write(mode.toString(8).padStart(7, "0"), 100, 8, "utf8");
  buf.write("0000000", 108, 8, "utf8");
  buf.write("0000000", 116, 8, "utf8");
  buf.write(size.toString(8).padStart(11, "0"), 124, 12, "utf8");
  buf.write("00000000000", 136, 12, "utf8");
  buf.write("        ", 148, 8, "utf8");
  buf.write("0", 156, 1, "utf8");
  buf.write("ustar", 257, 6, "utf8");
  buf.write("00", 263, 2, "utf8");
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "utf8");
  return buf;
}

function tarGz(files: Array<{ name: string; body: string; mode: number }>): Buffer {
  const chunks: Buffer[] = [];
  for (const file of files) {
    const body = Buffer.from(file.body);
    chunks.push(tarHeader(file.name, body.length, file.mode));
    chunks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function storedZip(name: string, body: Buffer): Buffer {
  const nameBuf = Buffer.from(name);
  const crc = crc32(body);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  const centralDir = Buffer.concat([central, nameBuf]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(local.length + nameBuf.length + body.length, 16);
  return Buffer.concat([local, nameBuf, body, centralDir, end]);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeFixtures(dir: string, bunBody: string) {
  mkdirSync(dir, { recursive: true });
  const zip = join(dir, "bun.zip");
  writeFileSync(zip, storedZip("bun-linux-x64/bun", Buffer.from(bunBody)));
  const tar = join(dir, "node.tar.gz");
  writeFileSync(
    tar,
    tarGz([
      { name: "node-v24.24.0-linux-x64/bin/node", body: "#!/bin/sh\necho trusted-node\n", mode: 0o755 },
      { name: "node-v24.24.0-linux-x64/lib/node_modules/npm/bin/npm-cli.js", body: "console.log('npm')\n", mode: 0o644 },
      { name: "node-v24.24.0-linux-x64/lib/node_modules/npm/bin/npx-cli.js", body: "console.log('npx')\n", mode: 0o644 },
    ]),
  );
  const bunHash = sha256(readFileSync(zip));
  const nodeHash = sha256(readFileSync(tar));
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
  writeFileSync(join(dir, "node-sums"), `${nodeHash}  node-v24.24.0-linux-x64.tar.gz\n`);
  return { zip, tar, lockPath };
}

function installEnv(root: string, fixtures: string, made: { zip: string; tar: string; lockPath: string }) {
  return [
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
  ];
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
      SUDO_USER: "ubuntu",
      ROOT: join(root, "src", "repo"),
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("trusted toolchain missing");
    expect(ran.stdout).not.toContain("swapped");
  });

  test("lock pins and aarch64 asset selection do not use the network", () => {
    const text = readFileSync(lock, "utf8");
    const bunX64 = text.match(/BUN_SHA256_X86_64=([0-9a-f]{64})/)?.[1] ?? "";
    const bunArm = text.match(/BUN_SHA256_AARCH64=([0-9a-f]{64})/)?.[1] ?? "";
    const nodeX64 = text.match(/NODE_SHA256_X86_64=([0-9a-f]{64})/)?.[1] ?? "";
    const nodeArm = text.match(/NODE_SHA256_AARCH64=([0-9a-f]{64})/)?.[1] ?? "";
    expect(bunX64).toBe("a88270d43012c3dd0bf41f1977af753851c383b179c889ae1dba822c43533b8e");
    expect(bunArm).toBe("24f0230bcb70747cf48920197a22ba4e057d67636381a3a764b6a77f7062f159");
    expect(nodeX64).toBe("dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937");
    expect(nodeArm).toBe("b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8");
    const x64 = bash(`source "$1" && homebase_toolchain_assets`, {
      HOMEBASE_SELF_DEPLOY_TEST: "1",
      HB_TOOLCHAIN_ARCH: "x86_64",
    });
    const arm = bash(`source "$1" && homebase_toolchain_assets`, {
      HOMEBASE_SELF_DEPLOY_TEST: "1",
      HB_TOOLCHAIN_ARCH: "aarch64",
    });
    expect(x64.stdout.trim()).toBe("bun-linux-x64.zip node-v24.24.0-linux-x64.tar.gz");
    expect(arm.stdout.trim()).toBe("bun-linux-aarch64.zip node-v24.24.0-linux-arm64.tar.gz");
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
    const ran = spawnSync("sudo", [...installEnv(root, fixtures, made), "/bin/bash", "-c", `source ${JSON.stringify(script)} && install_trusted_toolchain`], {
      encoding: "utf8",
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("pinned SHA-256");
  });

  test("install writes wrappers and a failed reinstall keeps the old toolchain", () => {
    const root = rootDir("install");
    const fixtures = mkdtempSync(join(tmpdir(), "hb-fix-ok-"));
    roots.push(fixtures);
    const made = makeFixtures(fixtures, "#!/bin/sh\necho trusted-bun\n");
    const ran = spawnSync(
      "sudo",
      [
        ...installEnv(root, fixtures, made),
        "/bin/bash",
        "-c",
        `source ${JSON.stringify(script)} && install_trusted_toolchain && ensure_bun_on_path && ensure_node_on_path && bun && node && test -f ${JSON.stringify(join(root, "toolchain/npm.sha256"))} && test -f ${JSON.stringify(join(root, "toolchain/npx.sha256"))}`,
      ],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "install failed");
    expect(ran.stdout).toContain("trusted-bun");
    expect(ran.stdout).toContain("trusted-node");

    writeFileSync(
      made.lockPath,
      readFileSync(made.lockPath, "utf8").replace(/BUN_SHA256_X86_64=[0-9a-f]{64}/, `BUN_SHA256_X86_64=${"1".repeat(64)}`),
    );
    const failed = spawnSync(
      "sudo",
      [...installEnv(root, fixtures, made), "/bin/bash", "-c", `source ${JSON.stringify(script)} && install_trusted_toolchain`],
      { encoding: "utf8" },
    );
    expect(failed.status).not.toBe(0);
    const still = spawnSync(
      "sudo",
      [...installEnv(root, fixtures, made), "/bin/bash", "-c", `source ${JSON.stringify(script)} && verify_trusted_toolchain && ${JSON.stringify(join(root, "toolchain/bun"))}`],
      { encoding: "utf8" },
    );
    if (still.status !== 0) throw new Error(still.stderr || still.stdout || "old toolchain lost");
    expect(still.stdout).toContain("trusted-bun");
  }, 30000);

  test("non-root deploy verifies and activates a root-only toolchain directory", () => {
    expect(typeof process.getuid === "function" && process.getuid() !== 0).toBe(true);
    const root = rootDir("elevate");
    const fixtures = mkdtempSync(join(tmpdir(), "hb-fix-elevate-"));
    roots.push(fixtures);
    const made = makeFixtures(fixtures, "#!/bin/sh\necho trusted-bun\n");
    const installed = spawnSync(
      "sudo",
      [...installEnv(root, fixtures, made), "/bin/bash", "-c", `source ${JSON.stringify(script)} && install_trusted_toolchain && chmod 700 ${JSON.stringify(root)} && stat -c '%a' ${JSON.stringify(root)}`],
      { encoding: "utf8" },
    );
    if (installed.status !== 0) throw new Error(installed.stderr || installed.stdout || "install failed");
    expect(installed.stdout.trim()).toBe("700");
    const seatRead = spawnSync("/bin/bash", ["-c", `ls ${JSON.stringify(root)}`], { encoding: "utf8" });
    expect(seatRead.status).not.toBe(0);
    const ran = spawnSync(
      "/bin/bash",
      [
        "-c",
        `source ${JSON.stringify(script)} && activate_trusted_toolchain_for_manual_deploy && bun && node`,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
          HOME: "/root",
          HOMEBASE_SELF_DEPLOY_TEST: "1",
          HOMEBASE_SELF_DEPLOY_DIR: root,
          HB_TOOLCHAIN_LOCK: made.lockPath,
        },
      },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "elevated activate failed");
    expect(ran.stdout).toContain("trusted-bun");
    expect(ran.stdout).toContain("trusted-node");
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

  test("non-root manual deploy elevates the toolchain install through sudo", () => {
    expect(typeof process.getuid === "function" && process.getuid() !== 0).toBe(true);
    const bin = mkdtempSync(join(tmpdir(), "hb-sudo-"));
    roots.push(bin);
    const log = join(bin, "sudo.log");
    writeFileSync(
      join(bin, "sudo"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(bin, "sudo"), 0o755);
    const ran = bash(`source "$1" && install_trusted_toolchain_for_manual_deploy`, {
      PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin`,
    });
    expect(ran.status).toBe(0);
    const recorded = readFileSync(log, "utf8");
    expect(recorded).toContain("install_trusted_toolchain");
    expect(recorded).toContain("verify_trusted_toolchain");
    expect(recorded).toContain("-n");
  });

  test("password-backed detached deploy installs the toolchain before scheduling", () => {
    expect(typeof process.getuid === "function" && process.getuid() !== 0).toBe(true);
    const bin = mkdtempSync(join(tmpdir(), "hb-sudo-detached-"));
    roots.push(bin);
    const log = join(bin, "sudo.log");
    writeFileSync(
      join(bin, "sudo"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(join(bin, "sudo"), 0o755);
    const ran = bash(`source "$1" && homebase_prepare_detached_toolchain`, {
      PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin`,
      ROOT: "/home/ubuntu/Home_Base",
    });
    expect(ran.status).not.toBe(0);
    const recorded = readFileSync(log, "utf8");
    expect(recorded).toContain("install_trusted_toolchain");
    expect(recorded).toContain("verify_trusted_toolchain");
  });

  test("passwordless self-deploy refuses a detached deploy without installing", () => {
    const bin = mkdtempSync(join(tmpdir(), "hb-sudo-self-"));
    roots.push(bin);
    const log = join(bin, "sudo.log");
    writeFileSync(join(bin, "sudo"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexit 0\n`, {
      mode: 0o755,
    });
    chmodSync(join(bin, "sudo"), 0o755);
    const ran = bash(`source "$1" && homebase_prepare_detached_toolchain`, {
      PATH: `${bin}:/usr/sbin:/usr/bin:/sbin:/bin`,
      HOMEBASE_SELF_DEPLOY: "1",
      ROOT: "/var/lib/homebased-self-deploy/src/repo",
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("run Deploy in the Home Base web GUI or ./build.sh --deploy and enter the sudo password");
    expect(() => readFileSync(log, "utf8")).toThrow();
  });

  test("self-deploy mode refuses to install the toolchain", () => {
    const ran = bash(`source "$1" && install_trusted_toolchain_for_manual_deploy`, {
      HOMEBASE_SELF_DEPLOY: "1",
    });
    expect(ran.status).not.toBe(0);
    expect(ran.stderr).toContain("self-deploy does not install");
  });

  test("cache dir is root-owned in self-deploy mode", () => {
    const root = rootDir("cache");
    const cmd = `source ${JSON.stringify(script)} && prepare_self_deploy_build_cache && stat -c '%u %a' ${JSON.stringify(join(root, "cache"))}`;
    const ran = spawnSync(
      "sudo",
      ["-n", "env", "HOMEBASE_SELF_DEPLOY=1", "HOMEBASE_SELF_DEPLOY_TEST=1", `HOMEBASE_SELF_DEPLOY_DIR=${root}`, `ROOT=${join(root, "src/repo")}`, "/bin/bash", "-c", cmd],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "cache failed");
    expect(ran.stdout.trim().startsWith("0 ")).toBe(true);
  });
});
