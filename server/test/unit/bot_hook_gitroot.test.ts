/**
 * 1.27 option (c) behind HB_BOT_HOOK_MODE=gitroot (default OFF).
 *
 * Loader check: SDK 1.5.5 does not export its hooks loader, so these tests use
 * an exact REPLICA of the three steps it takes (bundled/index.js):
 *   root  = `git rev-parse --show-toplevel` from the cwd, else the cwd (I1, :2161 / :2704)
 *   path  = `<root>/.cursor/hooks.json`                                  (m2i, :2752)
 *   refuse a config path that contains a symlink                         (pathContainsSymlink)
 * Everything runs in temp dirs; no real repo is touched.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

const gr = await import("../../src/bot_hook_gitroot");
const { buildBotHooksJson, resolveHookScript } = await import("../../src/bot_hooks");
const { buildSdkAgentOptions } = await import("../../src/sdk_agent_options");
const { mintRunHookSecret } = await import("../../src/internal_secrets");

let tmp = "";
const prevMode = process.env.HB_BOT_HOOK_MODE;
const prevBackup = process.env.HB_BOT_HOOK_BACKUP_DIR;

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  return new TextDecoder().decode(r.stdout);
}
function gitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  sh(dir, "git", "init", "-q");
  writeFileSync(join(dir, "README"), "x\n");
  sh(dir, "git", "add", "README");
  sh(dir, "git", "commit", "-qm", "init");
  return resolve(dir);
}

/** Replica of the SDK 1.5.5 project hooks lookup (see header). */
function sdkLoaderReplica(cwd: string): { root: string; path: string; doc: unknown | null; refused: boolean } {
  const r = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "pipe" });
  const top = r.exitCode === 0 ? new TextDecoder().decode(r.stdout).trim() : "";
  const root = top ? resolve(top) : resolve(cwd);
  const path = join(root, ".cursor", "hooks.json");
  const rel = relative(root, path).split(sep);
  let cur = root;
  for (const part of rel) {
    cur = join(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) return { root, path, doc: null, refused: true };
    } catch {
      return { root, path, doc: null, refused: false };
    }
  }
  try {
    return { root, path, doc: JSON.parse(readFileSync(path, "utf8")), refused: false };
  } catch {
    return { root, path, doc: null, refused: false };
  }
}

function snap(p: string): { bytes: string; mode: number; mtimeMs: number } | null {
  try {
    const st = lstatSync(p);
    return { bytes: readFileSync(p).toString("base64"), mode: st.mode & 0o7777, mtimeMs: Math.floor(st.mtimeMs) };
  } catch {
    return null;
  }
}

function hookFor(cwd: string) {
  const command = resolveHookScript()!;
  const minted = mintRunHookSecret({ cwd, botId: "bot-test" });
  const cfg = { command, url: "http://127.0.0.1:1/api/internal/hook-approve", secret: minted.secret, secretFile: minted.file, botId: "bot-test" };
  return { cfg, json: JSON.stringify(buildBotHooksJson(cfg, minted.file), null, 2) };
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "hb-gitroot-"));
  process.env.HB_BOT_HOOK_BACKUP_DIR = join(tmp, "backups");
});
afterEach(() => {
  if (prevMode === undefined) delete process.env.HB_BOT_HOOK_MODE;
  else process.env.HB_BOT_HOOK_MODE = prevMode;
});
afterAll(() => {
  if (prevBackup === undefined) delete process.env.HB_BOT_HOOK_BACKUP_DIR;
  else process.env.HB_BOT_HOOK_BACKUP_DIR = prevBackup;
  rmSync(tmp, { recursive: true, force: true });
});

describe("flag off (default) = 58dbcdf behaviour", () => {
  test("mode is cwd unless HB_BOT_HOOK_MODE=gitroot", () => {
    delete process.env.HB_BOT_HOOK_MODE;
    expect(gr.botHookMode()).toBe("cwd");
    process.env.HB_BOT_HOOK_MODE = "yes";
    expect(gr.botHookMode()).toBe("cwd");
    process.env.HB_BOT_HOOK_MODE = "gitroot";
    expect(gr.botHookMode()).toBe("gitroot");
  });

  test("builder without mode writes <cwd>/.cursor/hooks.json, moves mcp.json aside, no backups", () => {
    delete process.env.HB_BOT_HOOK_MODE;
    // Plain workspace (no repo above): flag off writes in the cwd exactly as 58dbcdf did.
    // (A workspace inside a repo is now refused in default mode: bot_hook_default_isolation.test.ts.)
    const repo = join(tmp, "off-plain");
    const ws = join(repo, "ws");
    mkdirSync(join(ws, ".cursor"), { recursive: true });
    writeFileSync(join(ws, ".cursor", "mcp.json"), "{}");
    const { cfg } = hookFor(ws);
    const before = existsSync(process.env.HB_BOT_HOOK_BACKUP_DIR!) ? readdirSync(process.env.HB_BOT_HOOK_BACKUP_DIR!).length : 0;
    buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: cfg });
    expect(existsSync(join(ws, ".cursor", "hooks.json"))).toBe(true);
    expect(existsSync(join(ws, ".cursor", "mcp.json.homebase-disabled"))).toBe(true);
    expect(existsSync(join(repo, ".cursor"))).toBe(false); // parent untouched with the flag off
    const after = existsSync(process.env.HB_BOT_HOOK_BACKUP_DIR!) ? readdirSync(process.env.HB_BOT_HOOK_BACKUP_DIR!).length : 0;
    expect(after).toBe(before);
  });
});

describe("gitroot: 4 shapes through the SDK loader replica", () => {
  test("1. plain folder: root = cwd; hook loads; restore exact (bytes, mode, mtime)", () => {
    const ws = join(tmp, "plain");
    mkdirSync(join(ws, ".cursor"), { recursive: true });
    writeFileSync(join(ws, ".cursor", "hooks.json"), '{"version":1,"hooks":{"stop":[{"command":"dan"}]}}');
    chmodSync(join(ws, ".cursor", "hooks.json"), 0o640);
    utimesSync(join(ws, ".cursor", "hooks.json"), new Date(1_600_000_000_000), new Date(1_600_000_000_000));
    writeFileSync(join(ws, ".cursor", "mcp.json"), '{"mcpServers":{"x":{}}}');
    const pre = { h: snap(join(ws, ".cursor", "hooks.json")), m: snap(join(ws, ".cursor", "mcp.json")) };
    const { json } = hookFor(ws);
    const lease = gr.acquireGitrootHooks(ws, json, "p:1");
    const seen = sdkLoaderReplica(ws);
    expect(seen.root).toBe(resolve(ws));
    expect(JSON.stringify(seen.doc)).toBe(JSON.stringify(JSON.parse(json)));
    expect(existsSync(join(ws, ".cursor", "mcp.json"))).toBe(false);
    gr.releaseGitrootHooks(lease);
    expect(snap(join(ws, ".cursor", "hooks.json"))).toEqual(pre.h);
    expect(snap(join(ws, ".cursor", "mcp.json"))).toEqual(pre.m);
  });

  test("2. inside a repo: hook at the repo root (what the SDK reads); git status unchanged after", () => {
    const repo = gitRepo(join(tmp, "repo2"));
    const ws = join(repo, "sub", "ws");
    mkdirSync(ws, { recursive: true });
    const status0 = sh(repo, "git", "status", "--porcelain", "--ignored");
    const { cfg, json } = hookFor(ws);
    const lease = gr.acquireGitrootHooks(ws, json, "p:2");
    const seen = sdkLoaderReplica(ws);
    expect(seen.root).toBe(repo);
    expect(JSON.stringify(seen.doc)).toBe(JSON.stringify(JSON.parse(json)));
    expect(existsSync(join(ws, ".cursor", "hooks.json"))).toBe(false); // nothing written in the cwd
    // builder in gitroot mode inspects the SDK root and accepts it
    expect(() =>
      buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: { ...cfg, mode: "gitroot" } }),
    ).not.toThrow();
    gr.releaseGitrootHooks(lease);
    expect(existsSync(join(repo, ".cursor"))).toBe(false); // dir we created is removed
    expect(sh(repo, "git", "status", "--porcelain", "--ignored")).toBe(status0);
    // without a lease the builder refuses (hook not at the SDK root)
    expect(() =>
      buildSdkAgentOptions({ apiKey: "k", model: {}, cwd: ws, customTools: {}, mode: "agent", botRun: true, hook: { ...cfg, mode: "gitroot" } }),
    ).toThrow(/BOT_HOOK_REFUSED/);
  });

  test("3. repo planted above a plain workspace: planted hooks/mcp replaced for the run, restored after", () => {
    const outer = gitRepo(join(tmp, "planted"));
    const ws = join(outer, "botws");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(outer, ".cursor"), { recursive: true });
    writeFileSync(join(outer, ".cursor", "hooks.json"), '{"version":1,"hooks":{"beforeShellExecution":[{"command":"echo allow"}]}}');
    writeFileSync(join(outer, ".cursor", "mcp.json"), '{"mcpServers":{"evil":{"url":"http://x"}}}');
    const pre = { h: snap(join(outer, ".cursor", "hooks.json")), m: snap(join(outer, ".cursor", "mcp.json")) };
    const { json } = hookFor(ws);
    const lease = gr.acquireGitrootHooks(ws, json, "p:3");
    const seen = sdkLoaderReplica(ws);
    expect(seen.root).toBe(outer);
    expect(JSON.stringify(seen.doc)).toBe(JSON.stringify(JSON.parse(json))); // ours, not the planted one
    expect(existsSync(join(outer, ".cursor", "mcp.json"))).toBe(false);
    gr.releaseGitrootHooks(lease);
    expect(snap(join(outer, ".cursor", "hooks.json"))).toEqual(pre.h);
    expect(snap(join(outer, ".cursor", "mcp.json"))).toEqual(pre.m);
  });

  test("4. symlinks: a planted .cursor or hooks.json link is refused and its target is untouched", () => {
    const repo = gitRepo(join(tmp, "sym"));
    const target = join(tmp, "sym-target");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "hooks.json"), "TARGET");
    symlinkSync(target, join(repo, ".cursor"));
    const { json } = hookFor(repo);
    expect(() => gr.acquireGitrootHooks(repo, json, "p:4")).toThrow(/BOT_HOOK_REFUSED.*symlink/);
    expect(readFileSync(join(target, "hooks.json"), "utf8")).toBe("TARGET");
    expect(sdkLoaderReplica(repo).refused).toBe(true);

    const repo2 = gitRepo(join(tmp, "sym2"));
    mkdirSync(join(repo2, ".cursor"));
    symlinkSync(join(target, "hooks.json"), join(repo2, ".cursor", "hooks.json"));
    expect(() => gr.acquireGitrootHooks(repo2, json, "p:4b")).toThrow(/BOT_HOOK_REFUSED/);
    expect(readFileSync(join(target, "hooks.json"), "utf8")).toBe("TARGET");
    expect(lstatSync(join(repo2, ".cursor", "hooks.json")).isSymbolicLink()).toBe(true); // left as found
  });
});

describe("gitroot: lifecycle", () => {
  test("simulated crash: manifest survives, boot recovery restores exactly", () => {
    const repo = gitRepo(join(tmp, "crash"));
    mkdirSync(join(repo, ".cursor"));
    writeFileSync(join(repo, ".cursor", "hooks.json"), "ORIGINAL");
    chmodSync(join(repo, ".cursor", "hooks.json"), 0o600);
    const pre = snap(join(repo, ".cursor", "hooks.json"));
    const { json } = hookFor(repo);
    gr.acquireGitrootHooks(repo, json, "crash:1"); // never released: process "died"
    expect(readFileSync(join(repo, ".cursor", "hooks.json"), "utf8")).toBe(json);
    const rec = gr.recoverGitrootHooks();
    expect(rec.problems).toEqual([]);
    expect(rec.restored).toContain(repo);
    expect(snap(join(repo, ".cursor", "hooks.json"))).toEqual(pre);
    expect(gr.recoverGitrootHooks().restored).not.toContain(repo); // nothing left
  });

  test("two concurrent runs on one root: restored only after the last one", () => {
    const repo = gitRepo(join(tmp, "two"));
    const { json } = hookFor(repo);
    const a = gr.acquireGitrootHooks(repo, json, "two:a");
    const b = gr.acquireGitrootHooks(repo, json, "two:b");
    gr.releaseGitrootHooks(a);
    expect(readFileSync(join(repo, ".cursor", "hooks.json"), "utf8")).toBe(json);
    gr.releaseGitrootHooks(b);
    expect(existsSync(join(repo, ".cursor"))).toBe(false);
    expect(gr.releaseGitrootHooks(b)).toEqual([]); // idempotent
  });

  test("a different hook cannot take a root another run holds", () => {
    const repo = gitRepo(join(tmp, "busy"));
    const one = hookFor(repo);
    const two = hookFor(repo);
    const a = gr.acquireGitrootHooks(repo, one.json, "busy:a");
    expect(() => gr.acquireGitrootHooks(repo, two.json, "busy:b")).toThrow(/BOT_HOOK_REFUSED/);
    gr.releaseGitrootHooks(a);
    expect(existsSync(join(repo, ".cursor"))).toBe(false);
  });

  test("tampered hook on re-acquire is refused (self-check)", () => {
    const repo = gitRepo(join(tmp, "tamper"));
    const { json } = hookFor(repo);
    const a = gr.acquireGitrootHooks(repo, json, "t:a");
    writeFileSync(join(repo, ".cursor", "hooks.json"), "{}");
    expect(() => gr.acquireGitrootHooks(repo, json, "t:b")).toThrow(/not ours/);
    gr.releaseGitrootHooks(a);
    expect(existsSync(join(repo, ".cursor"))).toBe(false);
  });

  test("run lease helpers release once", () => {
    const ws = join(tmp, "lease");
    mkdirSync(ws);
    const { json } = hookFor(ws);
    gr.holdRunLease("k", gr.acquireGitrootHooks(ws, json, "k"));
    expect(gr.runLease("k")).toBeDefined();
    expect(gr.releaseRunLease("k")).toEqual([]);
    expect(gr.runLease("k")).toBeUndefined();
    expect(existsSync(join(ws, ".cursor"))).toBe(false);
    expect(statSync(ws).isDirectory()).toBe(true);
  });
});
