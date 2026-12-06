/**
 * git's clean "not a repository" stderr (standard and filesystem-boundary)
 * must map to kind:"none". Near-misses and an ancestor .git must still refuse.
 * The boundary form is stubbed via _setGitBinForTests (simulates a temp dir on
 * a separate mount); GIT_DISCOVERY_ACROSS_FILESYSTEM stays unset.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gitroot = await import("../../src/bot_hook_gitroot");
const { workspaceIsolationProblems, selfCheckBotHooks } = await import("../../src/bot_hooks");

const STANDARD = "fatal: not a git repository (or any of the parent directories): .git";
const boundary = (mount: string) =>
  `fatal: not a git repository (or any parent up to mount point ${mount})\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).`;

const tmp = mkdtempSync(join(tmpdir(), "hb-not-a-repo-"));

afterEach(() => {
  gitroot._setGitBinForTests(null);
});
afterAll(() => {
  gitroot._setGitBinForTests(null);
  rmSync(tmp, { recursive: true, force: true });
});

function writeShim(name: string, stderr: string, exit = 128): string {
  const shim = join(tmp, name);
  writeFileSync(shim, `#!/bin/sh\ncat >&2 <<'ERR'\n${stderr}\nERR\nexit ${exit}\n`);
  chmodSync(shim, 0o755);
  return shim;
}

describe("isCleanGitNotARepo: exact anchored messages", () => {
  test("the standard not-a-repo message is clean", () => {
    expect(gitroot.isCleanGitNotARepo(STANDARD)).toBe(true);
  });

  test("the filesystem-boundary message is clean for any absolute mount path (/, /dev, /tmp)", () => {
    expect(gitroot.isCleanGitNotARepo(boundary("/"))).toBe(true);
    expect(gitroot.isCleanGitNotARepo(boundary("/dev"))).toBe(true);
    expect(gitroot.isCleanGitNotARepo(boundary("/tmp"))).toBe(true);
    expect(gitroot.isCleanGitNotARepo(boundary("/dev/shm"))).toBe(true);
  });

  test("near-miss variants are not clean", () => {
    const misses = [
      "fatal: not a git repository",
      "fatal: boom from test shim",
      // missing the Stopping line
      "fatal: not a git repository (or any parent up to mount point /tmp)",
      // wrong discovery flag wording
      "fatal: not a git repository (or any parent up to mount point /tmp)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM is set).",
      // trailing junk on the standard line
      "fatal: not a git repository (or any of the parent directories): .git (also something else)",
      // prefix before fatal
      "hint: foo\nfatal: not a git repository (or any of the parent directories): .git",
      // loose substring only
      "not a git repository (or any parent up to mount point /)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
      // mount path is not absolute
      "fatal: not a git repository (or any parent up to mount point tmp)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
    ];
    for (const m of misses) {
      expect(gitroot.isCleanGitNotARepo(m)).toBe(false);
    }
  });
});

describe("lookupSdkProjectRoot uses the same classifier", () => {
  test("standard not-a-repo stderr (stub git) is kind none", () => {
    gitroot._setGitBinForTests(writeShim("git-standard", STANDARD));
    const ws = join(tmp, "ws-standard");
    mkdirSync(ws, { recursive: true });
    expect(gitroot.lookupSdkProjectRoot(ws)).toEqual({ kind: "none" });
  });

  test("filesystem-boundary stderr (stub git, simulated other mount) is kind none", () => {
    gitroot._setGitBinForTests(writeShim("git-boundary", boundary("/tmp")));
    const ws = join(tmp, "ws-boundary");
    mkdirSync(ws, { recursive: true });
    expect(gitroot.lookupSdkProjectRoot(ws)).toEqual({ kind: "none" });
    // a plain workspace with only the boundary "not a repo" lookup is isolatable
    expect(workspaceIsolationProblems(ws)).toEqual([]);
  });

  test("a near-miss stderr is still refused", () => {
    gitroot._setGitBinForTests(writeShim("git-miss", "fatal: not a git repository"));
    const ws = join(tmp, "ws-miss");
    mkdirSync(ws, { recursive: true });
    const looked = gitroot.lookupSdkProjectRoot(ws);
    expect(looked.kind).toBe("error");
    if (looked.kind === "error") expect(looked.reason).toContain("git rev-parse failed");
    expect(workspaceIsolationProblems(ws).join(" ")).toMatch(/git rev-parse failed/);
  });
});

describe("ancestor .git is still refused when git reports a mount-point not-a-repo", () => {
  test("ancestorGitProblems reports a parent .git even if the stub git cannot see it", () => {
    gitroot._setGitBinForTests(writeShim("git-boundary-anc", boundary("/tmp")));
    const parent = join(tmp, "anc-parent");
    const ws = join(parent, "bot");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(parent, ".git"), "gitdir: /nonexistent/nowhere.git\n");
    const anc = gitroot.ancestorGitProblems(ws);
    expect(anc.join(" ")).toMatch(/an ancestor of the workspace contains a \.git at/);
    expect(anc.join(" ")).toContain(join(parent, ".git"));
    // isolation still refuses (git itself is kind none because of the boundary stub)
    expect(gitroot.lookupSdkProjectRoot(ws)).toEqual({ kind: "none" });
    expect(workspaceIsolationProblems(ws).join(" ")).toMatch(/ancestor of the workspace contains a \.git/);
  });
});

describe("self-check through the same lookup (stubbed boundary stderr)", () => {
  test("selfCheckBotHooks is ok when the boot temp dir looks like a mount-point not-a-repo", async () => {
    // selfCheckBotHooks creates its own tmpdir workspace and runs lookupSdkProjectRoot
    // (strict mode honours the stub). This is the live /tmp-tmpfs case.
    gitroot._setGitBinForTests(writeShim("git-boundary-boot", boundary("/")));
    const h = await selfCheckBotHooks();
    expect(h.problems).toEqual([]);
    expect(h.ok).toBe(true);
  });
});
