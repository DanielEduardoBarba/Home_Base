/**
 * Per-job CLI token usage. The runner is the real startCursorRun; only the
 * SDK agent is faked. Stream token-delta / turn-ended events are decoys —
 * the job record must follow run.wait()'s usage and model.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  _setAgentFactoryForTests,
  createChat,
  getLastCursorRunError,
  getWorkspace,
  purgeProjectWorkspace,
  startCursorRun,
} from "../../src/cursor";
import {
  _forgetInMemoryJobsForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  getCursorJob,
  startCursorJob,
  type CursorJob,
} from "../../src/cursor_jobs";
import { buildHomebaseTools } from "../../src/homebase_tools";
import { sdkRunDoneResult } from "../../src/cursor_sdk_worker";

const PROJECT = "job-usage";
const savedKey = process.env.CURSOR_API_KEY;
let cwd = "";

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  if (savedKey === undefined) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = savedKey;
  try {
    purgeProjectWorkspace(PROJECT);
  } catch {
    /* none */
  }
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  cwd = "";
});

function arm(waitResult: Record<string, unknown>): void {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  cwd = mkdtempSync(join(tmpdir(), "hb-job-usage-"));
  process.env.CURSOR_API_KEY = "test-key-not-sent";
  _setAgentFactoryForTests(async () => ({
    agent: {
      agentId: "agent-usage",
      send: async (
        _m: unknown,
        o?: { onDelta?: (a: { update: Record<string, unknown> }) => Promise<void> | void },
      ) => {
        // Decoys. The runner must not treat these as the job's usage.
        await o?.onDelta?.({ update: { type: "token-delta", tokens: 99999 } });
        await o?.onDelta?.({
          update: {
            type: "turn-ended",
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
        });
        return {
          id: "run-usage",
          stream: async function* () {},
          wait: async () => waitResult,
          cancel: async () => undefined,
        };
      },
    },
  }));
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === PROJECT ? { path: cwd } : undefined),
    createChat: createChat as never,
    workspace: getWorkspace as never,
    runner: startCursorRun,
    validateModel: async () => {},
    lastRunError: getLastCursorRunError,
    modelIds: async () => ["composer-2.5"],
  });
}

async function runJob(waitResult: Record<string, unknown>): Promise<CursorJob> {
  arm(waitResult);
  return startCursorJob({
    projectId: PROJECT,
    prompt: "Say the job is done",
    model: "composer-2.5",
    mode: "agent",
    cwd,
    waitMs: 20_000,
    source: "mcp",
  });
}

describe("cursor job CLI usage", () => {
  test("the runner stores run.wait() usage on the job record", async () => {
    const job = await runJob({
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: {
        inputTokens: 1200,
        outputTokens: 340,
        cacheReadTokens: 50,
        cacheWriteTokens: 10,
        totalTokens: 1600,
      },
      model: { id: "composer-2.5" },
    });
    expect(job.status).toBe("done");
    expect(job.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 340,
      totalTokens: 1600,
      model: "composer-2.5",
      source: "cursor",
    });

    _forgetInMemoryJobsForTests();
    const reloaded = getCursorJob(job.id);
    expect(reloaded?.usage).toEqual(job.usage);
  });

  test("homebase_cursor_job_status returns the stored usage", async () => {
    const job = await runJob({
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      model: "composer-2.5",
    });
    const tools = buildHomebaseTools(PROJECT, false, {}, "mcp") as Record<
      string,
      { execute: (args: Record<string, unknown>) => Promise<string> }
    >;
    const raw = await tools.homebase_cursor_job_status!.execute({ jobId: job.id });
    const body = JSON.parse(raw) as { ok?: boolean; job?: { usage?: unknown } };
    expect(body.ok).toBe(true);
    expect(body.job?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
      model: "composer-2.5",
      source: "cursor",
    });
  });

  test("a missing token count stays null and is not filled from another field", async () => {
    const partial = await runJob({
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 8 },
    });
    expect(partial.usage).toEqual({
      inputTokens: 8,
      outputTokens: null,
      totalTokens: null,
      model: "composer-2.5",
      source: "cursor",
    });

    _resetCursorJobsForTests();
    _setCursorJobDepsForTests(null);
    const absent = await runJob({
      status: "finished",
      result: "Job finished.\nTests: pass",
    });
    expect(absent.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      model: "composer-2.5",
      source: "cursor",
    });
  });

  test("CLI model default maps back to the requested model and the webhook carries it", async () => {
    const calls: { body: { type?: string; job?: { model?: string; usage?: Record<string, unknown> } } }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(String(init?.body || "{}")) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    try {
      arm({
        status: "finished",
        result: "Job finished.\nTests: pass",
        usage: { inputTokens: 9, outputTokens: 3, totalTokens: 12 },
        model: { id: "default" },
      });
      const job = await startCursorJob({
        projectId: PROJECT,
        prompt: "Say the job is done",
        model: "auto",
        mode: "agent",
        cwd,
        waitMs: 20_000,
        source: "mcp",
        callbackUrl: "http://127.0.0.1:9/hook",
      });
      expect(job.usage?.model).toBe("auto");
      expect(job.usage?.model).not.toBe("default");
      expect(calls[0]?.body.type).toBe("homebase.cursor_job");
      expect(calls[0]?.body.job?.model).toBe("auto");
      expect(calls[0]?.body.job?.usage).toEqual({
        inputTokens: 9,
        outputTokens: 3,
        totalTokens: 12,
        model: "auto",
        source: "cursor",
      });
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a resolved CLI model is kept when the job asked for auto", async () => {
    arm({
      status: "finished",
      result: "Job finished.\nTests: pass",
      usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 },
      model: { id: "composer-2.5" },
    });
    const job = await startCursorJob({
      projectId: PROJECT,
      prompt: "Say the job is done",
      model: "auto",
      mode: "agent",
      cwd,
      waitMs: 20_000,
      source: "mcp",
    });
    expect(job.model).toBe("auto");
    expect(job.usage?.model).toBe("composer-2.5");
  });

  test("the worker forwards run.wait() usage and model, and omits them when absent", () => {
    expect(
      sdkRunDoneResult({
        status: "finished",
        result: "ok",
        usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
        model: { id: "composer-2.5" },
      }),
    ).toEqual({
      status: "finished",
      result: "ok",
      error: undefined,
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
      model: { id: "composer-2.5" },
    });
    const bare = sdkRunDoneResult({ status: "finished", result: "ok" });
    expect(bare.usage).toBeUndefined();
    expect(bare.model).toBeUndefined();
  });
});
