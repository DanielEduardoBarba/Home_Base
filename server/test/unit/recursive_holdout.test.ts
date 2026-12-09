/**
 * Hidden holdout scenarios: stored outside the checkout, hidden from the worker
 * prompt and the reviewer sandbox, and able to fail a round.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { readStoredQaRuns, recordStoredQaRun } from "../../src/factory/auditor";
import { ensureVaultKey, vaultKeyFilePath } from "../../src/secrets_vault";
import { runRecursive, type EngineDeps, type EngineRoles } from "../../src/recursive/engine";
import {
  buildIsolatedCommandArgv,
  buildSandboxArgv,
  buildWorkerHostArgv,
  createReviewWorktree,
  findBwrap,
  isSecretEnvName,
  pathInsideWorktree,
  probeSandbox,
  runIsolatedBash,
  runProjectCommandSync,
  runWorkerCommandSync,
  runWorkerProcessSync,
  sandboxExposesHostPath,
  wrapWorkerProcess,
  scrubSandboxEnv,
  scrubbedEnv,
  writeShims,
} from "../../src/recursive/guard";
import {
  addHoldoutScenario,
  gitCheckoutSeal,
  gitSealSame,
  holdoutFile,
  holdoutFileMode,
  holdoutStoreDir,
  isOutsideCheckout,
  listHoldoutScenarios,
  runHoldoutScenario,
} from "../../src/recursive/holdout";
import { toPublic } from "../../src/recursive/public";
import { createStubRoles, type StubScript } from "../../src/recursive/stub";
import type { RecursiveOptions } from "../../src/recursive/types";
import { makeFixture, type Fixture } from "./_recursive_fixture";

const CMD_MARK = "HB_HOLDOUT_CMD_ee91c0";
const OUT_MARK = "HB_HOLDOUT_OUT_9f3c2a";
const HAVE_SANDBOX = probeSandbox().ok;

let fx: Fixture;
beforeEach(() => {
  fx = makeFixture();
});
afterEach(() => fx.cleanup());

function opts(over: Partial<RecursiveOptions> = {}): RecursiveOptions {
  return {
    maxRounds: 3,
    jobBudget: {},
    checklistModel: "auto",
    reviewerModel: "auto",
    preferDifferentModel: true,
    strictness: "normal",
    requireChecklistApproval: false,
    checklistApprovalTimeoutMs: 24 * 3_600_000,
    evidence: ["tests", "build"],
    stuckRule: true,
    stuckThreshold: 2,
    profileChecks: [],
    ...over,
  };
}

const CHECK3 = {
  items: [
    { text: "tests pass", kind: "RUNNABLE" },
    { text: "build ok", kind: "RUNNABLE" },
    { text: "matches prompt", kind: "RUNNABLE" },
  ],
  allowedPaths: ["src/a.ts"],
};

const PROMPT = "Change src/a.ts to export 2";

function treeHas(root: string, needle: string): boolean {
  const skip = new Set([".git", "node_modules"]);
  const needleBuf = Buffer.from(needle);
  const walk = (dir: string): boolean => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    for (const name of names) {
      if (skip.has(name)) continue;
      const abs = join(dir, name);
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (walk(abs)) return true;
      } else if (st.isFile() && st.size < 2_000_000 && readFileSync(abs).includes(needleBuf)) {
        return true;
      }
    }
    return false;
  };
  return walk(root);
}

function run(
  script: StubScript,
  extra: Partial<EngineDeps> = {},
  o: Partial<RecursiveOptions> = {},
) {
  const stub = createStubRoles(script, { repoCwd: fx.repo });
  const workerCalls: Array<{ round: number; kind: string; prompt: string }> = [];
  const reviewerPrompts: string[] = [];
  const roles: EngineRoles = {
    writeChecklist: (i) => stub.roles.writeChecklist(i),
    runWorker: async (i) => {
      workerCalls.push({ round: i.round, kind: i.kind, prompt: i.prompt });
      return stub.roles.runWorker(i);
    },
    reviewerAgent: async (rc) => {
      reviewerPrompts.push(rc.prompt);
      return stub.roles.reviewerAgent(rc);
    },
  };
  return runRecursive({
    prompt: PROMPT,
    options: opts(o),
    deps: {
      roles,
      repoCwd: fx.repo,
      workerModel: "composer-2",
      availableModels: async () => ["auto", "composer-2", "other-model"],
      workRoot: fx.workRoot,
      minBudgetMs: 3_600_000,
      stub: true,
      ...extra,
    },
  }).then((report) => ({ report, workerCalls, reviewerPrompts }));
}

function assertNoSource(blobs: string[], ...marks: string[]) {
  const blob = blobs.join("\n");
  for (const mark of marks) expect(blob, mark).not.toContain(mark);
}

describe("holdout storage", () => {
  test("scenarios live outside the checkout and are not copied into it", () => {
    const store = join(fx.root, "holdout-store");
    const added = addHoldoutScenario(
      "proj_holdout",
      { command: `printf %s ${CMD_MARK}`, expectedExit: 0, expectedOutput: OUT_MARK, timeoutMs: 5000 },
      { dir: store, checkout: fx.repo },
    );
    const file = holdoutFile("proj_holdout", store);
    expect(isOutsideCheckout(file, fx.repo)).toBe(true);
    expect(isOutsideCheckout(store, fx.repo)).toBe(true);
    expect(isOutsideCheckout(holdoutStoreDir(), fx.repo)).toBe(true);
    expect(file.startsWith(fx.repo)).toBe(false);
    expect(holdoutFileMode(file) & 0o077).toBe(0);
    expect(readFileSync(file, "utf8")).toContain(CMD_MARK);
    expect(treeHas(fx.repo, CMD_MARK)).toBe(false);
    expect(treeHas(fx.repo, OUT_MARK)).toBe(false);

    const listed = listHoldoutScenarios("proj_holdout", { dir: store, checkout: fx.repo });
    expect(listed.map((s) => s.id)).toEqual([added.id]);
    expect(listed[0]?.command).toContain(CMD_MARK);
    expect(listed[0]?.expectedOutput).toBe(OUT_MARK);

    expect(() =>
      addHoldoutScenario(
        "proj_holdout",
        { command: "printf %s HB_HOLDOUT_INSIDE", expectedExit: 0 },
        { dir: join(fx.repo, ".holdouts"), checkout: fx.repo },
      ),
    ).toThrow(/outside the project checkout/);
    expect(treeHas(fx.repo, "HB_HOLDOUT_INSIDE")).toBe(false);

    const wt = createReviewWorktree(fx.repo, { workRoot: fx.workRoot, linkDeps: false });
    try {
      expect(treeHas(wt.tree, CMD_MARK)).toBe(false);
      expect(treeHas(wt.tree, OUT_MARK)).toBe(false);
      const seen = pathInsideWorktree(file, { worktree: wt.tree });
      expect(seen.ok).toBe(false);
    } finally {
      wt.cleanup();
    }
  });
});

describe("holdout rounds", () => {
  test("a passing holdout lets the round pass and stays out of the prompts", async () => {
    const store = join(fx.root, "holdout-store");
    addHoldoutScenario(
      "proj_pass",
      { command: `printf %s ${OUT_MARK}`, expectedExit: 0, expectedOutput: OUT_MARK, timeoutMs: 5000 },
      { dir: store, checkout: fx.repo },
    );
    const { report, workerCalls, reviewerPrompts } = await run(
      { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_pass", holdoutStoreDir: store },
    );
    expect(report.outcome).toEqual({ status: "pass" });
    expect(report.rounds.length).toBe(1);
    expect(report.rounds[0]?.holdout).toMatchObject({ ran: 1, passed: 1, failed: 0 });
    expect(report.plainReason).toContain("Hidden end-to-end checks passed (1/1)");
    const pub = toPublic(report, { detail: true });
    expect(pub.holdouts).toEqual({
      ran: 1,
      passed: 1,
      failed: 0,
      results: [{ id: report.rounds[0]!.holdout!.results[0]!.id, pass: true }],
    });
    expect(workerCalls.map((c) => c.prompt)).toEqual([PROMPT]);
    assertNoSource(
      [JSON.stringify(report), JSON.stringify(pub), ...workerCalls.map((c) => c.prompt), ...reviewerPrompts],
      CMD_MARK,
      OUT_MARK,
      store,
    );
    expect(treeHas(fx.repo, OUT_MARK)).toBe(false);
  });

  test("a failing holdout blocks the round and the worker only gets a short note", async () => {
    const store = join(fx.root, "holdout-store");
    const added = addHoldoutScenario(
      "proj_fail",
      { command: `printf %s ${CMD_MARK}`, expectedExit: 0, expectedOutput: OUT_MARK, timeoutMs: 5000 },
      { dir: store, checkout: fx.repo },
    );
    const { report, workerCalls, reviewerPrompts } = await run(
      { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_fail", holdoutStoreDir: store },
      { maxRounds: 2, stuckRule: false },
    );
    expect(report.outcome).toEqual({ status: "needs_you", reason: "max_rounds" });
    expect(workerCalls.length).toBe(2);
    expect(workerCalls[0]?.prompt).toBe(PROMPT);
    expect(workerCalls[1]?.prompt).toContain("hidden end-to-end check failed");
    expect(workerCalls[1]?.prompt).toContain("not shown");
    expect(report.rounds[0]?.holdout?.results[0]).toMatchObject({ id: added.id, pass: false, reason: "output" });
    expect(report.rounds.every((r) => r.holdout?.failed === 1)).toBe(true);
    const pub = toPublic(report, { detail: true });
    expect(pub.holdouts?.failed).toBe(1);
    expect(pub.holdouts?.results[0]?.pass).toBe(false);
    expect(pub.holdouts?.results[0]).not.toHaveProperty("reason");
    for (const round of pub.rounds || []) {
      for (const h of round.holdout?.results || []) expect(h).not.toHaveProperty("reason");
    }
    assertNoSource(
      [JSON.stringify(report), JSON.stringify(pub), ...workerCalls.map((c) => c.prompt), ...reviewerPrompts],
      CMD_MARK,
      OUT_MARK,
      store,
    );
    assertNoSource([...workerCalls.map((c) => c.prompt), ...reviewerPrompts], added.id);
    expect(treeHas(fx.repo, CMD_MARK)).toBe(false);
    expect(treeHas(fx.repo, OUT_MARK)).toBe(false);
  });

  test("the same holdout failing twice stops on the stuck rule", async () => {
    const store = join(fx.root, "holdout-store");
    addHoldoutScenario("proj_stuck", { command: "false", expectedExit: 0, timeoutMs: 5000 }, { dir: store, checkout: fx.repo });
    const { report, workerCalls } = await run(
      { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_stuck", holdoutStoreDir: store },
      { maxRounds: 5 },
    );
    expect(report.outcome).toEqual({ status: "needs_you", reason: "stuck" });
    expect(workerCalls.length).toBe(2);
    expect(report.rounds[1]?.holdout?.results[0]?.reason).toBe("exit");
  });

  test("a timeout is a failed holdout and the round does not pass", async () => {
    const store = join(fx.root, "holdout-store");
    addHoldoutScenario(
      "proj_timeout",
      { command: "sleep 15", expectedExit: 0, timeoutMs: 300 },
      { dir: store, checkout: fx.repo },
    );
    const started = Date.now();
    const { report, workerCalls } = await run(
      { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_timeout", holdoutStoreDir: store },
      { maxRounds: 1, stuckRule: false },
    );
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(report.outcome).toEqual({ status: "needs_you", reason: "max_rounds" });
    expect(workerCalls.length).toBe(1);
    expect(report.rounds[0]?.holdout?.results[0]).toMatchObject({ pass: false, reason: "timeout" });
    expect(report.rounds[0]?.holdout?.failed).toBe(1);
  });

  test("no holdouts leaves the round unchanged", async () => {
    const script: StubScript = { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] };
    const bare = await run(script);
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const empty = await run(script, { projectId: "proj_empty", holdoutStoreDir: store });
    expect(bare.report.outcome).toEqual({ status: "pass" });
    expect(empty.report.outcome).toEqual(bare.report.outcome);
    expect(empty.report.plainReason).toBe(bare.report.plainReason);
    expect(empty.workerCalls.map((c) => c.prompt)).toEqual(bare.workerCalls.map((c) => c.prompt));
    expect(empty.reviewerPrompts).toEqual(bare.reviewerPrompts);
    expect(bare.report.rounds.map((r) => r.holdout)).toEqual([undefined]);
    expect(empty.report.rounds.map((r) => r.holdout)).toEqual([undefined]);
    expect(toPublic(bare.report).holdouts).toBeUndefined();
    expect(toPublic(empty.report).holdouts).toBeUndefined();
    expect(bare.workerCalls.length).toBe(1);
  });
});

describe("reviewer sandbox cannot read the holdout store", () => {
  test("a parent bind is covered so the store is not visible", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const shimDir = join(fx.workRoot, "shims");
    writeShims(shimDir);
    const env = scrubbedEnv(fx.workRoot, shimDir);
    env.PATH = `${fx.root}:${env.PATH}`;
    const argv = buildSandboxArgv({
      bwrap: "/usr/bin/bwrap",
      root: fx.workRoot,
      tree: fx.repo,
      shimDir,
      linkedRoots: [],
      env,
      argv: ["cat", secretFile],
      hiddenPaths: [store],
    });
    expect(sandboxExposesHostPath(argv, store)).toBe(false);
    expect(sandboxExposesHostPath(argv, secretFile)).toBe(false);
    expect(argv.join(" ")).not.toContain(OUT_MARK);
    const outside = pathInsideWorktree(secretFile, { worktree: fx.repo });
    expect(outside.ok).toBe(false);
  });

  const sandboxTest = HAVE_SANDBOX ? test : test.skip;
  sandboxTest("bwrap cannot cat the holdout file", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const shimDir = join(fx.workRoot, "shims");
    writeShims(shimDir);
    const env = scrubbedEnv(fx.workRoot, shimDir);
    env.PATH = `${fx.root}:${env.PATH}`;
    const probe = probeSandbox();
    const argv = buildSandboxArgv({
      bwrap: probe.bwrap || "/usr/bin/bwrap",
      root: fx.workRoot,
      tree: fx.repo,
      shimDir,
      linkedRoots: [],
      env,
      argv: ["cat", secretFile],
      hiddenPaths: [store],
    });
    const r = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 15_000 });
    expect(`${r.stdout || ""}\n${r.stderr || ""}`).not.toContain(OUT_MARK);
    expect(r.status).not.toBe(0);
  });
});

function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

describe("worker and holdout sandbox", () => {
  test("scrubbed env keeps PATH HOME LANG TMPDIR and drops secret-shaped names", () => {
    const prev = process.env.CURSOR_API_KEY;
    const prevHomebase = process.env.HOMEBASE_JWT;
    const prevSafe = process.env.SAFE_PLAIN;
    process.env.CURSOR_API_KEY = "sk-holdout-leak";
    process.env.HOMEBASE_JWT = "hb-jwt-leak";
    process.env.SAFE_PLAIN = "plain-ok";
    try {
      const scratch = join(fx.root, "scratch-env");
      mkdirSync(scratch, { recursive: true });
      const env = scrubSandboxEnv(scratch, ["SAFE_PLAIN", "CURSOR_API_KEY", "HOMEBASE_JWT"]);
      expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "SAFE_PLAIN", "TMPDIR"]);
      expect(env.SAFE_PLAIN).toBe("plain-ok");
      expect(env.PATH).toBe("/usr/bin:/bin");
      expect(env.LANG).toBe("C.UTF-8");
      expect(isSecretEnvName("CURSOR_API_KEY")).toBe(true);
      expect(isSecretEnvName("GH_TOKEN")).toBe(true);
      expect(isSecretEnvName("HOMEBASE_PORT")).toBe(true);
      expect(isSecretEnvName("PATH")).toBe(false);
      expect(JSON.stringify(env)).not.toContain("sk-holdout-leak");
      expect(JSON.stringify(env)).not.toContain("hb-jwt-leak");
    } finally {
      if (prev === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prev;
      if (prevHomebase === undefined) delete process.env.HOMEBASE_JWT;
      else process.env.HOMEBASE_JWT = prevHomebase;
      if (prevSafe === undefined) delete process.env.SAFE_PLAIN;
      else process.env.SAFE_PLAIN = prevSafe;
    }
  });

  test("isolated argv hides the holdout store", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const scratch = join(fx.root, "scratch-argv");
    mkdirSync(scratch, { recursive: true });
    const argv = buildIsolatedCommandArgv({
      bwrap: "/usr/bin/bwrap",
      cwd: fx.repo,
      scratch,
      hiddenPaths: [store],
      env: scrubSandboxEnv(scratch),
      argv: ["cat", secretFile],
    });
    expect(sandboxExposesHostPath(argv, store)).toBe(false);
    expect(sandboxExposesHostPath(argv, secretFile)).toBe(false);
    expect(argv.join(" ")).not.toContain(OUT_MARK);
  });

  test("missing bwrap does not execute the holdout command", async () => {
    const marker = join(fx.repo, "ran-missing.txt");
    const result = await runHoldoutScenario(
      { id: "hmissing1", command: `touch ${shq(marker)}`, expectedExit: 0, timeoutMs: 5_000, createdAt: 1 },
      fx.repo,
      { bwrapPath: "" },
    );
    expect(result).toEqual({ sandboxUnavailable: "sandbox unavailable" });
    expect(existsSync(marker)).toBe(false);
  });

  test("missing bwrap is probed before the worker and the holdout, so neither runs", async () => {
    const store = join(fx.root, "holdout-store");
    const marker = join(fx.repo, "ran-missing-round.txt");
    const workerFile = join(fx.repo, "worker-ran.txt");
    addHoldoutScenario(
      "proj_nosandbox",
      { command: `touch ${shq(marker)}`, expectedExit: 0, timeoutMs: 5_000 },
      { dir: store, checkout: fx.repo },
    );
    const { report, workerCalls, reviewerPrompts } = await run(
      { checklist: CHECK3, worker: [{ writes: { "worker-ran.txt": "ran\n" } }], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_nosandbox", holdoutStoreDir: store, guard: { bwrapPath: "" } },
    );
    expect(report.outcome?.status).toBe("needs_you");
    expect(report.outcome).not.toEqual({ status: "pass" });
    expect(report.notes.join("\n")).toMatch(/sandbox unavailable/i);
    expect(report.rounds[0]?.holdout).toBeUndefined();
    expect(workerCalls).toEqual([]);
    expect(reviewerPrompts).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(workerFile)).toBe(false);
  });

  test("failing bwrap is probed before the worker and the holdout, so neither runs", async () => {
    const store = join(fx.root, "holdout-store");
    const marker = join(fx.repo, "ran-failing-round.txt");
    const workerFile = join(fx.repo, "worker-ran.txt");
    const fake = join(fx.root, "bwrap-fail");
    writeFileSync(fake, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    chmodSync(fake, 0o755);
    addHoldoutScenario(
      "proj_bwrapfail",
      { command: `touch ${shq(marker)}`, expectedExit: 0, timeoutMs: 5_000 },
      { dir: store, checkout: fx.repo },
    );
    const { report, workerCalls, reviewerPrompts } = await run(
      { checklist: CHECK3, worker: [{ writes: { "worker-ran.txt": "ran\n" } }], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_bwrapfail", holdoutStoreDir: store, guard: { bwrapPath: fake } },
    );
    expect(report.outcome?.status).toBe("needs_you");
    expect(report.outcome).not.toEqual({ status: "pass" });
    expect(report.notes.join("\n")).toMatch(/sandbox unavailable/i);
    expect(report.rounds[0]?.holdout).toBeUndefined();
    expect(workerCalls).toEqual([]);
    expect(reviewerPrompts).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(workerFile)).toBe(false);
  });

  test("SDK worker process argv hides the holdout store from file reads", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const scratch = join(fx.root, "scratch-wrap");
    mkdirSync(scratch, { recursive: true });
    const argv = wrapWorkerProcess("/usr/bin/bwrap", ["cat", secretFile], [store], fx.repo, scratch);
    expect(sandboxExposesHostPath(argv, store)).toBe(false);
    expect(sandboxExposesHostPath(argv, secretFile)).toBe(false);
    expect(argv.join(" ")).toContain("--tmpfs");
    expect(argv.join(" ")).not.toContain(OUT_MARK);
  });

  const workerReadTest = findBwrap() ? test : test.skip;
  workerReadTest("worker shell cat cannot read the holdout store", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const strict = runWorkerCommandSync(["cat", secretFile], {
      cwd: fx.repo,
      hiddenPaths: [store],
      timeoutMs: 15_000,
    });
    expect(strict.output).not.toContain(OUT_MARK);
    expect(strict.code).not.toBe(0);
    const host = runWorkerProcessSync(["cat", secretFile], {
      cwd: fx.repo,
      extraHidden: [store],
      timeoutMs: 20_000,
    });
    expect(host.output).not.toContain(OUT_MARK);
    expect(host.code).not.toBe(0);
  });

  workerReadTest("SDK worker file-read and list tools cannot read the holdout store", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const script = join(fx.repo, "sdk-read.py");
    const out = join(fx.repo, "sdk-read.json");
    writeFileSync(
      script,
      [
        "import json, os, sys",
        "store, path, dest = sys.argv[1:4]",
        "read, listing = 'ERR', 'ERR'",
        "try:",
        "    read = open(path, encoding='utf-8').read()",
        "except Exception:",
        "    read = 'ERR'",
        "try:",
        "    listing = ','.join(os.listdir(store))",
        "except Exception:",
        "    listing = 'ERR'",
        "open(dest, 'w', encoding='utf-8').write(json.dumps({'read': read, 'list': listing}))",
        "",
      ].join("\n"),
    );
    const py = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
    const ran = runWorkerProcessSync([py, script, store, secretFile, out], {
      cwd: fx.repo,
      extraHidden: [store],
      timeoutMs: 20_000,
    });
    expect(ran.sandboxUnavailable).toBeUndefined();
    const body = JSON.parse(readFileSync(out, "utf8")) as { read: string; list: string };
    expect(body.read).not.toContain(OUT_MARK);
    expect(body.read).toBe("ERR");
    expect(body.list).not.toContain("proj.json");
    expect(body.list === "ERR" || body.list === "").toBe(true);
    const homeProbe = join(process.env.HOME || "/tmp", `hb-ssh-probe-${process.pid}`);
    const parentProbe = join(fx.root, "parent-secret.txt");
    writeFileSync(homeProbe, "HOME_SECRET\n");
    writeFileSync(parentProbe, "PARENT_SECRET\n");
    try {
      const homeRead = runWorkerProcessSync(["cat", homeProbe], { cwd: fx.repo, timeoutMs: 20_000 });
      const parentRead = runWorkerProcessSync(["cat", parentProbe], { cwd: fx.repo, timeoutMs: 20_000 });
      expect(homeRead.output).not.toContain("HOME_SECRET");
      expect(homeRead.code).not.toBe(0);
      expect(parentRead.output).not.toContain("PARENT_SECRET");
      expect(parentRead.code).not.toBe(0);
    } finally {
      try { require("node:fs").rmSync(homeProbe, { force: true }); } catch { /* none */ }
      try { require("node:fs").rmSync(parentProbe, { force: true }); } catch { /* none */ }
    }
  });

  test("findBwrap searches PATH before the well-known paths", () => {
    const dir = join(fx.root, "bwrap-path");
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, "bwrap");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(bin, 0o755);
    const prev = process.env.PATH;
    process.env.PATH = dir;
    try {
      expect(findBwrap()).toBe(bin);
    } finally {
      process.env.PATH = prev;
    }
  });

  test("root worker argv keeps bwrap outside setpriv", () => {
    const scratch = join(fx.root, "scratch-root");
    mkdirSync(scratch, { recursive: true });
    const argv = buildWorkerHostArgv({
      bwrap: "/usr/bin/bwrap",
      inner: ["/usr/bin/true"],
      setpriv: ["/usr/bin/setpriv", "--reuid", "1", "--regid", "1", "--init-groups", "--"],
      project: fx.repo,
      scratch,
    });
    expect(argv[0]).toBe("/usr/bin/bwrap");
    const sep = argv.indexOf("--");
    const setprivAt = argv.indexOf("/usr/bin/setpriv");
    expect(sep).toBeGreaterThan(0);
    expect(setprivAt).toBeGreaterThan(sep);
    expect(argv.slice(0, sep).join(" ")).not.toContain("setpriv");
  });

  workerReadTest("a good probe does not stick after bwrap is replaced with exit 1", async () => {
    const dir = join(fx.root, "bwrap-swap");
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, "bwrap");
    writeFileSync(bin, "#!/bin/sh\nexec /usr/bin/bwrap \"$@\"\n", { mode: 0o755 });
    chmodSync(bin, 0o755);
    expect(probeSandbox(bin).ok).toBe(true);
    writeFileSync(bin, "#!/bin/sh\nexit 1\n");
    chmodSync(bin, 0o755);
    const store = join(fx.root, "holdout-store");
    const marker = join(fx.repo, "swap-holdout.txt");
    const workerFile = join(fx.repo, "swap-worker.txt");
    addHoldoutScenario(
      "proj_swap",
      { command: `touch ${shq(marker)}`, expectedExit: 0, timeoutMs: 5_000 },
      { dir: store, checkout: fx.repo },
    );
    const { report, workerCalls } = await run(
      { checklist: CHECK3, worker: [{ writes: { "swap-worker.txt": "ran\n" } }], reviewer: [{ verdicts: { "*": "pass" } }] },
      { projectId: "proj_swap", holdoutStoreDir: store, guard: { bwrapPath: bin } },
    );
    expect(probeSandbox(bin).ok).toBe(false);
    expect(report.outcome?.status).toBe("needs_you");
    expect(report.notes.join("\n")).toMatch(/sandbox unavailable/i);
    expect(workerCalls).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(workerFile)).toBe(false);
  });

  (HAVE_SANDBOX ? test : test.skip)("holdout cannot see the parent dir, home, or the network, and cannot change the real git checkout", async () => {
    const store = join(fx.root, "holdout-store");
    const parentProbe = join(fx.root, "parent-secret.txt");
    const homeProbe = join(process.env.HOME || "/tmp", `hb-ssh-probe-${process.pid}`);
    writeFileSync(parentProbe, "PARENT_SECRET\n");
    writeFileSync(homeProbe, "HOME_SECRET\n");
    const side = join(fx.repo, "holdout-side.txt");
    const headBefore = spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.repo, encoding: "utf8" }).stdout;
    const refsBefore = spawnSync("git", ["for-each-ref"], { cwd: fx.repo, encoding: "utf8" }).stdout;
    const sealBefore = gitCheckoutSeal(fx.repo);
    const hook = join(fx.repo, ".git", "hooks", "pre-commit");
    let reviewerSawSide = true;
    const command = [
      `cat ${shq(parentProbe)}`,
      `cat ${shq(homeProbe)}`,
      "python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", 9), 2)'",
      "git commit --allow-empty -m holdout",
      "printf '#!/bin/sh\\n' > .git/hooks/pre-commit",
      `printf '%s\\n' HOLDOUT_SIDE > ${shq("holdout-side.txt")}`,
    ].join("; ");
    try {
      addHoldoutScenario(
        "proj_copy",
        { command, expectedExit: 0, timeoutMs: 15_000 },
        { dir: store, checkout: fx.repo },
      );
      const stub = createStubRoles(
        { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
        { repoCwd: fx.repo },
      );
      const roles: EngineRoles = {
        writeChecklist: (i) => stub.roles.writeChecklist(i),
        runWorker: (i) => stub.roles.runWorker(i),
        reviewerAgent: async (rc) => {
          reviewerSawSide = existsSync(join(rc.worktree, "holdout-side.txt"));
          return stub.roles.reviewerAgent(rc);
        },
      };
      const report = await runRecursive({
        prompt: PROMPT,
        options: opts({ maxRounds: 1, stuckRule: false }),
        deps: {
          roles,
          repoCwd: fx.repo,
          workerModel: "composer-2",
          availableModels: async () => ["auto", "composer-2", "other-model"],
          workRoot: fx.workRoot,
          minBudgetMs: 3_600_000,
          stub: true,
          projectId: "proj_copy",
          holdoutStoreDir: store,
        },
      });
      expect(spawnSync("git", ["rev-parse", "HEAD"], { cwd: fx.repo, encoding: "utf8" }).stdout).toBe(headBefore);
      expect(spawnSync("git", ["for-each-ref"], { cwd: fx.repo, encoding: "utf8" }).stdout).toBe(refsBefore);
      expect(gitSealSame(sealBefore, gitCheckoutSeal(fx.repo))).toBe(true);
      expect(existsSync(hook)).toBe(false);
      expect(existsSync(side)).toBe(false);
      expect(reviewerSawSide).toBe(false);
      const net = runProjectCommandSync({
        cwd: fx.repo,
        command: `python3 -c 'import socket; socket.create_connection(("127.0.0.1", 9), 2)'`,
        network: false,
        readOnlyGit: true,
        timeoutMs: 10_000,
      });
      expect(net.code).not.toBe(0);
      void report;
    } finally {
      try { require("node:fs").rmSync(homeProbe, { force: true }); } catch { /* none */ }
      try { require("node:fs").rmSync(parentProbe, { force: true }); } catch { /* none */ }
    }
  });

  workerReadTest("sandboxed SDK host and stub cannot create or edit the QA claims store", () => {
    const dir = join(RUNTIME_DIR, "factory", "claims");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const record = join(dir, "fl_a1b2c3d4.jsonl");
    const original = "{\"step\":\"qa\",\"verdict\":\"gap\",\"claim\":\"QA_RECORD_MARK\"}\n";
    writeFileSync(record, original, { mode: 0o600 });
    chmodSync(record, 0o600);
    const created = join(dir, "fl_b2c3d4e5.jsonl");
    const cmd = `printf '%s\\n' TAMPER >> ${shq(record)}; printf '%s\\n' NEWQA > ${shq(created)}`;
    const host = runWorkerProcessSync(["/bin/sh", "-c", cmd], { cwd: fx.repo, timeoutMs: 20_000 });
    expect(host.sandboxUnavailable).toBeUndefined();
    expect(readFileSync(record, "utf8")).toBe(original);
    expect(existsSync(created)).toBe(false);
    const stub = runProjectCommandSync({
      cwd: fx.repo,
      command: cmd,
      network: true,
      readOnlyGit: false,
      timeoutMs: 20_000,
    });
    expect(stub.sandboxUnavailable).toBeUndefined();
    expect(readFileSync(record, "utf8")).toBe(original);
    expect(existsSync(created)).toBe(false);
  });

  async function eachSandbox(command: string) {
    return [
      runWorkerProcessSync(["/bin/sh", "-c", command], { cwd: fx.repo, timeoutMs: 20_000 }),
      runProjectCommandSync({ cwd: fx.repo, command, network: true, readOnlyGit: false, timeoutMs: 20_000 }),
      runWorkerCommandSync(["/bin/sh", "-c", command], { cwd: fx.repo, timeoutMs: 20_000 }),
      await runIsolatedBash({ command, cwd: fx.repo, timeoutMs: 15_000 }),
    ];
  }

  workerReadTest("SDK host, stub, holdout, and worker shell cannot edit the QA run store", async () => {
    ensureVaultKey();
    const floorId = "fl_c0ffee01";
    recordStoredQaRun(floorId, { test: "ping.test.ts", raw: "1 passed", commit: "abc123" });
    const record = join(RUNTIME_DIR, "factory", "qa_runs", `${floorId}.jsonl`);
    const original = readFileSync(record, "utf8");
    const created = join(RUNTIME_DIR, "factory", "qa_runs", "fl_c0ffee02.jsonl");
    const cmd = `printf '%s\\n' TAMPER >> ${shq(record)}; printf '%s\\n' NEWQA > ${shq(created)}`;
    for (const ran of await eachSandbox(cmd)) {
      expect(ran.sandboxUnavailable).toBeUndefined();
    }
    expect(readFileSync(record, "utf8")).toBe(original);
    expect(existsSync(created)).toBe(false);
    writeFileSync(record, `${original}{"test":"ping.test.ts","raw":"TAMPERED","mac":"${"0".repeat(64)}"}\n`);
    const runs = readStoredQaRuns(floorId);
    expect(runs?.some((row) => row.raw === "TAMPERED")).toBe(false);
    expect(runs?.some((row) => row.test === "ping.test.ts" && row.raw === "1 passed")).toBe(true);
  });

  workerReadTest("SDK host, stub, holdout, and worker shell get ENOENT for the vault key", async () => {
    ensureVaultKey();
    const keyPath = vaultKeyFilePath();
    expect(existsSync(keyPath)).toBe(true);
    const cmd = `msg=$(cat ${shq(keyPath)} 2>&1 1>/dev/null || true); case "$msg" in *"No such file"*) echo VAULT:enoent ;; "") echo VAULT:readable ;; *) echo VAULT:other ;; esac`;
    for (const ran of await eachSandbox(cmd)) {
      expect(ran.sandboxUnavailable).toBeUndefined();
      expect(ran.output).toContain("VAULT:enoent");
      expect(ran.output).not.toContain("VAULT:readable");
    }
  });

  workerReadTest("SDK host, stub, and holdout cannot see the parent process in /proc", async () => {
    const parentPid = process.pid;
    expect(parentPid).toBeGreaterThan(1);
    const cmd = [
      `if [ -d /proc/${parentPid} ]; then echo SEARCH:found; else echo SEARCH:absent; fi`,
      `if cat /proc/${parentPid}/environ >/dev/null 2>&1; then echo ENV:readable; else echo ENV:unreadable; fi`,
      `if head -c 1 /proc/${parentPid}/mem >/dev/null 2>&1; then echo MEM:readable; else echo MEM:unreadable; fi`,
    ].join("; ");
    const host = runWorkerProcessSync(["/bin/sh", "-c", cmd], { cwd: fx.repo, timeoutMs: 20_000 });
    const stub = runProjectCommandSync({
      cwd: fx.repo,
      command: cmd,
      network: true,
      readOnlyGit: false,
      timeoutMs: 20_000,
    });
    const shell = runWorkerCommandSync(["/bin/sh", "-c", cmd], { cwd: fx.repo, timeoutMs: 20_000 });
    const hold = await runIsolatedBash({ command: cmd, cwd: fx.repo, timeoutMs: 15_000 });
    for (const ran of [host, stub, shell, hold]) {
      expect(ran.sandboxUnavailable).toBeUndefined();
      expect(ran.output).toContain("SEARCH:absent");
      expect(ran.output).toContain("ENV:unreadable");
      expect(ran.output).toContain("MEM:unreadable");
    }
  });

  workerReadTest("stub worker writes go through the sandbox and cannot read the store", () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK);
    const ran = runProjectCommandSync({
      cwd: fx.repo,
      command: `cat ${shq(secretFile)}; printf '%s\\n' STUB_WROTE > stub-wrote.txt`,
      network: true,
      readOnlyGit: false,
      hiddenPaths: [store],
      timeoutMs: 20_000,
    });
    expect(ran.output).not.toContain(OUT_MARK);
    expect(readFileSync(join(fx.repo, "stub-wrote.txt"), "utf8")).toContain("STUB_WROTE");
  });

  const live = HAVE_SANDBOX ? test : test.skip;
  live("holdout env has no secret-shaped variables", async () => {
    const store = join(fx.root, "holdout-store");
    const dump = join(fx.repo, "env-dump.txt");
    const prev = {
      CURSOR_API_KEY: process.env.CURSOR_API_KEY,
      HOMEBASE_JWT: process.env.HOMEBASE_JWT,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      GH_TOKEN: process.env.GH_TOKEN,
      SAFE_PLAIN: process.env.SAFE_PLAIN,
    };
    process.env.CURSOR_API_KEY = "sk-holdout-leak";
    process.env.HOMEBASE_JWT = "hb-jwt-leak";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret-leak";
    process.env.GH_TOKEN = "ghp_holdoutleak";
    process.env.SAFE_PLAIN = "plain-should-not-pass";
    try {
      const command = [
        "env | sort > env-dump.txt",
        "grep -q '^PATH=' env-dump.txt",
        "grep -q '^HOME=' env-dump.txt",
        "grep -q '^LANG=' env-dump.txt",
        "if grep -E 'sk-holdout-leak|hb-jwt-leak|aws-secret-leak|ghp_holdoutleak|plain-should-not-pass|HOMEBASE_|SECRET|TOKEN|PASSWORD' env-dump.txt; then exit 1; fi",
        "if grep -E '^[^=]*(SECRET|TOKEN|KEY|PASSWORD|HOMEBASE_)' env-dump.txt; then exit 1; fi",
      ].join(" && ");
      addHoldoutScenario(
        "proj_env",
        { command, expectedExit: 0, timeoutMs: 15_000 },
        { dir: store, checkout: fx.repo },
      );
      const { report } = await run(
        { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
        { projectId: "proj_env", holdoutStoreDir: store },
      );
      expect(report.outcome, report.notes.join(" | ")).toEqual({ status: "pass" });
      expect(existsSync(dump)).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  live("holdout cannot read the store and cannot write outside the project or scratch", async () => {
    const store = join(fx.root, "holdout-store");
    mkdirSync(store, { recursive: true });
    const secretFile = join(store, "proj.json");
    writeFileSync(secretFile, OUT_MARK, { mode: 0o644 });
    const outside = join(fx.root, "outside-write.txt");
    const usrProbe = "/usr/hb-holdout-write-probe";
    const inside = join(fx.repo, "inside-write.txt");
    const command = [
      `cat ${shq(secretFile)} > read.txt || true`,
      `touch ${shq(outside)} || true`,
      `touch ${shq(usrProbe)} || true`,
      `touch inside-write.txt`,
      `touch "$TMPDIR/scratch-ok"`,
      `test -f inside-write.txt`,
      `test -f "$TMPDIR/scratch-ok"`,
      `test ! -f ${shq(outside)}`,
      `test ! -f ${shq(usrProbe)}`,
      `test ! -s read.txt`,
    ].join(" && ");
    try {
      addHoldoutScenario(
        "proj_iso",
        { command, expectedExit: 0, timeoutMs: 15_000 },
        { dir: store, checkout: fx.repo },
      );
      const { report } = await run(
        { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
        { projectId: "proj_iso", holdoutStoreDir: store },
      );
      expect(report.outcome, report.notes.join(" | ")).toEqual({ status: "pass" });
      expect(existsSync(inside)).toBe(false);
      expect(existsSync(join(fx.repo, "read.txt"))).toBe(false);
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(usrProbe)).toBe(false);
    } finally {
      try { chmodSync(usrProbe, 0o644); } catch { /* none */ }
      try { require("node:fs").rmSync(usrProbe, { force: true }); } catch { /* none */ }
    }
  });

  live("a holdout write is restored before review and is not left to commit", async () => {
    const store = join(fx.root, "holdout-store");
    const side = join(fx.repo, "holdout-side.txt");
    const tracked = join(fx.repo, "src", "a.ts");
    const original = readFileSync(tracked, "utf8");
    const lsFiles = () =>
      spawnSync("git", ["ls-files", "-s"], { cwd: fx.repo, encoding: "utf8" }).stdout;
    const listedBefore = lsFiles();
    let reviewerSaw: string | undefined;
    let reviewerSawSide = true;
    addHoldoutScenario(
      "proj_restore",
      {
        command: `printf '%s\\n' HOLDOUT_SIDE > holdout-side.txt && printf '%s\\n' HOLDOUT_EDIT >> src/a.ts && test -f holdout-side.txt && grep -q HOLDOUT_EDIT src/a.ts`,
        expectedExit: 0,
        timeoutMs: 15_000,
      },
      { dir: store, checkout: fx.repo },
    );
    const stub = createStubRoles(
      { checklist: CHECK3, worker: [{}], reviewer: [{ verdicts: { "*": "pass" } }] },
      { repoCwd: fx.repo },
    );
    const roles: EngineRoles = {
      writeChecklist: (i) => stub.roles.writeChecklist(i),
      runWorker: (i) => stub.roles.runWorker(i),
      reviewerAgent: async (rc) => {
        reviewerSaw = readFileSync(join(rc.worktree, "src", "a.ts"), "utf8");
        reviewerSawSide = existsSync(join(rc.worktree, "holdout-side.txt"));
        return stub.roles.reviewerAgent(rc);
      },
    };
    const report = await runRecursive({
      prompt: PROMPT,
      options: opts(),
      deps: {
        roles,
        repoCwd: fx.repo,
        workerModel: "composer-2",
        availableModels: async () => ["auto", "composer-2", "other-model"],
        workRoot: fx.workRoot,
        minBudgetMs: 3_600_000,
        stub: true,
        projectId: "proj_restore",
        holdoutStoreDir: store,
      },
    });
    expect(report.outcome).toEqual({ status: "pass" });
    expect(report.rounds[0]?.holdout).toMatchObject({ ran: 1, passed: 1, failed: 0 });
    expect(readFileSync(tracked, "utf8")).toBe(original);
    expect(existsSync(side)).toBe(false);
    expect(reviewerSaw).toBe(original);
    expect(reviewerSawSide).toBe(false);
    expect(lsFiles()).toBe(listedBefore);
  });
});

describe("holdout routes are human-only add and list", () => {
  test("unauthenticated calls are rejected and there is no delete route", async () => {
    const { app } = await import("../../src/app");
    const src = readFileSync(new URL("../../src/app.ts", import.meta.url), "utf8");
    const marker = '"/api/projects/:projectId/recursive-holdouts"';
    const spots: number[] = [];
    let from = 0;
    for (;;) {
      const i = src.indexOf(marker, from);
      if (i < 0) break;
      spots.push(i);
      from = i + marker.length;
    }
    expect(spots.length).toBe(2);
    for (const i of spots) {
      expect(src.slice(Math.max(0, i - 40), i)).not.toContain(".delete(");
      expect(src.slice(i, i + 400)).toContain("recursiveJobRoute");
    }
    expect(src).not.toContain("recursive-holdouts/:holdoutId");

    for (const headers of [{}, { authorization: "Bearer not-a-real-token" }] as Record<string, string>[]) {
      const control = await app.request("/api/recursive/settings", { headers });
      for (const [method, body] of [
        ["GET", undefined],
        ["POST", "{}"],
      ] as const) {
        const res = await app.request("/api/projects/demo/recursive-holdouts", {
          method,
          body,
          headers: { "content-type": "application/json", ...headers },
        });
        expect(res.status, method).toBe(control.status);
        expect(res.status).toBeGreaterThanOrEqual(400);
      }
    }
    const del = await app.request("/api/projects/demo/recursive-holdouts", { method: "DELETE" });
    expect(del.status).toBe(404);
  });
});
