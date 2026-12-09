/**
 * Hidden holdout scenarios: stored outside the checkout, hidden from the worker
 * prompt and the reviewer sandbox, and able to fail a round.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRecursive, type EngineDeps, type EngineRoles } from "../../src/recursive/engine";
import {
  buildSandboxArgv,
  createReviewWorktree,
  pathInsideWorktree,
  probeSandbox,
  sandboxExposesHostPath,
  scrubbedEnv,
  writeShims,
} from "../../src/recursive/guard";
import {
  addHoldoutScenario,
  holdoutFile,
  holdoutFileMode,
  holdoutStoreDir,
  isOutsideCheckout,
  listHoldoutScenarios,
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
