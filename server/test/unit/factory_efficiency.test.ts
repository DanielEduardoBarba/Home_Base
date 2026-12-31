/**
 * Factory efficiency and code quality through startCursorJob.
 * The SDK wait() result and the gitleaks binary are stubbed. Everything else
 * is the production path: runner, finishIdleJob, job status, Floor GET.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  _setAgentFactoryForTests,
  createChat,
  getLastCursorRunError,
  getWorkspace,
  purgeProjectWorkspace,
  startCursorRun,
} from "../../src/cursor";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  _setRecursiveSettingsForTests,
  getCursorJob,
  startCursorJob,
} from "../../src/cursor_jobs";
import { addFactoryBot } from "../../src/factory/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { applySettingsPatch } from "../../src/factory/settings";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { buildHomebaseTools } from "../../src/homebase_tools";
import { loadRecursiveSettings } from "../../src/recursive/settings";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const actor = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const savedPath = process.env.PATH;
const savedFirstToken = process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;

beforeEach(() => {
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-efficiency-ok-1!");
  _resetCursorJobsForTests();
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
  _setRecursiveSettingsForTests(null);
  process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "0";
  process.env.CURSOR_API_KEY = "test-key-not-sent";
});

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  _setRecursiveSettingsForTests(null);
  _setFactoryInstanceForTests(null);
  process.env.PATH = savedPath;
  if (savedFirstToken === undefined) delete process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
  else process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = savedFirstToken;
  delete process.env.CURSOR_API_KEY;
  for (const dir of dirs.splice(0)) {
    try {
      purgeProjectWorkspace(dir);
    } catch {
      /* project ids are not these dirs */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-fac-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

function porcelain(cwd: string): string {
  return execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
}

function writeGitleaks(mode: "clean" | "secret"): void {
  const dir = mkdtempSync(join(tmpdir(), "hb-gl-"));
  dirs.push(dir);
  const script = `#!/bin/sh
report=""
source=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--report-path" ]; then report="$a"; fi
  if [ "$prev" = "--source" ]; then source="$a"; fi
  prev="$a"
done
body=""
if [ -n "$source" ]; then body=$(cat "$source"); fi
if printf '%s' "$body" | grep -q "sk-factory-placeholder"; then
  if [ -n "$report" ]; then
    printf '%s' '[{"RuleID":"generic-api-key","File":"secret.ts","StartLine":1}]' > "$report"
  fi
  exit 1
fi
if [ -n "$report" ]; then printf '%s' '[]' > "$report"; fi
exit 0
`;
  writeFileSync(join(dir, "gitleaks"), script, { mode: 0o755 });
  chmodSync(join(dir, "gitleaks"), 0o755);
  if (mode === "clean" || mode === "secret") process.env.PATH = `${dir}:${savedPath || ""}`;
}

function plantedKey(): string {
  return ["sk", "factory", "placeholder", "000000000000"].join("-");
}

describe("factory efficiency and code quality", () => {
  test("a Floor bot runs one agent job for omitted, recursive, and default-on modes", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Mode floor", idea: "one agent run", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    expect(bot?.projectId).toBeTruthy();
    const projectId = bot!.projectId;
    let calls = 0;
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-mode",
        send: async () => ({
          id: "run-mode",
          stream: async function* () {},
          wait: async () => ({ status: "finished", result: "Job finished.\nTests: pass" }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === projectId ? { path: repo } : undefined),
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: async (pid, opts) => {
        calls += 1;
        await startCursorRun(pid, opts);
      },
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => ["composer-2.5"],
    });
    writeGitleaks("clean");

    const cases: Array<{ mode?: string; recursiveDefault?: boolean }> = [
      {},
      { mode: "recursive" },
      { recursiveDefault: true },
    ];
    for (const item of cases) {
      calls = 0;
      if (item.recursiveDefault) {
        _setRecursiveSettingsForTests(() => ({ ...loadRecursiveSettings(), defaultForNewChats: true }));
      } else {
        _setRecursiveSettingsForTests(null);
      }
      const before = calls;
      const job = await startCursorJob({
        projectId,
        prompt: "Say the job is done",
        ...(item.mode ? { mode: item.mode } : {}),
        cwd: repo,
        waitMs: 20_000,
        source: "mcp",
      });
      expect(calls - before).toBe(1);
      expect(job.mode).toBe("agent");
      expect(job.recursive).toBeUndefined();
      expect(job.status === "done" || job.status === "needs_you").toBe(true);
      _resetCursorJobsForTests();
    }
    expect(loadRecursiveSettings().defaultForNewChats).toBe(false);
  });

  test("usage matches the CLI result and Floor jobUsage sums numeric totals only", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Usage floor", idea: "count tokens", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    writeGitleaks("clean");
    const run = async (waitResult: Record<string, unknown>, model = "auto") => {
      _setAgentFactoryForTests(async () => ({
        agent: {
          agentId: "agent-usage",
          send: async () => ({
            id: "run-usage",
            stream: async function* () {},
            wait: async () => waitResult,
            cancel: async () => undefined,
          }),
        },
      }));
      _setCursorJobDepsForTests({
        configured: () => true,
        getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
        createChat: createChat as never,
        workspace: getWorkspace as never,
        runner: startCursorRun,
        validateModel: async () => {},
        lastRunError: getLastCursorRunError,
        modelIds: async () => ["composer-2.5"],
      });
      return startCursorJob({
        projectId: bot.projectId,
        prompt: "Say the job is done",
        model,
        mode: "agent",
        cwd: repo,
        waitMs: 20_000,
        source: "mcp",
      });
    };
    const full = await run({
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      model: { id: "composer-2.5" },
    });
    expect(full.usage).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      model: "composer-2.5",
      source: "cursor",
    });
    expect(full.usage && Object.values(full.usage).every((v) => v == null)).toBe(false);

    await run({
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 3 },
      model: { id: "default" },
    });

    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const res = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jobUsage: {
        totalTokens: number;
        complete: boolean;
        jobs: Array<{ totalTokens: number }>;
      };
      codeQuality: { status: string };
    };
    expect(body.jobUsage.complete).toBe(false);
    expect(body.jobUsage.totalTokens).toBe(14);
    expect(body.jobUsage.jobs.map((j) => j.totalTokens)).toEqual([14]);
    expect(body.codeQuality.status).toBe("pass");
  });

  test("an untracked fake key is needs_you secret and porcelain is unchanged", async () => {
    const repo = initRepo();
    writeFileSync(join(repo, "secret.ts"), `export const TOKEN = "${plantedKey()}"\n`);
    const before = porcelain(repo);
    const floor = createFloor({ name: "Secret floor", idea: "catch a key", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    writeGitleaks("secret");
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-secret",
        send: async () => ({
          id: "run-secret",
          stream: async function* () {},
          wait: async () => ({ status: "finished", result: "Job finished.\nTests: pass" }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: startCursorRun,
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => [],
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Say the job is done",
      mode: "agent",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(porcelain(repo)).toBe(before);
    expect(job.status).toBe("needs_you");
    expect(job.codeQuality?.reason).toBe("secret");
    expect(job.codeQuality?.secrets.length).toBeGreaterThan(0);
    expect(JSON.stringify(job.codeQuality)).not.toContain(plantedKey());
    const tools = buildHomebaseTools(bot.projectId, false, {}, "mcp") as Record<
      string,
      { execute: (args: Record<string, unknown>) => Promise<string> }
    >;
    const raw = await tools.homebase_cursor_job_status!.execute({ jobId: job.id });
    const status = JSON.parse(raw) as { job?: { codeQuality?: { reason?: string }; startingSha?: string } };
    expect(status.job?.codeQuality?.reason).toBe("secret");
    expect(status.job?.startingSha).toMatch(/^[0-9a-f]{7,40}$/);
    const note = getWorkspace(bot.projectId).tabs.find((t) => t.id === job.chatId)?.messages.find(
      (m) => m.role === "system" && m.id === `cq-${job.id}`,
    );
    expect(note?.text).toContain("secret");
    expect(note?.text).not.toContain(plantedKey());
  });

  test("debug prints, an empty catch, and six identical lines are slop; five are not", async () => {
    const samples: Array<{ name: string; body: string; reason: string }> = [
      { name: "log.ts", body: "console.log('x')\n", reason: "slop" },
      { name: "empty.ts", body: "try { work() } catch (e) {}\n", reason: "slop" },
      { name: "dup.ts", body: Array.from({ length: 6 }, () => "const same = 1;").join("\n") + "\n", reason: "slop" },
      { name: "five.ts", body: Array.from({ length: 5 }, () => "const same = 1;").join("\n") + "\nconst tail = 2;\n", reason: "pass" },
    ];
    for (const sample of samples) {
      _resetCursorJobsForTests();
      const repo = initRepo();
      writeFileSync(join(repo, sample.name), sample.body);
      const floor = createFloor({ name: `Slop ${sample.name}`, idea: "style", createdBy: actor });
      const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
      writeGitleaks("clean");
      _setAgentFactoryForTests(async () => ({
        agent: {
          agentId: "agent-slop",
          send: async () => ({
            id: "run-slop",
            stream: async function* () {},
            wait: async () => ({ status: "finished", result: "Job finished.\nTests: pass" }),
            cancel: async () => undefined,
          }),
        },
      }));
      _setCursorJobDepsForTests({
        configured: () => true,
        getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
        createChat: createChat as never,
        workspace: getWorkspace as never,
        runner: startCursorRun,
        validateModel: async () => {},
        lastRunError: getLastCursorRunError,
        modelIds: async () => [],
      });
      const job = await startCursorJob({
        projectId: bot.projectId,
        prompt: "Say the job is done",
        cwd: repo,
        waitMs: 20_000,
        source: "mcp",
      });
      if (sample.reason === "pass") {
        expect(job.status).toBe("done");
        expect(job.codeQuality?.ok).toBe(true);
        expect(job.codeQuality?.slop.some((f) => f.rule === "duplicate-lines")).toBe(false);
      } else {
        expect(job.status).toBe("needs_you");
        expect(job.codeQuality?.reason).toBe("slop");
      }
    }
  });

  test("a clean diff passes, and a missing gitleaks binary is needs_you", async () => {
    const repo = initRepo();
    writeFileSync(join(repo, "readme.txt"), "base\nplus\n");
    const floor = createFloor({ name: "Clean floor", idea: "clean", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    writeGitleaks("clean");
    const wire = () => {
      _setAgentFactoryForTests(async () => ({
        agent: {
          agentId: "agent-clean",
          send: async () => ({
            id: "run-clean",
            stream: async function* () {},
            wait: async () => ({ status: "finished", result: "Job finished.\nTests: pass" }),
            cancel: async () => undefined,
          }),
        },
      }));
      _setCursorJobDepsForTests({
        configured: () => true,
        getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
        createChat: createChat as never,
        workspace: getWorkspace as never,
        runner: startCursorRun,
        validateModel: async () => {},
        lastRunError: getLastCursorRunError,
        modelIds: async () => [],
      });
    };
    wire();
    const clean = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Say the job is done",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(clean.status).toBe("done");
    expect(clean.codeQuality?.reason).toBe("pass");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const view = await app.request(`http://127.0.0.1/api/factory/floors/${floor.id}`, {
      headers: { authorization: `Bearer ${session.token}` },
    });
    const body = (await view.json()) as { codeQuality: { status: string } };
    expect(body.codeQuality.status).toBe("pass");

    _resetCursorJobsForTests();
    process.env.PATH = "/usr/bin";
    wire();
    const missing = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Say the job is done",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(missing.status).toBe("needs_you");
    expect(missing.codeQuality?.reason).toBe("gitleaks_missing");
  });

  test("accepting the last slop id sets done, a secret id is 400, and a non-floor log stays done", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-efficiency-ok-1!");
    const repo = initRepo();
    writeFileSync(join(repo, "log.ts"), "console.log('x')\n");
    const floor = createFloor({ name: "Accept floor", idea: "accept slop", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    writeGitleaks("clean");
    let calls = 0;
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-accept",
        send: async () => ({
          id: "run-accept",
          stream: async function* () {},
          wait: async () => ({ status: "finished", result: "Job finished.\nTests: pass" }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === bot.projectId || id === "plain-demo" ? { path: repo } : undefined),
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: async (pid, opts) => {
        calls += 1;
        await startCursorRun(pid, opts);
      },
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => [],
    });
    const slop = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Say the job is done",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(slop.status).toBe("needs_you");
    const slopId = slop.codeQuality?.slop[0]?.id;
    expect(slopId).toBeTruthy();
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const csrf = "csrf-factory-efficiency";
    const accept = await app.request(
      `http://127.0.0.1/api/projects/${bot.projectId}/cursor-jobs/${slop.id}/code-quality/accept`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ ids: [slopId] }),
      },
    );
    expect(accept.status).toBe(200);
    expect(getCursorJob(slop.id)?.status).toBe("done");
    const callsAfterAccept = calls;

    const secretRepo = initRepo();
    writeFileSync(join(secretRepo, "secret.ts"), `export const TOKEN = "${plantedKey()}"\n`);
    writeGitleaks("secret");
    const secretFloor = createFloor({ name: "Secret accept", idea: "refuse", createdBy: actor });
    const secretBot = await addFactoryBot(secretFloor, "developer", { name: "Dev" });
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) =>
        id === secretBot.projectId || id === "plain-demo" ? { path: secretRepo } : undefined,
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: async (pid, opts) => {
        calls += 1;
        await startCursorRun(pid, opts);
      },
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => [],
    });
    const secret = await startCursorJob({
      projectId: secretBot.projectId,
      prompt: "Say the job is done",
      cwd: secretRepo,
      waitMs: 20_000,
      source: "mcp",
    });
    const secretId = secret.codeQuality?.secrets[0]?.id;
    const refused = await app.request(
      `http://127.0.0.1/api/projects/${secretBot.projectId}/cursor-jobs/${secret.id}/code-quality/accept`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ ids: [secretId] }),
      },
    );
    expect(refused.status).toBe(400);
    expect(getCursorJob(secret.id)?.status).toBe("needs_you");
    expect(calls).toBe(callsAfterAccept + 1);

    const plain = await startCursorJob({
      projectId: "plain-demo",
      prompt: "Say the job is done",
      cwd: secretRepo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(plain.status).toBe("done");
    expect(plain.codeQuality).toBeUndefined();
  }, 20_000);

  test("a token cap flags the job and does not start another run", async () => {
    const repo = initRepo();
    const floor = createFloor({ name: "Cap floor", idea: "cap", createdBy: actor });
    applySettingsPatch(floor.id, { maxTokensPerJob: 5 }, { actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    writeGitleaks("clean");
    let calls = 0;
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-cap",
        send: async () => ({
          id: "run-cap",
          stream: async function* () {},
          wait: async () => ({
            status: "finished",
            result: "Job finished.\nTests: pass",
            usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
            model: { id: "composer-2.5" },
          }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: async (pid, opts) => {
        calls += 1;
        await startCursorRun(pid, opts);
      },
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => [],
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Say the job is done",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(calls).toBe(1);
    expect(job.overTokenCap).toBe(true);
    expect(job.status).toBe("done");
  }, 20_000);
});
