/**
 * One Floor run from idea through build, test, code quality, and proving,
 * plus job error, timeout, and a restart that does not touch git.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  _setAgentFactoryForTests,
  botFirstTokenTimeoutMessage,
  createChat,
  getLastCursorRunError,
  getWorkspace,
  startCursorRun,
} from "../../src/cursor";
import {
  _forgetInMemoryJobsForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  getCursorJob,
  recoverInterruptedCallbacks,
  startCursorJob,
} from "../../src/cursor_jobs";
import { addFactoryBot } from "../../src/factory/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { registerItems, verifyItem, _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";
import {
  _resetPhase5ForTests,
  startFinalProving,
} from "../../src/factory_proving";

const actor = { type: "human" as const, id: "dan" };
const human = () => verifiedHumanFromSession({ sub: "dan" });
const dirs: string[] = [];
const savedPath = process.env.PATH;
const savedFirst = process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;

beforeEach(() => {
  _resetCursorJobsForTests();
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetProgressForTests();
  _resetPhase5ForTests();
  _setFactoryInstanceForTests(false);
  process.env.CURSOR_API_KEY = "test-key-not-sent";
  process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "0";
});

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  _setFactoryInstanceForTests(null);
  process.env.PATH = savedPath;
  if (savedFirst === undefined) delete process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
  else process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = savedFirst;
  delete process.env.CURSOR_API_KEY;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-rel-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

function gitleaksClean(): void {
  const dir = mkdtempSync(join(tmpdir(), "hb-gl-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "gitleaks"),
    "#!/bin/sh\nreport=\nsource=\nprev=\nfor a in \"$@\"; do\n  if [ \"$prev\" = \"--report-path\" ]; then report=\"$a\"; fi\n  if [ \"$prev\" = \"--source\" ]; then source=\"$a\"; fi\n  prev=\"$a\"\ndone\nif [ -n \"$report\" ]; then printf '%s' '[]' > \"$report\"; fi\nexit 0\n",
    { mode: 0o755 },
  );
  chmodSync(join(dir, "gitleaks"), 0o755);
  process.env.PATH = `${dir}:${savedPath || ""}`;
}

function wire(projectId: string, repo: string, waitResult: Record<string, unknown> | "hang"): void {
  _setAgentFactoryForTests(async () => ({
    agent: {
      agentId: "agent-rel",
      send: async () => ({
        id: "run-rel",
        stream: async function* () {},
        wait: async () => {
          if (waitResult === "hang") return new Promise(() => undefined);
          return waitResult;
        },
        cancel: async () => undefined,
      }),
    },
  }));
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === projectId ? { path: repo } : undefined),
    createChat: createChat as never,
    workspace: getWorkspace as never,
    runner: startCursorRun,
    validateModel: async () => {},
    lastRunError: getLastCursorRunError,
    modelIds: async () => [],
  });
}

describe("factory reliability", () => {
  test("idea, build, test, code quality, and proving", async () => {
    const repo = initRepo();
    gitleaksClean();
    const floor = createFloor({
      name: "Reliability floor",
      idea: "A small notes app with one list",
      createdBy: actor,
    });
    expect(floor.idea).toContain("notes");
    const who = human();
    const build = registerItems({
      floorId: floor.id,
      stage: "build",
      actor: who,
      items: [{ id: "build-1", label: "list screen", weight: 1 }],
    });
    verifyItem({
      floorId: floor.id,
      itemId: build[0]!.id,
      actor: who,
      evidence: [{ type: "run", ref: "logs/build.txt" }],
    });
    const qa = registerItems({
      floorId: floor.id,
      stage: "qa",
      actor: who,
      items: [{ id: "qa-1", label: "list test", weight: 1 }],
    });
    verifyItem({
      floorId: floor.id,
      itemId: qa[0]!.id,
      actor: who,
      evidence: [{ type: "log", ref: "logs/qa.txt" }],
    });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    wire(bot.projectId, repo, {
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      model: { id: "composer-2.5" },
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Add the list screen and its test",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(job.status).toBe("done");
    expect(job.codeQuality?.ok).toBe(true);
    const proved = applySettingsPatch(floor.id, { finalProvingEnabled: true }, { actor });
    expect(proved.settings.finalProvingEnabled).toBe(true);
    const run = startFinalProving({
      floorId: floor.id,
      actor,
      floorDone: true,
      personas: [{ id: "p1", label: "test-buyer" }],
      journeys: [
        { id: "j1", name: "Open list", criterionIds: ["c1"], screenIds: ["list"] },
      ],
      criteria: [{ id: "c1", evidence: [{ kind: "log", ref: "logs/c1.txt" }] }],
      screens: [{ screenId: "list", similarity: 1, differences: [] }],
      accessibility: { recorded: true, ref: "logs/a11y.txt" },
      speed: [{ name: "list", targetMs: 1000, observedMs: 200 }],
      crashes: { recorded: true, count: 0 },
      flows: {
        signup: { recorded: true, ref: "logs/signup.txt" },
        payment: { mode: "test", recorded: true, ref: "logs/pay.txt" },
        notification: { recorded: true, ref: "logs/note.txt" },
      },
      openBugs: [],
    });
    expect(run.floorId).toBe(floor.id);
    expect(["passed", "gaps", "needs_you"]).toContain(run.status);
  });

  test("a job error and a timeout leave git unchanged", async () => {
    const repo = initRepo();
    gitleaksClean();
    const floor = createFloor({ name: "Fail floor", idea: "fail clean", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
    const porcelain = () => execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    const before = porcelain();
    wire(bot.projectId, repo, { status: "error", error: { message: "cursor-agent exited 1" }, result: "" });
    const failed = await startCursorJob({
      projectId: bot.projectId,
      prompt: "This run fails",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(failed.status).toBe("error");
    expect(porcelain()).toBe(before);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })).toBe(head);

    _resetCursorJobsForTests();
    process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "200";
    wire(bot.projectId, repo, "hang");
    const timed = await startCursorJob({
      projectId: bot.projectId,
      prompt: "This run times out",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(timed.status).toBe("timeout");
    expect(timed.error).toStartWith(
      `Timeout (bot first-token timer, limit 200ms): ${botFirstTokenTimeoutMessage(200)}`,
    );
    expect(timed.error).toMatch(/\[ref hb-[0-9a-f]{6}\]$/);
    expect(porcelain()).toBe(before);
    expect(execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" })).toBe("");
    // Two real jobs: about 4.6 s alone, so the 5 s default fails under load.
  }, 30_000);

  test("a restart mid-job marks the job interrupted and does not change git", async () => {
    const repo = initRepo();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
    const branches = execFileSync("git", ["branch"], { cwd: repo, encoding: "utf8" });
    const gate: { stop: (() => void) | null } = { stop: null };
    const tabs = new Map<string, { id: string; running: boolean; messages: Array<{ role: string; text: string }> }>();
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: () => ({ path: repo }),
      createChat: () => {
        const tab = { id: "chat-restart", running: false, messages: [] as Array<{ role: string; text: string }> };
        tabs.set(tab.id, tab);
        return tab as never;
      },
      workspace: () => ({ tabs: [...tabs.values()] }) as never,
      runner: async (_pid, opts) => {
        const tab = tabs.get(opts.chatId);
        if (!tab) throw new Error("missing chat");
        tab.running = true;
        opts.onStarted?.();
        await new Promise<void>((resolve) => {
          gate.stop = () => {
            tab.running = false;
            resolve();
          };
        });
      },
      validateModel: async () => {},
      lastRunError: () => undefined,
      modelIds: async () => [],
    });
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Still working. Do not commit or push.",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("running");
    const stats = await recoverInterruptedCallbacks();
    expect(stats.interrupted).toBeGreaterThan(0);
    expect(getCursorJob(job.id)?.status).toBe("interrupted");
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" })).toBe(head);
    expect(execFileSync("git", ["branch"], { cwd: repo, encoding: "utf8" })).toBe(branches);
    expect(execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" })).toBe("");
    _forgetInMemoryJobsForTests();
    await recoverInterruptedCallbacks();
    expect(getCursorJob(job.id)?.status).toBe("interrupted");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");
    gate.stop?.();
  });
});
