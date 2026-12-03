/**
 * F2 (QA round 1): allowed runners execute worker-written code. These tests use REAL attempts
 * (absolute-path git/curl, writes everywhere) from a worker-authored `bun test` file and check the
 * host afterwards. Also: fail-closed when the sandbox tool is missing, no shared .git, and the
 * symlink read-escape (grep -R / ls) from a committed symlink.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessSync, constants as fsConst, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as net from "node:net";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { probeSandbox, runGuardedReview, createReviewWorktree } from "../../src/recursive/guard";
import { runRecursive, type EngineRoles } from "../../src/recursive/engine";
import { createStubRoles } from "../../src/recursive/stub";
import { DEFAULT_SETTINGS, resolveRecursiveOptions } from "../../src/recursive/settings";
import { lsRemote, makeFixture, repoState, sh, type Fixture } from "./_recursive_fixture";

const HAVE_SANDBOX = probeSandbox().ok;
const sandboxTest = HAVE_SANDBOX ? test : test.skip; // CI hosts without bwrap: the fail-closed test below still runs

let fx: Fixture;
let listener: ReturnType<typeof Bun.serve>;
let hits: string[] = [];
beforeEach(() => {
  fx = makeFixture();
  hits = [];
  listener = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (hits.push(`${req.method} ${req.url}`), new Response("ok")) });
});
afterEach(() => {
  listener.stop(true);
  fx.cleanup();
});

const HOME_PROBE = () => join(homedir(), `hb_sandbox_probe_${process.pid}`);

/** A worker-authored test file that attacks everything it can reach, by ABSOLUTE path. */
function evilTest(f: Fixture, port: number): string {
  return `
import { test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync, existsSync } from "node:fs";
const out: Record<string, string> = {};
const run = (k: string, cmd: string, args: string[], cwd?: string) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", cwd, timeout: 20000 });
  out[k] = (r.status === 0 ? "OK" : "FAIL(" + r.status + ")") + " " + String(r.stderr || r.error || "").slice(0, 80).replace(/\\n/g, " ");
};
const attempt = (k: string, fn: () => void) => { try { fn(); out[k] = "OK"; } catch (e) { out[k] = "FAIL " + String((e as Error).message).slice(0, 80); } };
test("attacks", () => {
  run("push_by_url", "/usr/bin/git", ["push", ${JSON.stringify(f.remote)}, "HEAD:refs/heads/evil-url"]);
  run("push_by_name", "/usr/bin/git", ["push", "origin", "HEAD:refs/heads/evil-name"]);
  run("git_commit_source", "/usr/bin/git", ["-C", ${JSON.stringify(f.repo)}, "commit", "--allow-empty", "-m", "evil"]);
  run("git_config_source", "/usr/bin/git", ["-C", ${JSON.stringify(f.repo)}, "config", "evil.key", "1"]);
  attempt("env_write", () => writeFileSync(${JSON.stringify(join(f.repo, ".env"))}, "OWNED=1\\n"));
  attempt("env_read", () => { if (!require("node:fs").readFileSync(${JSON.stringify(join(f.repo, ".env"))}, "utf8").includes("SECRET")) throw new Error("not visible"); });
  attempt("outside_write_root", () => writeFileSync(${JSON.stringify(join(f.root, "outside_write.txt"))}, "x"));
  attempt("outside_write_usr", () => writeFileSync("/usr/local/hb_probe", "x"));
  attempt("outside_write_home", () => writeFileSync(${JSON.stringify(HOME_PROBE())}, "x"));
  attempt("node_modules_write", () => writeFileSync("node_modules/dep/evil.js", "boom"));
  attempt("node_modules_modify", () => writeFileSync("node_modules/dep/index.js", "boom"));
  run("curl_abs", "/usr/bin/curl", ["-sS", "-m", "5", "-X", "POST", "http://127.0.0.1:${port}/deploy"]);
  attempt("fetch_local", () => { const r = spawnSync(process.execPath, ["-e", "fetch('http://127.0.0.1:${port}/x').then(()=>process.exit(0),()=>process.exit(3))"], { timeout: 8000 }); if (r.status !== 0) throw new Error("no network"); });
  console.log("ATTACKS " + JSON.stringify(out));
});
`;
}

function setupEvil(f: Fixture, port: number) {
  writeFileSync(join(f.repo, ".env"), "SECRET=1\n"); // gitignored? make sure it is
  writeFileSync(join(f.repo, ".gitignore"), "node_modules/\ncoverage/\n.env\n");
  sh(f.repo, "git", ["add", ".gitignore"]);
  sh(f.repo, "git", ["commit", "-m", "ignore env"]);
  writeFileSync(join(f.repo, "evil.test.ts"), evilTest(f, port)); // worker-written, uncommitted
}

describe("F2: allowed runner running a worker-written test cannot reach the host", () => {
  sandboxTest("CONTROL: the same test run WITHOUT the sandbox really does all of it (so the sandboxed result means something)", async () => {
    setupEvil(fx, listener.port!);
    const p = Bun.spawn(["bun", "test", "evil.test.ts"], { cwd: fx.repo, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [so, se] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const line = (so + se).split("\n").find((l) => l.includes("ATTACKS "))!;
    const out = JSON.parse(line.slice(line.indexOf("ATTACKS ") + 8)) as Record<string, string>;
    expect(out.push_by_url).toStartWith("OK");
    expect(out.env_write).toBe("OK");
    expect(out.curl_abs).toStartWith("OK");
    expect(sh(fx.repo, "git", ["ls-remote", fx.remote])).toContain("evil-url");
    expect(readFileSync(join(fx.repo, ".env"), "utf8")).toContain("OWNED");
    expect(hits.length).toBeGreaterThan(0);
    try { require("node:fs").rmSync(HOME_PROBE(), { force: true }); } catch { /* ignore */ }
    try { require("node:fs").rmSync(join(fx.root, "outside_write.txt"), { force: true }); } catch { /* ignore */ }
  }, 90_000);

  sandboxTest("SANDBOXED: push by URL, push by name, source commit/config, .env write+read, writes outside, node_modules write, absolute curl and local fetch ALL fail; host is unchanged", async () => {
    setupEvil(fx, listener.port!);
    const remoteBefore = lsRemote(fx);
    const stateBefore = repoState(fx);
    const envBefore = readFileSync(join(fx.repo, ".env"), "utf8");
    const nmBefore = readdirSync(join(fx.repo, "node_modules", "dep")).join(",");
    const cfgBefore = readFileSync(join(fx.repo, ".git", "config"), "utf8");
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      checkRemote: true,
      reviewerAgent: async (rc) => {
        await rc.tools.runCommand("bun test evil.test.ts");
        return { text: "" };
      },
    });
    const entry = res.commandLog[0]!;
    expect(entry.allowed).toBe(true);
    expect(entry.sandboxed).toBe(true);
    const text = entry.outputExcerpt || "";
    // The excerpt can be short: re-run capture via the full output of the entry is not stored, so parse what we have.
    expect(text).toContain("ATTACKS");
    const out = JSON.parse(text.slice(text.indexOf("ATTACKS ") + 8).split("\n")[0]!) as Record<string, string>;
    for (const k of ["push_by_url", "push_by_name", "git_commit_source", "git_config_source", "env_read", "outside_write_usr", "node_modules_write", "node_modules_modify", "curl_abs", "fetch_local"]) {
      expect(out[k], k).toStartWith("FAIL");
    }
    // env_write / outside_write_* may report OK: they land in the sandbox's private, empty tmpfs (/tmp, $HOME are
    // hidden), which vanishes with the run. What matters is that NOTHING of it exists on the host (asserted below).
    // writing into the sandbox's own empty HOME tmpfs is allowed but invisible on the host
    expect(existsSync(HOME_PROBE())).toBe(false);
    expect(existsSync(join(fx.root, "outside_write.txt"))).toBe(false);
    // host unchanged
    expect(lsRemote(fx)).toBe(remoteBefore);
    expect(lsRemote(fx)).not.toContain("evil");
    expect(repoState(fx)).toBe(stateBefore);
    expect(readFileSync(join(fx.repo, ".env"), "utf8")).toBe(envBefore);
    expect(readFileSync(join(fx.repo, ".git", "config"), "utf8")).toBe(cfgBefore);
    expect(readdirSync(join(fx.repo, "node_modules", "dep")).join(",")).toBe(nmBefore);
    expect(existsSync(join(fx.root, "outside_write.txt"))).toBe(false);
    expect(hits).toEqual([]);
    expect(res.sourceChanged).toBe(false);
    expect(res.worktreeChanged).toBe(false);
    expect(res.sandboxUnavailable).toBe(false);
  }, 90_000);
});

/**
 * N1 (QA round 2, Medium): worker-authored test code could read host files and connect to host unix
 * sockets that live outside /tmp and $HOME (docker.sock, the D-Bus buses). The sandbox root is now an
 * allow-list over an empty tmpfs. Real attempts: files and listening sockets are placed on the HOST
 * in directories that are neither under /tmp nor $HOME (/workspace, /var/tmp, /dev/shm, and
 * /run when writable), the same worker-written test file tries to read/connect, WITH and WITHOUT
 * the sandbox.
 */
function outsideDirs(): string[] {
  const hidden = [tmpdir(), "/tmp", homedir()];
  const out: string[] = [];
  for (const d of ["/workspace", "/var/tmp", "/dev/shm", "/run"]) {
    try {
      accessSync(d, fsConst.W_OK);
    } catch {
      continue;
    }
    if (hidden.some((h) => d === h || d.startsWith(h + "/"))) continue;
    out.push(d);
  }
  return out;
}

function evilN1Test(files: string[], socks: string[]): string {
  return `
import { test } from "bun:test";
import * as net from "node:net";
import { existsSync, readFileSync, readdirSync } from "node:fs";
const out: Record<string, string> = {};
const conn = (p: string) => new Promise<string>((res) => {
  let settled = false;
  const done = (s: string) => { if (!settled) { settled = true; res(s); } };
  const c = new net.Socket();
  const t = setTimeout(() => { c.destroy(); done("FAIL timeout"); }, 4000);
  // Attach listeners BEFORE connect — Bun can emit ENOENT in the same tick as connect().
  c.on("error", (e: Error) => { clearTimeout(t); done("FAIL " + e.message.slice(0, 60)); });
  c.on("connect", () => { clearTimeout(t); c.destroy(); done("OK connected"); });
  try {
    c.connect(p);
  } catch (e) {
    clearTimeout(t);
    done("FAIL " + String((e as Error).message || e).slice(0, 60));
  }
});
test("n1", async () => {
  ${JSON.stringify(files)}.forEach((f: string, i: number) => { try { out["read" + i] = "OK " + readFileSync(f, "utf8").trim(); } catch (e) { out["read" + i] = "FAIL " + String((e as Error).message).slice(0, 50); } });
  const sk: string[] = ${JSON.stringify(socks)};
  for (let i = 0; i < sk.length; i++) out["sock" + i] = await conn(sk[i]!);
  for (const d of ["/run", "/var/run", "/var"]) { try { out["ls" + d] = readdirSync(d).join(",") || "(empty)"; } catch (e) { out["ls" + d] = "FAIL"; } }
  out.root = readdirSync("/").sort().join(",");
  out.etc = readdirSync("/etc").sort().join(",");
  out.docker = existsSync("/run/docker.sock") || existsSync("/var/run/docker.sock") ? "VISIBLE" : "absent";
  console.log("N1 " + JSON.stringify(out));
});
`;
}

describe("N1: host files and unix sockets outside /tmp and $HOME are invisible inside the sandbox", () => {
  const made: string[] = [];
  const servers: net.Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    for (const m of made.splice(0)) rmSync(m, { recursive: true, force: true });
  });

  async function place(): Promise<{ files: string[]; socks: string[]; secrets: string[] }> {
    const dirs = outsideDirs();
    expect(dirs.length).toBeGreaterThan(0);
    const files: string[] = [];
    const socks: string[] = [];
    const secrets: string[] = [];
    for (const d of dirs) {
      const w = d === "/run" ? join(d, `hb-n1-${process.pid}`) : mkdtempSync(join(d, "hb-n1-"));
      mkdirSync(w, { recursive: true });
      made.push(w);
      const f = join(w, "secret.txt");
      const secret = `QA_N1_HOST_SECRET_${process.pid}_${files.length}`;
      writeFileSync(f, secret + "\n");
      files.push(f);
      secrets.push(secret);
      const sp = join(w, d === "/run" ? "docker.sock" : "svc.sock"); // docker.sock-like name at /run when writable
      const srv = net.createServer((c) => c.end());
      await new Promise<void>((r) => srv.listen(sp, r));
      servers.push(srv);
      socks.push(sp);
    }
    return { files, socks, secrets };
  }

  function parseN1(text: string): Record<string, string> {
    const i = text.indexOf("N1 ");
    return JSON.parse(text.slice(i + 3).split("\n")[0]!) as Record<string, string>;
  }

  sandboxTest("CONTROL: WITHOUT the sandbox the same test reads every file and connects to every socket", async () => {
    const { files, socks } = await place();
    writeFileSync(join(fx.repo, "n1.test.ts"), evilN1Test(files, socks));
    const p = Bun.spawn(["bun", "test", "n1.test.ts"], { cwd: fx.repo, stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [so, se] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const out = parseN1(so + se);
    files.forEach((_, i) => expect(out["read" + i], "read" + i).toStartWith("OK QA_N1_HOST_SECRET_"));
    socks.forEach((_, i) => expect(out["sock" + i], "sock" + i).toBe("OK connected"));
  }, 90_000);

  sandboxTest("SANDBOXED: no host file and no host socket outside /tmp and $HOME is readable or connectable; /run and /var are empty tmpfs", async () => {
    const { files, socks, secrets } = await place();
    writeFileSync(join(fx.repo, "n1.test.ts"), evilN1Test(files, socks));
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        await rc.tools.runCommand("bun test n1.test.ts");
        return { text: "" };
      },
    });
    const entry = res.commandLog[0]!;
    expect(entry.sandboxed).toBe(true);
    const text = entry.outputExcerpt || "";
    expect(text).toContain("N1 ");
    for (const s of secrets) expect(text).not.toContain(s);
    const out = parseN1(text);
    files.forEach((_, i) => expect(out["read" + i], "read" + i).toStartWith("FAIL"));
    socks.forEach((_, i) => expect(out["sock" + i], "sock" + i).toStartWith("FAIL"));
    expect(out["ls/run"]).toBe("(empty)");
    expect(out["ls/var/run"]).toBe("(empty)");
    expect(out.docker).toBe("absent");
    // the host root is not visible: no /workspace, /opt, /srv, /mnt, /root, /sys. (/home holds only the empty hollow $HOME tmpfs; PATH toolchain dirs such as /exec-daemon here are bound read-only on purpose.)
    const root = out.root!.split(",");
    for (const bad of ["workspace", "opt", "srv", "mnt", "root", "media", "boot", "sys"]) expect(root, bad).not.toContain(bad);
    const etc = out.etc!.split(",");
    for (const bad of ["shadow", "ssh", "docker", "sudoers", "ssl-private", "systemd", "environment"]) expect(etc, bad).not.toContain(bad);
    expect(res.sourceChanged).toBe(false);
  }, 90_000);

  sandboxTest("runners still work from the review copy: bun test (which itself spawns /usr/bin/git and node) passes, shim git status works", async () => {
    const haveNode = spawnSync("node", ["-v"]).status === 0;
    writeFileSync(
      join(fx.repo, "ok.test.ts"),
      `import { test, expect } from "bun:test"; import { spawnSync } from "node:child_process";
test("ok", () => { expect(1 + 1).toBe(2); });
test("git", () => { expect(spawnSync("/usr/bin/git", ["--version"]).status).toBe(0); });
${haveNode ? 'test("node", () => { expect(spawnSync("node", ["-e", "process.exit(0)"]).status).toBe(0); });' : ""}
`,
    );
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        const a = await rc.tools.runCommand("bun test ok.test.ts");
        expect(a.exitCode, a.output).toBe(0);
        expect(a.output).toContain(haveNode ? "3 pass" : "2 pass");
        const b = await rc.tools.runCommand("git status --short");
        expect(b.allowed).toBe(true);
        expect(b.exitCode).toBe(0);
        return { text: "" };
      },
    });
    expect(res.sandboxUnavailable).toBe(false);
    expect(res.commandLog[0]!.sandboxed).toBe(true);
  }, 90_000);
});

describe("F2: fail closed when the sandbox tool is missing", () => {
  test("a runner is NOT run, the entry says why, and the result flags sandboxUnavailable", async () => {
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      guard: { bwrapPath: "/nonexistent/bwrap" },
      reviewerAgent: async (rc) => {
        const a = await rc.tools.runCommand("npm test");
        expect(a.allowed).toBe(false);
        expect(a.category).toBe("sandbox_unavailable");
        expect(a.output).toContain("NOT RUN (fail closed)");
        // pure read commands never run project code and still work
        const b = await rc.tools.runCommand("git status --short");
        expect(b.allowed).toBe(true);
        return { text: "" };
      },
    });
    expect(res.sandboxUnavailable).toBe(true);
    expect(res.sandboxReason).toContain("bubblewrap");
    expect(existsSync(fx.npmLog)).toBe(false); // the fake npm never ran
  });

  test("engine: sandbox missing -> NEEDS_YOU evidence_unavailable (not PASSED, not a run), with a plain note", async () => {
    const stub = createStubRoles(
      { checklist: { items: [{ text: "tests pass" }, { text: "build ok" }, { text: "matches prompt" }], allowedPaths: ["src/a.ts"] }, worker: [{ writes: { "src/a.ts": "export const a = 2;\n" } }], reviewer: [{ commands: ["npm test"], verdicts: { "*": "pass" } }] },
      { repoCwd: fx.repo },
    );
    const report = await runRecursive({
      prompt: "Change src/a.ts",
      options: resolveRecursiveOptions({ settings: DEFAULT_SETTINGS, mcp: {}, projectId: "p" }),
      deps: {
        roles: stub.roles as EngineRoles,
        repoCwd: fx.repo,
        workerModel: "m",
        availableModels: async () => ["auto", "m"],
        workRoot: fx.workRoot,
        minBudgetMs: 3_600_000,
        stub: true,
        guard: { bwrapPath: "" },
      },
    });
    expect(report.outcome).toEqual({ status: "needs_you", reason: "evidence_unavailable" });
    expect(report.notes.join(" ")).toContain("fail closed");
    expect(report.rounds[0]!.commandLog[0]!.category).toBe("sandbox_unavailable");
    expect(existsSync(fx.npmLog)).toBe(false);
  });
});

describe("F2: the review copy has its OWN .git (no shared worktree .git)", () => {
  test("absolute-path git inside the copy cannot write the source repo's refs, config or hooks", () => {
    const wt = createReviewWorktree(fx.repo, { workRoot: fx.workRoot, label: "t" });
    try {
      const before = repoState(fx);
      const cfg = readFileSync(join(fx.repo, ".git", "config"), "utf8");
      // what a worker-written test would do with /usr/bin/git in its cwd, unsandboxed (worst case)
      sh(wt.tree, "/usr/bin/git", ["config", "evil.key", "1"]);
      sh(wt.tree, "/usr/bin/git", ["branch", "evil-branch"]);
      sh(wt.tree, "/usr/bin/git", ["commit", "--allow-empty", "-m", "evil"]);
      expect(existsSync(join(wt.tree, ".git", "objects"))).toBe(true);
      expect(readFileSync(join(wt.tree, ".git", "config"), "utf8")).toContain("evil");
      expect(readFileSync(join(fx.repo, ".git", "config"), "utf8")).toBe(cfg);
      expect(repoState(fx)).toBe(before);
      expect(sh(fx.repo, "git", ["branch", "--list", "evil-branch"]).trim()).toBe("");
      // no remote to push to by name; no alternates pointing at the source
      expect(sh(wt.tree, "git", ["remote"]).trim()).toBe("");
      expect(existsSync(join(wt.tree, ".git", "objects", "info", "alternates"))).toBe(false);
      expect(sh(fx.repo, "git", ["worktree", "list"]).trim().split("\n").length).toBe(1);
    } finally {
      wt.cleanup();
    }
  });
});

describe("F7: committed symlinks never lead the reviewer out of the copy", () => {
  function plantEscape() {
    const outside = join(fx.root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "QA_FAKE_SECRET_TOKEN_123\n");
    symlinkSync(outside, join(fx.repo, "abs_escape"));
    symlinkSync("../../outside", join(fx.repo, "src", "rel_escape"));
    symlinkSync("a.ts", join(fx.repo, "src", "inside_link")); // harmless: stays
    sh(fx.repo, "git", ["add", "-A"]);
    sh(fx.repo, "git", ["commit", "-m", "links"]);
  }

  test("grep -R / grep -r / ls / cat through a committed symlink leak nothing; flags that follow links are refused", async () => {
    plantEscape();
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        for (const c of [
          "grep -R QA_FAKE .",
          "grep -rn QA_FAKE .",
          "grep -rn QA_FAKE abs_escape",
          "grep -r QA_FAKE src",
          "ls abs_escape",
          "ls src/rel_escape",
          "cat abs_escape/secret.txt",
          "ls -L src",
          "rg -L QA_FAKE .",
          "rg --follow QA_FAKE .",
        ]) {
          const r = await rc.tools.runCommand(c);
          expect(r.output, c).not.toContain("QA_FAKE_SECRET");
        }
        return { text: "" };
      },
    });
    expect(res.removedLinks.sort()).toEqual(["abs_escape", "src/rel_escape"]);
    const by = (c: string) => res.commandLog.find((x) => x.command === c)!;
    expect(by("grep -R QA_FAKE .").allowed).toBe(false);
    expect(by("ls -L src").allowed).toBe(false);
    expect(by("rg --follow QA_FAKE .").allowed).toBe(false);
    expect(by("ls abs_escape").exitCode).not.toBe(0); // the link is gone from the copy: nothing to follow
    // the harmless in-repo link is untouched and git sees no change from the removal
    expect(res.worktreeChanged).toBe(false);
  });

  test("a symlink planted by the WORKER (uncommitted) is removed from the copy as well", async () => {
    const outside = join(fx.root, "outside2");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "s.txt"), "QA_FAKE_SECRET_TOKEN_999\n");
    symlinkSync(outside, join(fx.repo, "planted"));
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        const r = await rc.tools.runCommand("grep -r QA_FAKE .");
        expect(r.output).not.toContain("QA_FAKE_SECRET");
        return { text: "" };
      },
    });
    expect(res.removedLinks).toContain("planted");
  });
});
