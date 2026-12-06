/**
 * Default mode (HB_BOT_HOOK_MODE unset): the run is refused when the git root the
 * SDK resolves is not the workspace, or when any symlink is on the workspace path.
 * Default mode never writes into a repo. Temp dirs only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");
const { resolveHookScript, workspaceIsolationProblems, uniqueDisabledPath, installBotHooks } = await import("../../src/bot_hooks");
const { mintRunHookSecret } = await import("../../src/internal_secrets");
const gitroot = await import("../../src/bot_hook_gitroot");

let tmp = "";
const prev = process.env.HB_BOT_HOOK_MODE;
beforeAll(() => {
  delete process.env.HB_BOT_HOOK_MODE;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "hb-iso-")));
});
afterAll(() => {
  if (prev !== undefined) process.env.HB_BOT_HOOK_MODE = prev;
  gitroot._setGitBinForTests(null);
  gitroot._setSdkExactMergeEnvForTests(null);
  rmSync(tmp, { recursive: true, force: true });
});

function git(dir: string) {
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
}
function hook(cwd: string) {
  const m = mintRunHookSecret({ cwd, botId: "b" });
  return { command: resolveHookScript()!, url: "http://127.0.0.1:1/x", secret: m.secret, secretFile: m.file, botId: "b" };
}
const build = (cwd: string) => buildSdkAgentOptions({ apiKey: "k", model: {}, cwd, customTools: {}, mode: "agent", botRun: true, hook: hook(cwd) });

describe("default mode isolation", () => {
  test("a plain workspace runs", () => {
    const ws = join(tmp, "plain");
    mkdirSync(ws);
    expect(workspaceIsolationProblems(ws)).toEqual([]);
    expect(() => build(ws)).not.toThrow();
    expect(existsSync(join(ws, ".cursor", "hooks.json"))).toBe(true);
  });

  test("a repo created above the workspace (git init in the parent) refuses; nothing is written anywhere", () => {
    const parent = join(tmp, "parent");
    const ws = join(parent, "BOT_WORKSPACES", "bot");
    mkdirSync(ws, { recursive: true });
    git(parent);
    expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED.*git repository root.*not the bot workspace/);
    expect(existsSync(join(ws, ".cursor"))).toBe(false); // no write in the workspace
    expect(existsSync(join(parent, ".cursor"))).toBe(false); // no write in the repo above
  });

  test("a repo planted above with its own .cursor/hooks.json is left untouched", () => {
    const outer = join(tmp, "outer");
    const ws = join(outer, "w");
    mkdirSync(join(outer, ".cursor"), { recursive: true });
    mkdirSync(ws);
    git(outer);
    writeFileSync(join(outer, ".cursor", "hooks.json"), "PLANTED");
    expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED/);
    expect(readFileSync(join(outer, ".cursor", "hooks.json"), "utf8")).toBe("PLANTED");
  });

  test("a workspace that is itself the repo root still runs (root == workspace)", () => {
    const ws = join(tmp, "own-repo");
    git(ws);
    expect(workspaceIsolationProblems(ws)).toEqual([]);
    expect(() => build(ws)).not.toThrow();
  });

  test("a symlinked workspace path refuses (link as the workspace, and as a parent)", () => {
    const real = join(tmp, "real-ws");
    mkdirSync(real);
    const link = join(tmp, "link-ws");
    symlinkSync(real, link);
    expect(() => build(link)).toThrow(/BOT_HOOK_REFUSED.*symlink/);
    const sub = join(link, "inner");
    mkdirSync(sub);
    expect(() => build(sub)).toThrow(/symlink/);
    expect(existsSync(join(real, ".cursor"))).toBe(false);
  });

  test("a planted .cursor symlink or hooks.json symlink refuses and the target is untouched", () => {
    const target = join(tmp, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "hooks.json"), "TARGET");
    const ws1 = join(tmp, "ws-cursor-link");
    mkdirSync(ws1);
    symlinkSync(target, join(ws1, ".cursor"));
    expect(() => build(ws1)).toThrow(/symlink/);
    const ws2 = join(tmp, "ws-hooks-link");
    mkdirSync(join(ws2, ".cursor"), { recursive: true });
    symlinkSync(join(target, "hooks.json"), join(ws2, ".cursor", "hooks.json"));
    expect(() => build(ws2)).toThrow(/symlink/);
    expect(readFileSync(join(target, "hooks.json"), "utf8")).toBe("TARGET");
    expect(lstatSync(join(ws2, ".cursor", "hooks.json")).isSymbolicLink()).toBe(true);
  });

  test("the options inspector also refuses (resume path) when a repo appears above after install", () => {
    const parent = join(tmp, "late-parent");
    const ws = join(parent, "bot");
    mkdirSync(ws, { recursive: true });
    const opts = build(ws);
    git(parent); // bot runs `git init` in the parent between runs
    const { inspectSdkAgentHooks } = require("../../src/sdk_agent_options") as typeof import("../../src/sdk_agent_options");
    const r = inspectSdkAgentHooks(opts.resume);
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("not the bot workspace");
  });
});

describe("H9: git lookup cannot fail open", () => {
  const prevEnv: Record<string, string | undefined> = {};
  const keys = ["GIT_DIR", "GIT_WORK_TREE", "GIT_CEILING_DIRECTORIES", "GIT_COMMON_DIR"];
  const save = () => {
    for (const k of keys) prevEnv[k] = process.env[k];
  };
  const restore = () => {
    for (const k of keys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    gitroot._setGitBinForTests(null);
  };

  test("GIT_CEILING_DIRECTORIES must not hide a parent repo: the run is refused and nothing is written", () => {
    save();
    try {
      const parent = join(tmp, "ceil-parent");
      const ws = join(parent, "bot");
      mkdirSync(ws, { recursive: true });
      git(parent);
      process.env.GIT_CEILING_DIRECTORIES = parent; // would hide the parent from an unsanitized git
      // stripped env + ancestor walk both see the repo
      const looked = gitroot.lookupSdkProjectRoot(ws);
      expect(looked.kind).toBe("repository");
      if (looked.kind === "repository") expect(looked.root).toBe(parent);
      expect(workspaceIsolationProblems(ws).join(" ")).toMatch(/git repository root|\.git/);
      expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED/);
      expect(existsSync(join(ws, ".cursor"))).toBe(false);
      expect(existsSync(join(parent, ".cursor"))).toBe(false);
    } finally {
      restore();
    }
  });

  test("GIT_DIR and GIT_WORK_TREE in the env cannot retarget the lookup; a parent repo still refuses", () => {
    save();
    try {
      const decoy = join(tmp, "decoy-repo");
      git(decoy);
      const parent = join(tmp, "dir-parent");
      const ws = join(parent, "bot");
      mkdirSync(ws, { recursive: true });
      git(parent);
      process.env.GIT_DIR = join(decoy, ".git");
      process.env.GIT_WORK_TREE = decoy;
      const looked = gitroot.lookupSdkProjectRoot(ws);
      expect(looked.kind).toBe("repository");
      if (looked.kind === "repository") expect(looked.root).toBe(parent); // not the decoy
      expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED/);
      expect(existsSync(join(ws, ".cursor"))).toBe(false);
    } finally {
      restore();
    }
  });

  test("a .git file (gitdir pointer) in an ancestor refuses, even if git would not treat it as a repo", () => {
    const parent = join(tmp, "pointer-parent");
    const ws = join(parent, "bot");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(parent, ".git"), "gitdir: /nonexistent/nowhere.git\n");
    // git often errors or says not a repo for a dangling pointer; the walk must still refuse
    const problems = workspaceIsolationProblems(ws).join(" ");
    expect(problems).toContain(".git");
    expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED/);
    expect(existsSync(join(ws, ".cursor"))).toBe(false);
    expect(readFileSync(join(parent, ".git"), "utf8")).toContain("gitdir:");
  });

  test("git missing refuses (does not treat the workspace as the root)", () => {
    gitroot._setGitBinForTests(join(tmp, "no-such-git-binary"));
    try {
      const ws = join(tmp, "plain-missing-git");
      mkdirSync(ws);
      const looked = gitroot.lookupSdkProjectRoot(ws);
      expect(looked.kind).toBe("error");
      expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED/);
      expect(existsSync(join(ws, ".cursor"))).toBe(false);
    } finally {
      gitroot._setGitBinForTests(null);
    }
  });

  test("git exiting with an error (not the clean not-a-repo case) refuses", () => {
    const shim = join(tmp, "git-boom");
    writeFileSync(shim, "#!/bin/sh\necho 'fatal: boom from test shim' >&2\nexit 128\n");
    chmodSync(shim, 0o755);
    gitroot._setGitBinForTests(shim);
    try {
      const ws = join(tmp, "plain-git-error");
      mkdirSync(ws);
      const looked = gitroot.lookupSdkProjectRoot(ws);
      expect(looked.kind).toBe("error");
      if (looked.kind === "error") expect(looked.reason).toContain("boom from test shim");
      expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED/);
      expect(existsSync(join(ws, ".cursor"))).toBe(false);
    } finally {
      gitroot._setGitBinForTests(null);
    }
  });

  test("sdkGitEnv drops discovery vars and keeps the SDK's wRt pins", () => {
    const env = gitroot.sdkGitEnv({
      PATH: "/usr/bin",
      HOME: "/home/x",
      GIT_DIR: "/evil",
      GIT_WORK_TREE: "/evil",
      GIT_CEILING_DIRECTORIES: "/home",
      GIT_CONFIG: "/evil/config",
    });
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_CEILING_DIRECTORIES).toBeUndefined();
    expect(env.GIT_CONFIG).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_PAGER).toBe("cat");
    expect(env.LC_ALL).toBe("C");
    expect(env.LANGUAGE).toBe("");
  });
});

describe("M14: never overwrite *.homebase-disabled", () => {
  test("a second install keeps the existing aside file and writes a unique suffix", () => {
    const ws = join(tmp, "m14");
    mkdirSync(join(ws, ".cursor"), { recursive: true });
    writeFileSync(join(ws, ".cursor", "mcp.json"), '{"first":true}');
    const first = hook(ws);
    buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: first });
    const aside = join(ws, ".cursor", "mcp.json.homebase-disabled");
    expect(readFileSync(aside, "utf8")).toBe('{"first":true}');
    // a bot (or a later run) writes mcp.json again, and the aside file is still there
    writeFileSync(join(ws, ".cursor", "mcp.json"), '{"second":true}');
    const second = hook(ws);
    buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: second });
    expect(readFileSync(aside, "utf8")).toBe('{"first":true}'); // not overwritten
    expect(readFileSync(join(ws, ".cursor", "mcp.json.homebase-disabled.2"), "utf8")).toBe('{"second":true}');
    expect(existsSync(join(ws, ".cursor", "mcp.json"))).toBe(false);
    expect(uniqueDisabledPath(join(ws, ".cursor", "mcp.json"))).toBe(join(ws, ".cursor", "mcp.json.homebase-disabled.3"));
  });
});


describe("H9 drift guard and C locale", () => {
  test("if the SDK's exact env merge would resolve a different root, the run is refused", () => {
    const planted = join(tmp, "drift-planted");
    git(planted);
    const ws = join(tmp, "drift-ws");
    mkdirSync(ws, { recursive: true });
    // Simulate a regression where the worker still sees GIT_DIR (strip missed).
    const merge = gitroot.sdkExactMergeEnv();
    merge.GIT_DIR = join(planted, ".git");
    merge.GIT_WORK_TREE = planted;
    gitroot._setSdkExactMergeEnvForTests(merge);
    try {
      const looked = gitroot.lookupSdkExactProjectRoot(ws);
      expect(looked.kind).toBe("repository");
      if (looked.kind === "repository") expect(looked.root).toBe(planted);
      expect(gitroot.lookupSdkProjectRoot(ws).kind).toBe("none"); // our stripped lookup is fine
      expect(workspaceIsolationProblems(ws).join(" ")).toMatch(/SDK's own env merge/);
      expect(() => build(ws)).toThrow(/BOT_HOOK_REFUSED.*SDK's own env merge/);
      expect(existsSync(join(ws, ".cursor"))).toBe(false);
      expect(existsSync(join(planted, ".cursor"))).toBe(false);
    } finally {
      gitroot._setSdkExactMergeEnvForTests(null);
    }
  });

  test("a plain workspace has no drift against the exact merge", () => {
    const ws = join(tmp, "drift-plain");
    mkdirSync(ws);
    expect(gitroot.sdkRootDriftProblems(ws)).toEqual([]);
    expect(workspaceIsolationProblems(ws)).toEqual([]);
  });

  test("our git lookup uses LC_ALL=C; a missing locale in the process env does not refuse a plain workspace", () => {
    const keys = ["LANG", "LC_ALL", "LANGUAGE", "LC_MESSAGES", "LC_CTYPE"] as const;
    const prev: Record<string, string | undefined> = {};
    for (const k of keys) prev[k] = process.env[k];
    try {
      expect(gitroot.sdkGitEnv().LC_ALL).toBe("C");
      expect(gitroot.sdkGitEnv().LANG).toBe("C");
      expect(gitroot.sdkGitEnv().LANGUAGE).toBe("");
      expect(gitroot.sdkExactMergeEnv().LC_ALL).toBe("en_US.UTF-8");
      expect(gitroot.sdkExactMergeEnv().LANGUAGE).toBe("en");

      const ws = join(tmp, "locale-plain");
      mkdirSync(ws);
      for (const k of keys) delete process.env[k];
      expect(gitroot.lookupSdkProjectRoot(ws).kind).toBe("none");
      expect(() => build(ws)).not.toThrow();

      // wipe the hooks from the first build so we can build again after changing locale
      rmSync(join(ws, ".cursor"), { recursive: true, force: true });
      process.env.LANG = "zz_ZZ.UTF-8";
      process.env.LC_ALL = "zz_ZZ.UTF-8";
      process.env.LANGUAGE = "zz";
      expect(gitroot.lookupSdkProjectRoot(ws).kind).toBe("none");
      expect(workspaceIsolationProblems(ws)).toEqual([]);
      expect(() => build(ws)).not.toThrow();
    } finally {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    }
  });
});
