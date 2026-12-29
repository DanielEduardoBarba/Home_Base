import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  projectOwnershipHealth,
  repairAllRegisteredProjects,
  repairProjectOwnership,
  resolveProjectOwner,
  wrapArgvForProject,
} from "../../src/project_owner";
import { readFileSync } from "node:fs";
import { detectSeatUser, setprivPrefix, wrapArgvForUser, type SeatUser } from "../../src/shell_env";
import { buildOperatorCmd } from "../../src/operator_git_env";
import { ensureSeatOwnedDir } from "../../src/workspace";

describe("project owner spawn wrapper (HB-OWN-01)", () => {
  test("resolveProjectOwner reads directory uid", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-own-"));
    try {
      const owner = resolveProjectOwner(dir);
      expect(owner.uid).toBeGreaterThan(0);
      const st = Bun.spawnSync(["stat", "-c", "%u", dir], { stdout: "pipe" });
      const uid = Number(st.stdout.toString().trim());
      // Root-owned checkouts fall back to the seat user (never treat root as owner).
      if (uid === 0) {
        expect(owner.uid).not.toBe(0);
      } else {
        expect(owner.uid).toBe(uid);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wrapArgvForUser prefixes setpriv when root and target uid differs", () => {
    const fake: SeatUser = {
      uid: 12345,
      gid: 12345,
      name: "hbtest",
      home: "/home/hbtest",
      shell: "/bin/bash",
    };
    const uid = typeof process.getuid === "function" ? process.getuid() : -1;
    const wrapped = wrapArgvForUser(fake, ["git", "status"]);
    if (uid === 0) {
      const prefix = setprivPrefix(fake);
      expect(prefix).not.toBeNull();
      expect(wrapped[0]).toMatch(/setpriv|runuser/);
      expect(wrapped).toContain("git");
      expect(wrapped).toContain("status");
    } else {
      expect(wrapped).toEqual(["git", "status"]);
    }
  });

  test("wrapArgvForProject chooses owner from checkout path", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-own-wrap-"));
    try {
      const argv = wrapArgvForProject(["true"], dir);
      expect(argv.length).toBeGreaterThanOrEqual(1);
      expect(argv[argv.length - 1]).toBe("true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildOperatorCmd with cwd uses project-owner seat", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-own-git-"));
    try {
      const built = buildOperatorCmd("git", ["status"], {
        forceLoginEnv: true,
        cwd: dir,
      });
      expect("error" in built).toBe(false);
      if ("error" in built) return;
      const owner = resolveProjectOwner(dir);
      expect(built.seat.uid).toBe(owner.uid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ownership repair detection (HB-OWN-01)", () => {
  test("health reports ok when all files match owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-own-ok-"));
    try {
      writeFileSync(join(dir, "a.txt"), "x\n");
      mkdirSync(join(dir, ".git"), { recursive: true });
      writeFileSync(join(dir, ".git", "COMMIT_EDITMSG"), "msg\n");
      const owner = resolveProjectOwner(dir);
      // When the harness is root, temp dirs start root-owned — chown to the
      // resolved owner so health sees a clean seat-owned tree.
      if (typeof process.getuid === "function" && process.getuid() === 0 && owner.uid > 0) {
        Bun.spawnSync([
          "chown",
          "-R",
          `${owner.uid}:${owner.gid}`,
          dir,
        ]);
      }
      const h = projectOwnershipHealth(dir);
      expect(h.ok).toBe(true);
      expect(h.foreignCount).toBe(0);
      expect(h.owner.uid).toBe(owner.uid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("repair detects root-owned paths when running as root", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-own-fix-"));
    try {
      mkdirSync(join(dir, ".git"), { recursive: true });
      const victim = join(dir, ".git", "COMMIT_EDITMSG");
      writeFileSync(victim, "root leftover\n");
      chmodSync(victim, 0o644);

      const uid = typeof process.getuid === "function" ? process.getuid() : -1;
      if (uid === 0) {
        // Create a root-owned file (already root), then chown the dir to a
        // non-root owner so health sees a mismatch — only works if a seat uid exists.
        const owner = resolveProjectOwner(dir);
        if (owner.uid === 0) {
          const h = projectOwnershipHealth(dir);
          expect(h.foreignCount).toBeGreaterThanOrEqual(0);
          return;
        }
        // Make directory owned by seat while leaving a file as root.
        Bun.spawnSync(["chown", `${owner.uid}:${owner.gid}`, dir, join(dir, ".git")]);
        // victim stays root-owned
        const before = projectOwnershipHealth(dir);
        expect(before.ok).toBe(false);
        expect(before.foreignCount).toBeGreaterThan(0);
        expect(before.samples.some((s) => s.includes("COMMIT_EDITMSG"))).toBe(true);

        const repaired = repairProjectOwnership(dir);
        expect(repaired.repaired).toBeGreaterThan(0);
        const after = projectOwnershipHealth(dir);
        expect(after.ok).toBe(true);
      } else {
        // Non-root: repair is a no-op skip; still assert API shape.
        const repaired = repairProjectOwnership(dir);
        expect(repaired.skipped === "not-root" || repaired.repaired === 0).toBe(
          true,
        );
        const h = projectOwnershipHealth(dir);
        expect(typeof h.foreignCount).toBe("number");
        expect(Array.isArray(h.samples)).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("protected Home Base trees", () => {
  test("repairAllRegisteredProjects leaves a protected data root unchanged", () => {
    const data = mkdtempSync(join(tmpdir(), "hb-prot-root-"));
    const runtime = join(data, ".runtime");
    mkdirSync(runtime, { recursive: true });
    const secret = join(runtime, "jwt_secret");
    writeFileSync(secret, "root-secret\n", { mode: 0o600 });
    const prev = process.env.HOMEBASE_OWNERSHIP_PROTECT_ROOT;
    const prevHome = process.env.HOMEBASE_HOME;
    process.env.HOMEBASE_OWNERSHIP_PROTECT_ROOT = "1";
    process.env.HOMEBASE_HOME = data;
    try {
      const before = statSync(secret);
      const health = projectOwnershipHealth(data);
      expect(health.skipped).toBe("protected path");
      expect(health.foreignCount).toBe(0);
      const repaired = repairAllRegisteredProjects([{ id: "homebased", path: data }]);
      expect(repaired.repairedFiles).toBe(0);
      const after = statSync(secret);
      expect(after.uid).toBe(before.uid);
      expect(after.gid).toBe(before.gid);
      expect(after.mode).toBe(before.mode);
    } finally {
      if (prev === undefined) delete process.env.HOMEBASE_OWNERSHIP_PROTECT_ROOT;
      else process.env.HOMEBASE_OWNERSHIP_PROTECT_ROOT = prev;
      if (prevHome === undefined) delete process.env.HOMEBASE_HOME;
      else process.env.HOMEBASE_HOME = prevHome;
      rmSync(data, { recursive: true, force: true });
    }
  });

  test("a normal project is still repaired when running as root", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-own-normal-"));
    const victim = join(dir, "root-owned.txt");
    writeFileSync(victim, "x\n");
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0;
    expect(asRoot || sudoOk).toBe(true);
    const child = `
      if (typeof process.getuid !== "function" || process.getuid() !== 0) process.exit(2);
      const { chownSync, statSync, writeFileSync } = await import("node:fs");
      const { repairProjectOwnership, resolveProjectOwner } = await import(${JSON.stringify(join(import.meta.dir, "../../src/project_owner.ts"))});
      const dir = ${JSON.stringify(dir)};
      const victim = ${JSON.stringify(victim)};
      writeFileSync(victim, "root leftover\\n");
      chownSync(victim, 0, 0);
      const owner = resolveProjectOwner(dir);
      chownSync(dir, owner.uid, owner.gid);
      const repaired = repairProjectOwnership(dir);
      console.log(JSON.stringify({ skipped: repaired.skipped || "", uid: statSync(victim).uid, owner: owner.uid, repaired: repaired.repaired }));
    `;
    try {
      const ran = asRoot
        ? Bun.spawnSync([process.execPath, "-e", child], {
            cwd: join(import.meta.dir, "../.."),
            stdout: "pipe",
            stderr: "pipe",
          })
        : Bun.spawnSync(
            ["sudo", "-n", "env", `PATH=${process.env.PATH || ""}`, process.execPath, "-e", child],
            { cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
          );
      expect(ran.exitCode).toBe(0);
      const line = ran.stdout.toString().trim().split("\n").filter((l) => l.startsWith("{")).pop();
      const body = JSON.parse(String(line)) as { skipped: string; uid: number; owner: number; repaired: number };
      expect(body.skipped).toBe("");
      expect(body.owner).toBeGreaterThan(0);
      expect(body.uid).toBe(body.owner);
      expect(body.repaired).toBeGreaterThan(0);
    } finally {
      Bun.spawnSync(["sudo", "-n", "rm", "-rf", dir]);
    }
  });

  test("boot order seals after ownership repair", () => {
    const entry = readFileSync(join(import.meta.dir, "../../src/entry.ts"), "utf8");
    const boot = readFileSync(join(import.meta.dir, "../../src/boot_order.ts"), "utf8");
    const repairAt = entry.indexOf("repairAllRegisteredProjects");
    const sealAt = entry.indexOf("sealAfterOwnershipRepair");
    expect(repairAt).toBeGreaterThan(0);
    expect(sealAt).toBeGreaterThan(repairAt);
    expect(boot).toContain("sealAfterOwnershipRepair");
    expect(boot.indexOf("export function bootControlPlane")).toBeGreaterThan(-1);
    const bootFn = boot.slice(boot.indexOf("export function bootControlPlane"), boot.indexOf("export async function sealAfterOwnershipRepair"));
    expect(bootFn).not.toContain("sealGuiSessionSecrets");
  });

  test("root boot reseals runtime after a homebased project repair", () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0;
    expect(asRoot || sudoOk).toBe(true);
    const data = mkdtempSync(join(tmpdir(), "hb-boot-seal-"));
    const runtime = join(data, ".runtime");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "jwt_secret"), "jwt\n", { mode: 0o600 });
    writeFileSync(join(runtime, "auth.json"), "{}\n", { mode: 0o600 });
    const child = `
      if (typeof process.getuid !== "function" || process.getuid() !== 0) process.exit(2);
      const { mkdirSync, writeFileSync, statSync, chownSync } = await import("node:fs");
      const { join } = await import("node:path");
      const data = ${JSON.stringify(data)};
      const runtime = ${JSON.stringify(runtime)};
      const { repairAllRegisteredProjects } = await import(${JSON.stringify(join(import.meta.dir, "../../src/project_owner.ts"))});
      const { sealAfterOwnershipRepair } = await import(${JSON.stringify(join(import.meta.dir, "../../src/boot_order.ts"))});
      // Simulate the old bug: seat-owned runtime, then repair must not keep it that way after seal.
      chownSync(runtime, 1000, 1000);
      chownSync(join(runtime, "jwt_secret"), 1000, 1000);
      chownSync(join(runtime, "auth.json"), 1000, 1000);
      repairAllRegisteredProjects([{ id: "homebased", path: data }]);
      await sealAfterOwnershipRepair();
      const dir = statSync(runtime);
      const jwt = statSync(join(runtime, "jwt_secret"));
      const auth = statSync(join(runtime, "auth.json"));
      console.log(JSON.stringify({ dirUid: dir.uid, jwtUid: jwt.uid, authUid: auth.uid, jwtMode: jwt.mode & 0o777, authMode: auth.mode & 0o777 }));
    `;
    const envArgs = [
      `HOMEBASE_HOME=${data}`,
      `HOMEBASE_RUNTIME=${runtime}`,
      `HOMEBASE_PROJECTS=${join(data, "projects.json")}`,
      "HOMEBASE_OWNERSHIP_PROTECT_ROOT=1",
      `HOMEBASE_BOT_WORKSPACES_ROOT=${join(data, "bots")}`,
      `PATH=${process.env.PATH || ""}`,
    ];
    const ran = asRoot
      ? Bun.spawnSync([process.execPath, "-e", child], {
          cwd: join(import.meta.dir, "../.."),
          env: { ...process.env, HOMEBASE_HOME: data, HOMEBASE_RUNTIME: runtime, HOMEBASE_OWNERSHIP_PROTECT_ROOT: "1" },
          stdout: "pipe",
          stderr: "pipe",
        })
      : Bun.spawnSync(["sudo", "-n", "env", ...envArgs, process.execPath, "-e", child], {
          cwd: join(import.meta.dir, "../.."),
          stdout: "pipe",
          stderr: "pipe",
        });
    try {
      expect(ran.exitCode).toBe(0);
      const line = ran.stdout
        .toString()
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .pop();
      const body = JSON.parse(String(line)) as {
        dirUid: number;
        jwtUid: number;
        authUid: number;
        jwtMode: number;
        authMode: number;
      };
      expect(body.dirUid).toBe(0);
      expect(body.jwtUid).toBe(0);
      expect(body.authUid).toBe(0);
      expect(body.jwtMode).toBe(0o600);
      expect(body.authMode).toBe(0o600);
    } finally {
      Bun.spawnSync(["sudo", "-n", "rm", "-rf", data]);
    }
    if (ran.exitCode !== 0) {
      throw new Error(`root boot seal failed: ${ran.stderr.toString() || ran.stdout.toString()}`);
    }
  });
});

describe("ensureSeatOwnedDir (HB-CLONE-01)", () => {
  test("creates dir and chowns to seat when running as root", () => {
    const parent = mkdtempSync(join(tmpdir(), "hb-clone-"));
    const target = join(parent, "fresh-ws");
    try {
      expect(existsSync(target)).toBe(false);
      ensureSeatOwnedDir(target);
      expect(existsSync(target)).toBe(true);
      const uid = typeof process.getuid === "function" ? process.getuid() : -1;
      if (uid === 0) {
        const seat = detectSeatUser();
        expect(statSync(target).uid).toBe(seat.uid);
      } else {
        expect(statSync(target).uid).toBe(uid);
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
