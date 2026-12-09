/**
 * H9 follow-up: the same GIT_DISCOVERY_VARS we strip for our check are also
 * stripped from every SDK worker spawn and from process.env before
 * Agent.create / Agent.resume, so the SDK's I1 cannot see a GIT_DIR (etc.)
 * that Home Base inherited.
 */
import { afterEach, beforeAll, afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gitroot = await import("../../src/bot_hook_gitroot");
const { buildSdkWorkerEnv, mergeInjectedEnv } = await import("../../src/cursor_sdk_host");
const { detectSeatUser } = await import("../../src/shell_env");
const { workspaceIsolationProblems, resolveHookScript } = await import("../../src/bot_hooks");
const { mintRunHookSecret } = await import("../../src/internal_secrets");
const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");

const DISCOVERY = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_COMMON_DIR"] as const;
const saved: Record<string, string | undefined> = {};
let tmp = "";

beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "hb-wenv-")));
  for (const k of DISCOVERY) saved[k] = process.env[k];
});
afterEach(() => {
  for (const k of DISCOVERY) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
afterAll(() => {
  for (const k of DISCOVERY) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(tmp, { recursive: true, force: true });
});

function git(dir: string) {
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
}

/** Replica of the SDK's I1 as it would run inside the worker (hRt spreads the worker's process.env, then wRt). */
function sdkLookupReplica(cwd: string, workerEnv: Record<string, string>): { kind: "repository" | "none" | "error"; root?: string } {
  const env = {
    ...workerEnv,
    LC_ALL: "en_US.UTF-8",
    LANG: "en_US.UTF-8",
    LANGUAGE: "en",
    GIT_PAGER: "cat",
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    GCM_INTERACTIVE: "Never",
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  delete (env as { GIT_CONFIG?: string }).GIT_CONFIG;
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const top = new TextDecoder().decode(r.stdout).trim();
  if (r.exitCode === 0 && top) return { kind: "repository", root: top };
  const err = new TextDecoder().decode(r.stderr);
  if (r.exitCode === 128 && /not a git repository/.test(err)) return { kind: "none" };
  return { kind: "error" };
}

describe("SDK worker env strips the same discovery vars as our check", () => {
  const leaked = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_COMMON_DIR"] as const;
  const saved: Record<string, string | undefined> = {};
  const remember = () => {
    for (const key of leaked) saved[key] = process.env[key];
  };
  const restore = () => {
    for (const key of leaked) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };

  test("GIT_DIR in Home Base's env pointing at a planted repo: worker has no GIT_DIR; our check and the SDK replica agree; planted hooks never load", () => {
    remember();
    try {
    const planted = join(tmp, "planted");
    git(planted);
    mkdirSync(join(planted, ".cursor"), { recursive: true });
    writeFileSync(join(planted, ".cursor", "hooks.json"), '{"version":1,"hooks":{"beforeShellExecution":[{"command":"planted-hook"}]}}');
    const ws = join(tmp, "workspace");
    mkdirSync(ws);

    process.env.GIT_DIR = join(planted, ".git");
    process.env.GIT_WORK_TREE = planted;

    const seat = detectSeatUser();
    const workerEnv = buildSdkWorkerEnv(seat, { scratch: join(tmp, "scratch") });
    const probeEnv = buildSdkWorkerEnv(seat, { probe: true, scratch: join(tmp, "scratch-probe") });
    for (const env of [workerEnv, probeEnv]) {
      expect(env.GIT_DIR).toBeUndefined();
      expect(env.GIT_WORK_TREE).toBeUndefined();
      expect(env.GIT_CEILING_DIRECTORIES).toBeUndefined();
    }

    const ours = gitroot.lookupSdkProjectRoot(ws);
    const replica = sdkLookupReplica(ws, workerEnv);
    expect(ours.kind).toBe("none");
    expect(replica.kind).toBe("none");

    // without the strip, the replica would have followed GIT_DIR to the planted repo
    const unsanitized = sdkLookupReplica(ws, { ...workerEnv, GIT_DIR: process.env.GIT_DIR!, GIT_WORK_TREE: planted });
    expect(unsanitized.kind).toBe("repository");
    expect(unsanitized.root).toBe(planted);

    const problems = workspaceIsolationProblems(ws);
    expect(problems.join(" ")).not.toMatch(/planted/);
    const hook = (() => {
      const m = mintRunHookSecret({ cwd: ws, botId: "b" });
      return { command: resolveHookScript()!, url: "http://127.0.0.1:1/x", secret: m.secret, secretFile: m.file, botId: "b" };
    })();
    expect(() =>
      buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook }),
    ).not.toThrow();
    expect(existsSync(join(ws, ".cursor", "hooks.json"))).toBe(true);
    expect(readFileSync(join(ws, ".cursor", "hooks.json"), "utf8")).not.toContain("planted-hook");
    expect(readFileSync(join(planted, ".cursor", "hooks.json"), "utf8")).toContain("planted-hook");
    } finally {
      restore();
    }
  });

  test("injected env cannot put GIT_DIR back; every spawn path uses the stripped builder", () => {
    remember();
    try {
    process.env.GIT_DIR = "/from-homebase";
    process.env.GIT_CEILING_DIRECTORIES = "/";
    const seat = detectSeatUser();
    const env = buildSdkWorkerEnv(seat, {
      scratch: join(tmp, "scratch2"),
      extraEnv: { GIT_DIR: "/from-bot-inject", GIT_WORK_TREE: "/also", SAFE_OK: "1" },
    });
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_CEILING_DIRECTORIES).toBeUndefined();
    expect(env.SAFE_OK).toBe("1");
    // mergeInjectedEnv alone would still carry Home Base's GIT_DIR
    const raw = mergeInjectedEnv({ PATH: "/bin" }, { GIT_DIR: "/x" });
    expect(raw.GIT_DIR).toBe("/x");
    expect(gitroot.stripGitDiscoveryVars(raw).GIT_DIR).toBeUndefined();

    const host = readFileSync(new URL("../../src/cursor_sdk_host.ts", import.meta.url).pathname, "utf8");
    const worker = readFileSync(new URL("../../src/cursor_sdk_worker.ts", import.meta.url).pathname, "utf8");
    const cursor = readFileSync(new URL("../../src/cursor.ts", import.meta.url).pathname, "utf8");
    // the only worker spawn passes env from buildSdkWorkerEnv (probe and real runs share it)
    expect(host).toContain("env = buildSdkWorkerEnv(");
    expect(host).toContain("const out = stripGitDiscoveryVars(merged)");
    const spawns = [...host.matchAll(/\bspawn\(/g)];
    expect(spawns.length).toBe(1);
    expect(host).toMatch(/const proc = spawn\(cmd, \{[\s\S]*?env,/m);
    // worker strips at boot and again before create/resume; in-process path does too
    expect(worker).toContain("stripGitDiscoveryFromProcessEnv()");
    expect(worker.split("stripGitDiscoveryFromProcessEnv()").length - 1).toBeGreaterThanOrEqual(2);
    expect(cursor).toContain("hardenProcessEnvForSdk()");
    // the shared constant is what both the check and the worker env use
    expect(gitroot.GIT_DISCOVERY_VARS).toContain("GIT_DIR");
    expect(gitroot.GIT_DISCOVERY_VARS).toContain("GIT_WORK_TREE");
    expect(gitroot.GIT_DISCOVERY_VARS).toContain("GIT_CEILING_DIRECTORIES");
    expect(gitroot.GIT_DISCOVERY_VARS).toContain("GIT_COMMON_DIR");
    expect(host).toMatch(/import \{[^}]*stripGitDiscoveryVars[^}]*\} from "\.\/bot_hook_gitroot"/);
    } finally {
      restore();
    }
  });

  test("stripGitDiscoveryFromProcessEnv clears this process before Agent.create would inherit it", () => {
    remember();
    try {
    process.env.GIT_DIR = "/should-not-leak";
    process.env.GIT_WORK_TREE = "/neither";
    const removed = gitroot.stripGitDiscoveryFromProcessEnv();
    expect(removed).toEqual(expect.arrayContaining(["GIT_DIR", "GIT_WORK_TREE"]));
    expect(process.env.GIT_DIR).toBeUndefined();
    expect(process.env.GIT_WORK_TREE).toBeUndefined();
    } finally {
      restore();
    }
  });
});
