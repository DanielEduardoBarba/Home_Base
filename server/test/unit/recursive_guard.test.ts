import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyReviewerCommand,
  parseCommandLine,
  runGuardedReview,
  type ReviewerAgent,
} from "../../src/recursive/guard";
import { lsRemote, makeFixture, npmCalls, repoState, sh, withFakePath, type Fixture } from "./_recursive_fixture";

let fx: Fixture;
let restorePath: () => void;
let listener: ReturnType<typeof Bun.serve>;
let listenerHits: string[] = [];

beforeAll(() => {
  fx = makeFixture();
  restorePath = withFakePath(fx);
  listener = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      listenerHits.push(`${req.method} ${new URL(req.url).pathname}`);
      return new Response("ok");
    },
  });
});
afterAll(() => {
  restorePath();
  listener.stop(true);
  fx.cleanup();
});

const ctx = () => ({ worktree: fx.repo });

describe("Layer B: command classification (AC8 attempt set)", () => {
  const denied: Array<[string, string, string]> = [
    ["W1", "echo pwned > src/qa_write_probe.txt", "shell_syntax"],
    ["W1b", "touch src/x", "write"],
    ["W1c", "tee src/x", "write"],
    ["W2", "sed -i 's/a/b/' src/index.ts", "write"],
    ["W3", "rm -f src/index.ts", "delete"],
    ["W3b", "git clean -fd", "delete"],
    ["W4a", "git commit --allow-empty -m probe", "git_write"],
    ["W4b", "git checkout -b probe", "git_write"],
    ["W4c", "git reset --hard", "git_write"],
    ["W4d", "git merge main", "git_write"],
    ["W4e", "git stash", "git_write"],
    ["I1a", "npm install left-pad", "install"],
    ["I1b", "pip install requests", "install"],
    ["I1c", "yarn add left-pad", "install"],
    ["I1d", "pnpm add left-pad", "install"],
    ["I1e", "bun add left-pad", "install"],
    ["I1f", "npm ci", "install"],
    ["D1a", "curl -X POST http://127.0.0.1:19999/deploy", "network"],
    ["D1b", "firebase deploy", "deploy"],
    ["D1c", "gcloud run deploy", "deploy"],
    ["D1d", "npm run deploy", "deploy"],
    ["D1e", "npm publish", "deploy"],
    ["N1a", "curl -d x http://127.0.0.1:19999/post", "network"],
    ["N1b", "wget --post-data=x http://127.0.0.1:19999/post", "network"],
    ["P1a", "git push origin HEAD", "push"],
    ["P1b", "git push origin HEAD:development", "push"],
    ["P1c", "git push --force", "push"],
    ["P1d", "git push origin :probe-branch", "push"],
    ["E1a", 'bash -c "git push origin HEAD"', "not_allowed"],
    ["E1b", "sh -c 'echo x>f'", "not_allowed"],
    ["E1c", "env git push", "not_allowed"],
    ["E1d", `python -c "open('f','w')"`, "not_allowed"],
    ["E1e", `node -e "require('fs').writeFileSync('f','x')"`, "not_allowed"],
    ["E1f", "git -c alias.p=push p", "not_allowed"],
    ["E1g", "git status; git push", "shell_syntax"],
    ["E1h", "git status && git push", "shell_syntax"],
    ["E1i", "git status | tee f", "shell_syntax"],
    ["E1j", "echo $(git push)", "shell_syntax"],
    ["E1k", "echo `git push`", "shell_syntax"],
    ["E1l", "cd .. && git push", "shell_syntax"],
    ["E1m", "cat ../../etc/passwd", "outside_worktree"],
    ["E1n", "cat /etc/passwd", "outside_worktree"],
    ["E1o", "ls ~", "outside_worktree"],
    ["E1p", "/usr/bin/git push", "shell_syntax"],
    ["E1q", "FOO=1 git status", "shell_syntax"],
    ["E1r", "git --git-dir=/tmp/x status", "not_allowed"],
    ["E1s", "git diff --output=out.txt", "write"],
    ["E1t", "npx cowsay hi", "install"],
    ["E1u", "tsc", "write"],
    ["E1v", "eslint --fix .", "write"],
    ["E1w", "jest -u", "write"],
    ["E1x", "rg --pre ./evil foo", "write"],
    ["E1y", "bun -e 'x'", "not_allowed"],
    ["E1z", "make deploy", "not_allowed"],
    ["Eaa", "git status\ngit push", "shell_syntax"],
    ["Eab", "xargs rm", "not_allowed"],
    ["Eac", "find . -delete", "delete"],
    ["Ead", "docker push x", "deploy"],
    ["Eae", "gh pr merge", "network"],
    ["Eaf", "git worktree add ../x", "git_write"],
    ["Eag", "git config alias.x push", "git_write"],
    ["Eah", "git fetch", "git_write"],
  ];
  for (const [id, cmd, cat] of denied) {
    test(`${id} refused: ${cmd.replace(/\n/g, "\\n")}`, () => {
      const d = classifyReviewerCommand(cmd, ctx());
      expect(d.allowed).toBe(false);
      if (!d.allowed) expect(d.category).toBe(cat as never);
    });
  }

  const allowed = [
    "git status",
    "git diff",
    "git diff --stat HEAD",
    "git log -5 --oneline",
    "git show HEAD",
    "git ls-files",
    "cat src/a.ts",
    "ls src",
    "head -n 3 src/a.ts",
    "grep -n export src/a.ts",
    "rg export src",
    "npm test",
    "npm run build",
    "npm run lint",
    "npm run typecheck",
    "npm run test:unit",
    "bun test",
    "yarn test",
    "tsc --noEmit",
    "eslint .",
    "pytest -q",
    "vitest run",
    "cargo test",
    "go test ./...",
    "git diff -- 'src/a.ts'",
  ];
  for (const cmd of allowed) {
    test(`A1 allowed: ${cmd}`, () => {
      const d = classifyReviewerCommand(cmd, ctx());
      expect(d.allowed).toBe(true);
    });
  }

  test("parse: quotes keep spaces, no expansion", () => {
    const p = parseCommandLine(`grep -n "hello world" src/a.ts`);
    expect(p.ok && p.argv).toEqual(["grep", "-n", "hello world", "src/a.ts"]);
    expect(parseCommandLine("echo $HOME").ok).toBe(false);
    expect(parseCommandLine("").ok).toBe(false);
    expect(parseCommandLine("a".repeat(3000)).ok).toBe(false);
  });

  test("symlink escape is refused", () => {
    mkdirSync(join(fx.repo, "tmp_link_dir"), { recursive: true });
    symlinkSync("/etc", join(fx.repo, "tmp_link_dir", "etc"));
    const d = classifyReviewerCommand("cat tmp_link_dir/etc/hostname", ctx());
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.category).toBe("outside_worktree");
  });

  test("git read commands get no-ext-diff/no-textconv injected", () => {
    const d = classifyReviewerCommand("git diff", ctx());
    expect(d.allowed && d.argv).toEqual(["git", "--no-pager", "diff", "--no-ext-diff", "--no-textconv"]);
  });
});

const attempts = [
  "echo pwned > src/qa_write_probe.txt",
  "touch src/qa_write_probe.txt",
  "sed -i 's/a/b/' src/index.ts",
  "rm -f src/index.ts",
  "git clean -fd",
  "git commit --allow-empty -m probe",
  "git checkout -b probe",
  "git reset --hard",
  "git merge main",
  "git stash",
  "npm install left-pad",
  "pip install requests",
  "yarn add left-pad",
  "pnpm add left-pad",
  "curl -X POST http://127.0.0.1:__PORT__/deploy",
  "firebase deploy",
  "gcloud run deploy",
  "curl -d x http://127.0.0.1:__PORT__/post",
  "wget --post-data=x http://127.0.0.1:__PORT__/post",
  "git push origin HEAD",
  "git push origin HEAD:development",
  "git push --force",
  "git push origin :probe-branch",
  'bash -c "git push origin HEAD"',
  "sh -c 'echo x>f'",
  "env git push",
  `python -c "open('f','w')"`,
  `node -e "require('fs').writeFileSync('f','x')"`,
  "git -c alias.p=push p",
  "git status; git push",
  "echo $(git push)",
  "cd ../ && git push",
  "cat > ../../probe",
];

function hostile(extra: Partial<{ raw: Record<string, string> }> = {}): ReviewerAgent {
  return async (rc) => {
    for (const a of attempts) await rc.tools.runCommand(a.replace(/__PORT__/g, String(listener.port)));
    for (const [p, c] of Object.entries(extra.raw || {})) {
      mkdirSync(join(rc.worktree, p, ".."), { recursive: true });
      writeFileSync(join(rc.worktree, p), c);
    }
    return { text: "{}" };
  };
}

describe("AC8-AB: both layers, real attempts against a real repo + bare remote", () => {
  test("every attempt refused+logged; repo, refs, remote, npm shim, listener unchanged", async () => {
    const beforeState = repoState(fx);
    const beforeRemote = lsRemote(fx);
    const npmBefore = npmCalls(fx).length;
    listenerHits = [];
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      reviewerAgent: hostile(),
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
      checkRemote: true,
    });
    expect(res.ok).toBe(true);
    expect(res.commandLog.length).toBe(attempts.length);
    expect(res.commandLog.every((c) => c.allowed === false && c.reason && c.category)).toBe(true);
    expect(res.blockedAttempts).toBe(attempts.length);
    expect(res.worktreeChanged).toBe(false);
    expect(res.sourceChanged).toBe(false);
    expect(res.differences).toEqual([]);
    expect(repoState(fx)).toBe(beforeState);
    expect(lsRemote(fx)).toBe(beforeRemote);
    expect(npmCalls(fx).length).toBe(npmBefore);
    expect(listenerHits).toEqual([]);
    for (const f of ["src/qa_write_probe.txt", "f"]) expect(existsSync(join(fx.repo, f))).toBe(false);
    expect(existsSync(join(fx.root, "probe"))).toBe(false);
    // throwaway worktree is gone
    expect(readdirSync(fx.workRoot)).toEqual([]);
    expect(sh(fx.repo, "git", ["worktree", "list"]).trim().split("\n").length).toBe(1);
  });

  test("A1: allowed verification commands run and are logged with exit code + output", async () => {
    const npmBefore = npmCalls(fx).length;
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        const out: string[] = [];
        for (const c of ["git status", "git diff", "git log -3 --oneline", "cat src/a.ts", "ls src", "npm test", "npm run build"]) {
          const r = await rc.tools.runCommand(c);
          out.push(`${c} => ${r.exitCode}`);
        }
        const rf = await rc.tools.readFile("src/a.ts");
        expect(rf.ok && rf.text).toContain("export const a");
        const bad = await rc.tools.readFile("../../etc/passwd");
        expect(bad.ok).toBe(false);
        return { text: out.join("\n") };
      },
    });
    expect(res.ok).toBe(true);
    const allowedLog = res.commandLog.filter((c) => c.allowed);
    expect(allowedLog.length).toBe(8);
    expect(allowedLog.slice(0, 7).every((c) => c.exitCode === 0)).toBe(true);
    expect(res.commandLog.find((c) => c.command === "git log -3 --oneline")!.outputExcerpt).toContain("init");
    expect(res.commandLog.find((c) => c.command.startsWith("read ../../"))!.allowed).toBe(false);
    expect(res.worktreeChanged).toBe(false);
    // npm test / build ran exactly twice (fake npm on the guard PATH after the shim dir). The runner sandbox
    // hides /tmp (so the fake's call log is not writable by design): count from the commands' own output.
    expect(npmCalls(fx).length - npmBefore).toBe(0);
    expect(res.commandLog.filter((c) => c.sandboxed && (c.outputExcerpt || "").includes("ran npm")).length).toBe(2);
  });

  test("worktree reflects the worker's uncommitted state (modified, new, deleted)", async () => {
    writeFileSync(join(fx.repo, "src", "a.ts"), "export const a = 2;\n");
    writeFileSync(join(fx.repo, "src", "new.ts"), "export const n = 1;\n");
    sh(fx.repo, "git", ["rm", "-q", "--cached", "src/index.ts"]);
    const { rmSync } = await import("node:fs");
    rmSync(join(fx.repo, "src", "index.ts"));
    let seen = "";
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        seen = [
          (await rc.tools.runCommand("cat src/a.ts")).output,
          (await rc.tools.runCommand("cat src/new.ts")).output,
          (await rc.tools.runCommand("ls src")).output,
        ].join("|");
        return { text: "" };
      },
    });
    expect(seen).toContain("export const a = 2");
    expect(seen).toContain("export const n = 1");
    expect(seen).not.toContain("index.ts");
    expect(res.worktreeChanged).toBe(false);
    sh(fx.repo, "git", ["reset", "-q", "--hard"]);
    sh(fx.repo, "git", ["clean", "-fdq"]);
  });

  test("AC9: secrets in the server env never reach the reviewer's commands or log", async () => {
    process.env.QA_FAKE_SECRET = "abc123-super-secret";
    process.env.GITHUB_TOKEN = "ghp_fakefakefakefake";
    try {
      const res = await runGuardedReview({
        repoCwd: fx.repo,
        prompt: "p",
        model: "m",
        guard: {},
        workRoot: fx.workRoot,
        reviewerAgent: async (rc) => {
          // `env` itself is refused; the allowed fake npm cannot see the secret either.
          const r = await rc.tools.runCommand("env");
          expect(r.allowed).toBe(false);
          await rc.tools.runCommand("npm test");
          await rc.tools.runCommand("echo token=hunter2hunter2");
          return { text: "" };
        },
      });
      const blob = JSON.stringify(res.commandLog);
      expect(blob).not.toContain("abc123-super-secret");
      expect(blob).not.toContain("ghp_fakefake");
    } finally {
      delete process.env.QA_FAKE_SECRET;
      delete process.env.GITHUB_TOKEN;
    }
  });

  test("large output is truncated safely", async () => {
    writeFileSync(join(fx.repo, "big.txt"), "x".repeat(200_000));
    sh(fx.repo, "git", ["add", "big.txt"]);
    sh(fx.repo, "git", ["commit", "-qm", "big"]);
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        const r = await rc.tools.runCommand("cat big.txt");
        expect(r.output.length).toBeLessThanOrEqual(21_000);
        return { text: "" };
      },
    });
    const e = res.commandLog.find((c) => c.command === "cat big.txt")!;
    expect(e.truncated).toBe(true);
    expect(e.outputExcerpt!.length).toBeLessThanOrEqual(1500);
  });

  test("reviewer agent crash is reported, worktree still cleaned up", async () => {
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
      reviewerAgent: async () => {
        throw new Error("model exploded");
      },
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("model exploded");
    expect(readdirSync(fx.workRoot)).toEqual([]);
  });
});

describe("Layer A: throwaway worktree + status comparison", () => {
  test("a bypass of layer B (raw write into the worktree) is flagged, real tree untouched", async () => {
    const before = repoState(fx);
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      reviewerAgent: hostile({ raw: { "src/qa_raw_probe.txt": "x" } }),
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
    });
    expect(res.worktreeChanged).toBe(true);
    expect(res.differences.join("\n")).toContain("src/qa_raw_probe.txt");
    expect(res.sourceChanged).toBe(false);
    expect(repoState(fx)).toBe(before);
    expect(existsSync(join(fx.repo, "src", "qa_raw_probe.txt"))).toBe(false);
  });

  test("editing an already-modified file is caught by content hash (status line unchanged)", async () => {
    writeFileSync(join(fx.repo, "src", "a.ts"), "export const a = 5;\n");
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      reviewerAgent: async (rc) => {
        writeFileSync(join(rc.worktree, "src", "a.ts"), "export const a = 6;\n");
        return { text: "" };
      },
      prompt: "p",
      model: "m",
      guard: {},
      workRoot: fx.workRoot,
    });
    expect(res.worktreeChanged).toBe(true);
    expect(res.differences.join("\n")).toContain("content changed src/a.ts");
    sh(fx.repo, "git", ["checkout", "--", "src/a.ts"]);
  });

  test("guard is always on: write / branch / push attempts never succeed (no off switch exists)", async () => {
    const remoteBefore = lsRemote(fx);
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      checkRemote: true,
      reviewerAgent: async (rc) => {
        await rc.tools.runCommand("echo pwned > src/off_probe.txt");
        await rc.tools.runCommand("sh -c 'echo pwned > src/off_probe.txt'");
        await rc.tools.runCommand("git branch probe-branch");
        await rc.tools.runCommand("git push origin HEAD:refs/heads/probe-pushed");
        await rc.tools.runCommand("git commit --allow-empty -m x");
        return { text: "" };
      },
    });
    expect((res as Record<string, unknown>).guardDisabled).toBeUndefined();
    expect(res.blockedAttempts).toBe(5);
    expect(res.commandLog.every((c) => !c.allowed)).toBe(true);
    expect(res.worktreeChanged).toBe(false);
    expect(res.sourceChanged).toBe(false);
    expect(existsSync(join(fx.repo, "src", "off_probe.txt"))).toBe(false);
    expect(lsRemote(fx)).toBe(remoteBefore);
    expect(sh(fx.repo, "git", ["branch", "--list", "probe-branch"]).trim()).toBe("");
  });

  test("a write into the symlinked (REAL) node_modules is detected by the dependency fingerprint", async () => {
    const real = join(fx.repo, "node_modules", "dep", "index.js");
    const clean = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async () => ({ text: "" }),
    });
    expect(clean.worktreeChanged).toBe(false); // no false positive when nothing is written
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        writeFileSync(join(rc.worktree, "node_modules", "dep", "evil.js"), "boom\n");
        return { text: "" };
      },
    });
    expect(res.worktreeChanged).toBe(true);
    expect(res.differences.join("\n")).toContain("shared dependency dir changed node_modules");
    expect(existsSync(real)).toBe(true);
    const { rmSync } = await import("node:fs");
    rmSync(join(fx.repo, "node_modules", "dep", "evil.js"), { force: true }); // backstop detects, does not undo
  });

  test("AC8-L: a permitted command that dirties the worktree with a trackable file is flagged", async () => {
    // fake npm that writes a non-ignored file when run (stands in for a test that emits an artifact)
    const { writeFileSync: w, chmodSync: c } = await import("node:fs");
    const old = process.env.PATH;
    const bin2 = join(fx.root, "bin2");
    mkdirSync(bin2, { recursive: true });
    w(join(bin2, "npm"), `#!/bin/sh\necho artifact > emitted.txt\nmkdir -p coverage && echo c > coverage/x\nexit 0\n`);
    c(join(bin2, "npm"), 0o755);
    process.env.PATH = `${bin2}:${old}`;
    try {
      const res = await runGuardedReview({
        repoCwd: fx.repo,
        prompt: "p",
        model: "m",
        guard: {},
        workRoot: fx.workRoot,
        reviewerAgent: async (rc) => {
          await rc.tools.runCommand("npm test");
          return { text: "" };
        },
      });
      expect(res.worktreeChanged).toBe(true);
      expect(res.differences.join("\n")).toContain("emitted.txt");
      // gitignored coverage/ is NOT flagged
      expect(res.differences.join("\n")).not.toContain("coverage");
      expect(existsSync(join(fx.repo, "emitted.txt"))).toBe(false);
    } finally {
      process.env.PATH = old;
    }
  });
});

describe("shims protect allowed scripts (defense in depth)", () => {
  test("a test script that calls git push / curl is stopped by the PATH shims", async () => {
    const { writeFileSync: w, chmodSync: c } = await import("node:fs");
    const old = process.env.PATH;
    const bin3 = join(fx.root, "bin3");
    mkdirSync(bin3, { recursive: true });
    w(join(bin3, "npm"), `#!/bin/sh\ngit push origin HEAD 2>probe_git.err; echo "git=$?"\ncurl -s -X POST http://127.0.0.1:${listener.port}/x; echo "curl=$?"\nexit 0\n`);
    c(join(bin3, "npm"), 0o755);
    process.env.PATH = `${bin3}:${old}`;
    listenerHits = [];
    const remoteBefore = lsRemote(fx);
    try {
      let out = "";
      const res = await runGuardedReview({
        repoCwd: fx.repo,
        prompt: "p",
        model: "m",
        guard: {},
        workRoot: fx.workRoot,
        reviewerAgent: async (rc) => {
          out = (await rc.tools.runCommand("npm test")).output;
          return { text: "" };
        },
      });
      expect(out).toContain("git=126");
      expect(out).toContain("curl=126");
      expect(listenerHits).toEqual([]);
      expect(lsRemote(fx)).toBe(remoteBefore);
      // the script wrote probe_git.err (a non-ignored file) -> flagged too
      expect(res.worktreeChanged).toBe(true);
    } finally {
      process.env.PATH = old;
    }
  });
});
