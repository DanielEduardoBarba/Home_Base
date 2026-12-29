import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const script = join(import.meta.dir, "../../../scripts/hb-deploy-toolchain.sh");

function bash(cmd: string, env: Record<string, string>) {
  return spawnSync("/bin/bash", ["-c", cmd, "toolchain", script], {
    encoding: "utf8",
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root", ...env },
  });
}

describe("self-deploy toolchain resolution", () => {
  test("manual lookup finds a seat bun without using the host bun path", () => {
    const home = mkdtempSync(join(tmpdir(), "hb-seat-home-"));
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    const bun = join(home, ".bun", "bin", "bun");
    writeFileSync(bun, "#!/bin/sh\necho fake-bun\n", { mode: 0o755 });
    chmodSync(bun, 0o755);
    const ran = bash(`source "$1" && ensure_bun_on_path && command -v bun && bun`, {
      HOMEBASE_SEAT_USER: "ubuntu",
      HOMEBASE_SEAT_HOME: home,
    });
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain(bun);
    expect(ran.stdout).toContain("fake-bun");
  });

  test("self-deploy refuses a seat-owned bun and ignores seat env", () => {
    const root = mkdtempSync(join(tmpdir(), "hb-tc-root-"));
    const home = mkdtempSync(join(tmpdir(), "hb-seat-home-"));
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

  test("self-deploy runs only a root-owned hashed bun", () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"]).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    const root = `/var/lib/hb-tc-ok-${process.pid}`;
    spawnSync("sudo", ["-n", "mkdir", "-p", root]);
    spawnSync("sudo", ["-n", "chown", "root:root", root]);
    spawnSync("sudo", ["-n", "chmod", "755", root]);
    const tool = join(root, "toolchain");
    const ran = spawnSync(
      asRoot ? "/bin/bash" : "sudo",
      asRoot
        ? ["-c", trustedScript(tool, root)]
        : ["-n", "/bin/bash", "-c", trustedScript(tool, root)],
      { encoding: "utf8" },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "trusted bun failed");
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain("trusted-bun");
    spawnSync("sudo", ["-n", "rm", "-rf", root]);
  });

  test("self-deploy refuses when trusted node is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "hb-tc-node-"));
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
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"]).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    const root = `/var/lib/hb-tc-cache-${process.pid}`;
    spawnSync("sudo", ["-n", "mkdir", "-p", root]);
    spawnSync("sudo", ["-n", "chown", "root:root", root]);
    spawnSync("sudo", ["-n", "chmod", "755", root]);
    const cmd = `source ${JSON.stringify(script)} && prepare_self_deploy_build_cache && stat -c '%u %a' ${JSON.stringify(join(root, "cache"))}`;
    const ran = spawnSync(
      asRoot ? "/bin/bash" : "sudo",
      asRoot
        ? ["-c", cmd]
        : [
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
      {
        encoding: "utf8",
        env: asRoot
          ? {
              ...process.env,
              HOMEBASE_SELF_DEPLOY: "1",
              HOMEBASE_SELF_DEPLOY_TEST: "1",
              HOMEBASE_SELF_DEPLOY_DIR: root,
              ROOT: join(root, "src/repo"),
            }
          : undefined,
      },
    );
    if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout || "cache failed");
    expect(ran.status).toBe(0);
    expect(ran.stdout.trim().startsWith("0 ")).toBe(true);
    spawnSync("sudo", ["-n", "rm", "-rf", root]);
  });
});

function trustedScript(tool: string, root: string): string {
  return `
    set -e
    mkdir -p ${JSON.stringify(tool)}
    printf '#!/bin/sh\\necho trusted-bun\\n' > ${JSON.stringify(join(tool, "bun"))}
    chown root:root ${JSON.stringify(tool)} ${JSON.stringify(join(tool, "bun"))}
    chmod 755 ${JSON.stringify(tool)} ${JSON.stringify(join(tool, "bun"))}
    sha256sum ${JSON.stringify(join(tool, "bun"))} | awk '{print $1}' > ${JSON.stringify(join(tool, "bun.sha256"))}
    chown root:root ${JSON.stringify(join(tool, "bun.sha256"))}
    export HOMEBASE_SELF_DEPLOY=1 HOMEBASE_SELF_DEPLOY_TEST=1 HOMEBASE_SELF_DEPLOY_DIR=${JSON.stringify(root)} ROOT=${JSON.stringify(join(root, "src/repo"))}
    source ${JSON.stringify(script)}
    ensure_bun_on_path
    bun
    case ":$PATH:" in
      *"/home/"*) echo seat-path; exit 1 ;;
    esac
  `;
}
