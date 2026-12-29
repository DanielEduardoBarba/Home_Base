import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const script = join(import.meta.dir, "../../../scripts/hb-deploy-toolchain.sh");

describe("self-deploy toolchain resolution", () => {
  test("finds seat bun when PATH is secure_path and HOME is /root", () => {
    const home = mkdtempSync(join(tmpdir(), "hb-seat-home-"));
    mkdirSync(join(home, ".bun", "bin"), { recursive: true });
    const bun = join(home, ".bun", "bin", "bun");
    writeFileSync(bun, "#!/bin/sh\necho fake-bun\n", { mode: 0o755 });
    chmodSync(bun, 0o755);
    const user = process.env.USER || "ubuntu";
    const ran = spawnSync(
      "/bin/bash",
      [
        "-c",
        `source "$1" && ensure_bun_on_path && command -v bun && bun`,
        "toolchain",
        script,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
          HOME: "/root",
          HOMEBASE_SEAT_USER: user,
          HOMEBASE_SEAT_HOME: home,
          USER: user,
        },
      },
    );
    expect(ran.status).toBe(0);
    expect(ran.stdout).toContain(bun);
    expect(ran.stdout).toContain("fake-bun");
  });

  test("old root-home lookup misses a seat bun under secure_path", () => {
    const ran = spawnSync(
      "/bin/bash",
      ["-c", "command -v bun || echo NO_BUN"],
      {
        encoding: "utf8",
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root" },
      },
    );
    expect(ran.stdout).toContain("NO_BUN");
  });
});
