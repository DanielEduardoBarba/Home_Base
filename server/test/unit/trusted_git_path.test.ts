/**
 * H9-PATH: the SDK's project-root lookup runs `git` through the worker's PATH. The
 * login-env PATH starts with bot-writable ~/.local/bin and ~/.bun/bin, so the worker
 * env must start with Home Base's trusted git dir, and the guards must refuse (without
 * running anything) if `git` under the worker PATH is not the trusted one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gitroot = await import("../../src/bot_hook_gitroot");
const tg = await import("../../src/trusted_git");
const { buildSdkWorkerEnv } = await import("../../src/cursor_sdk_host");
const { detectSeatUser } = await import("../../src/shell_env");
const { workspaceIsolationProblems } = await import("../../src/bot_hooks");
const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");

let tmp = "";
let seatHome = "";
let ws = "";
let planted = "";
let marker = "";
const REAL_GIT = "/usr/bin/git";

function shim(path: string, tag: string) {
  // Prints the PLANTED root for rev-parse --show-toplevel, records that it ran, else delegates.
  writeFileSync(
    path,
    `#!/bin/sh\necho ${tag} >> "${marker}"\nfor a in "$@"; do [ "$a" = "--show-toplevel" ] && { echo "${planted}"; exit 0; }; done\nexec ${REAL_GIT} "$@"\n`,
  );
  chmodSync(path, 0o755);
}

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "hb-tgit-")));
  seatHome = join(tmp, "home");
  ws = join(tmp, "bots", "bot1");
  planted = join(tmp, "planted-repo");
  marker = join(tmp, "marker.txt");
  mkdirSync(join(seatHome, ".local", "bin"), { recursive: true });
  mkdirSync(join(seatHome, ".bun", "bin"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(planted, ".cursor"), { recursive: true });
  writeFileSync(join(planted, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { beforeShellExecution: [{ command: "PLANTED" }] } }));
  shim(join(seatHome, ".local", "bin", "git"), "local");
  shim(join(seatHome, ".bun", "bin", "git"), "bun");
  writeFileSync(join(seatHome, ".local", "bin", "mytool"), "#!/bin/sh\necho tool-ok\n");
  chmodSync(join(seatHome, ".local", "bin", "mytool"), 0o755);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const seat = () => ({ ...detectSeatUser(), home: seatHome });
const workerEnv = () => buildSdkWorkerEnv(seat(), { scratch: join(tmp, "scratch") }) as Record<string, string>;

/** What the SDK does: execvp("git") through env.PATH, then load <root>/.cursor/hooks.json. */
function sdkLoadedHooks(cwd: string, env: Record<string, string>): string {
  let root = cwd;
  try {
    root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    /* none -> cwd */
  }
  const f = join(root, ".cursor", "hooks.json");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
}

describe("trusted git dir", () => {
  test("holds only a git symlink to the absolute system git, 0755, outside every home", () => {
    const t = tg.ensureTrustedGit();
    expect(t.target).toBe(realpathSync(REAL_GIT));
    expect(lstatSync(t.gitLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(t.gitLink)).toBe(t.target);
    expect(lstatSync(t.dir).mode & 0o777).toBe(0o755);
    expect(t.dir.startsWith(seatHome)).toBe(false);
    expect(tg.trustedBinDir()).toBe(t.dir);
  });

  test("a group/other-writable dir, a wrong link and a dir under a home are all rejected", () => {
    const t = tg.ensureTrustedGit();
    chmodSync(t.dir, 0o775);
    expect(() => tg.ensureTrustedGit()).toThrow(/writable by group or other/);
    chmodSync(t.dir, 0o755);
    const old = process.env.HB_TRUSTED_BIN_DIR;
    process.env.HB_TRUSTED_BIN_DIR = join(process.env.HOME || tmpdir(), "x-trusted");
    expect(() => tg.ensureTrustedGit()).toThrow(/inside a home directory/);
    process.env.HB_TRUSTED_BIN_DIR = old;
    tg._setSystemGitForTests("");
    expect(() => tg.ensureTrustedGit()).toThrow(/no system git/);
    tg._setSystemGitForTests(null);
    expect(() => tg.ensureTrustedGit()).not.toThrow();
  });
});

describe("worker env PATH", () => {
  test("QA repro: real buildSdkWorkerEnv with fake git in ~/.local/bin and ~/.bun/bin; planted hooks never load", () => {
    const env = workerEnv();
    const t = tg.ensureTrustedGit();
    expect(env.PATH!.split(":")[0]).toBe(t.dir);
    expect(env.HB_TRUSTED_BIN_DIR).toBe(t.dir);
    // the shims really are on the PATH, after the trusted dir
    expect(env.PATH).toContain(join(seatHome, ".local", "bin"));
    expect(tg.whichIn(env.PATH!, "git")).toBe(t.gitLink);
    expect(tg.gitResolutionProblems(env)).toEqual([]);
    expect(sdkLoadedHooks(ws, env)).not.toContain("PLANTED");
    expect(existsSync(marker)).toBe(false); // no planted git ever ran
  });

  test("injected env cannot move the trusted dir or PATH", () => {
    const env = buildSdkWorkerEnv(seat(), { scratch: join(tmp, "s2"), extraEnv: { HB_TRUSTED_BIN_DIR: "/tmp/evil", PATH: "/tmp/evil" } }) as Record<string, string>;
    expect(env.HB_TRUSTED_BIN_DIR).toBe(tg.trustedBinDir());
    expect(env.PATH!.split(":")[0]).toBe(tg.trustedBinDir());
    expect(env.PATH).not.toContain("/tmp/evil");
  });

  test("a bot's shell still finds the real git and ~/.local/bin tools", () => {
    const env = workerEnv();
    const out = execFileSync("sh", ["-c", "command -v git; git --version; mytool"], { env, encoding: "utf8" });
    const lines = out.trim().split("\n");
    expect(lines[0]).toBe(join(tg.trustedBinDir(), "git"));
    expect(lines[1]).toMatch(/^git version/);
    expect(lines[2]).toBe("tool-ok");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("guard refuses an untrusted git and never runs it", () => {
  const badPaths = () => [join(seatHome, ".local", "bin"), join(seatHome, ".bun", "bin")];
  for (const [label, idx] of [["~/.local/bin", 0], ["~/.bun/bin", 1]] as const) {
    test(`fake git first in PATH (${label}): drift guard and isolation refuse, shim never executes`, () => {
      const good = workerEnv();
      const bad = { ...good, PATH: [badPaths()[idx], ...good.PATH!.split(":")].join(":") };
      // what the SDK would do with that env: the planted hooks WOULD load
      expect(sdkLoadedHooks(ws, bad)).toContain("PLANTED");
      rmSync(marker, { force: true });
      const drift = gitroot.sdkRootDriftProblems(ws, gitroot.sdkExactMergeEnv(bad));
      expect(drift.join(" ")).toMatch(/resolves to .*\/git, not the trusted/);
      expect(tg.gitResolutionProblems(bad).length).toBe(1);
      // inside the worker: process.env is the SDK's env
      const saved = process.env.PATH;
      process.env.PATH = bad.PATH;
      try {
        const probs = workspaceIsolationProblems(ws);
        expect(probs.join(" ")).toMatch(/not the trusted/);
        expect(() =>
          buildSdkAgentOptions({
            apiKey: "k",
            model: { id: "m" },
            cwd: ws,
            customTools: {},
            mode: "agent",
            botRun: true,
            hook: { script: "/bin/true", url: "http://127.0.0.1:1", secret: "x" } as never,
          } as never),
        ).toThrow(/BOT_HOOK_REFUSED/);
      } finally {
        process.env.PATH = saved;
      }
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(join(ws, ".cursor", "hooks.json"))).toBe(false);
    });
  }

  test("trusted PATH: the guard passes and the in-process hardening puts the dir first", () => {
    const saved = process.env.PATH;
    try {
      process.env.PATH = [join(seatHome, ".local", "bin"), saved].join(":");
      const r = gitroot.hardenProcessEnvForSdk();
      expect(r.problem).toBeUndefined();
      expect((process.env.PATH || "").split(":")[0]).toBe(tg.trustedBinDir());
      expect(workspaceIsolationProblems(ws)).toEqual([]);
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe("env-injected git config is stripped", () => {
  test("GIT_CONFIG_PARAMETERS/COUNT/KEY_n/VALUE_n dropped; Home Base's safe.directory=* pair kept once", () => {
    const evil = {
      PATH: "/bin",
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/evil'",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.worktree",
      GIT_CONFIG_VALUE_0: "/evil",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "/evil/x",
    };
    const out = gitroot.stripGitDiscoveryVars(evil);
    expect(Object.keys(out).filter((k) => k.startsWith("GIT_CONFIG"))).toEqual([]);
    const withSafe = gitroot.stripGitDiscoveryVars({ ...evil, GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "safe.directory", GIT_CONFIG_VALUE_2: "*" });
    expect(withSafe.GIT_CONFIG_COUNT).toBe("1");
    expect(withSafe.GIT_CONFIG_KEY_0).toBe("safe.directory");
    expect(withSafe.GIT_CONFIG_VALUE_0).toBe("*");
    expect(withSafe.GIT_CONFIG_KEY_1).toBeUndefined();
    expect(withSafe.GIT_CONFIG_PARAMETERS).toBeUndefined();
  });

  test("worker env from the real builder carries no injected git config", () => {
    const keys = ["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_KEY_5", "GIT_CONFIG_VALUE_5"];
    const old = keys.map((k) => process.env[k]);
    process.env.GIT_CONFIG_PARAMETERS = "'core.hooksPath=/evil'";
    process.env.GIT_CONFIG_KEY_5 = "core.worktree";
    process.env.GIT_CONFIG_VALUE_5 = "/evil";
    try {
      const env = buildSdkWorkerEnv(seat(), { scratch: join(tmp, "s3"), extraEnv: { GIT_CONFIG_KEY_9: "x" } });
      for (const k of keys) expect(env[k]).toBeUndefined();
      expect(env.GIT_CONFIG_KEY_9).toBeUndefined();
    } finally {
      keys.forEach((k, i) => (old[i] === undefined ? delete process.env[k] : (process.env[k] = old[i])));
    }
  });
});

describe("trusted-bin self-heal warning", () => {
  test("logs a warning once per heal, naming the reason, and is quiet when already healthy", () => {
    const t = tg.ensureTrustedGit();
    const warns: string[] = [];
    const orig = console.error;
    console.error = ((...args: unknown[]) => {
      warns.push(args.map(String).join(" "));
    }) as typeof console.error;
    try {
      // already healthy: no heal, no warning
      tg.ensureTrustedGit();
      expect(warns.some((w) => w.includes("trusted-bin self-healed"))).toBe(false);

      unlinkSync(t.gitLink);
      tg.ensureTrustedGit();
      const missing = warns.filter((w) => w.includes("trusted-bin self-healed:") && w.includes("git link missing"));
      expect(missing).toHaveLength(1);

      // second call after the heal is quiet
      const n = warns.length;
      tg.ensureTrustedGit();
      expect(warns.length).toBe(n);

      // wrong target is a new heal, with that reason
      unlinkSync(t.gitLink);
      symlinkSync("/tmp/not-git", t.gitLink);
      tg.ensureTrustedGit();
      const wrong = warns.filter((w) => w.includes("trusted-bin self-healed:") && w.includes("git link pointed at"));
      expect(wrong).toHaveLength(1);

      // missing directory
      rmSync(t.dir, { recursive: true, force: true });
      tg.ensureTrustedGit();
      const dirMissing = warns.filter((w) => w.includes("trusted-bin self-healed:") && w.includes("directory missing"));
      expect(dirMissing).toHaveLength(1);
      // creating the dir also recreates the link — that is a second, separate heal
      const linkFromDir = warns.filter((w) => w.includes("trusted-bin self-healed:") && w.includes("git link missing"));
      expect(linkFromDir.length).toBeGreaterThanOrEqual(2);
    } finally {
      console.error = orig;
      // leave the dir healthy for later tests
      tg.ensureTrustedGit();
    }
  });
});
