/**
 * Default mode (HB_BOT_HOOK_MODE unset): the run is refused when the git root the
 * SDK resolves is not the workspace, or when any symlink is on the workspace path.
 * Default mode never writes into a repo. Temp dirs only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");
const { resolveHookScript, workspaceIsolationProblems } = await import("../../src/bot_hooks");
const { mintRunHookSecret } = await import("../../src/internal_secrets");

let tmp = "";
const prev = process.env.HB_BOT_HOOK_MODE;
beforeAll(() => {
  delete process.env.HB_BOT_HOOK_MODE;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "hb-iso-")));
});
afterAll(() => {
  if (prev !== undefined) process.env.HB_BOT_HOOK_MODE = prev;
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
