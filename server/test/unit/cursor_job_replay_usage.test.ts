/**
 * A callback replayed at boot must still carry the token fields.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { persistPendingCallback, removePendingCallback } from "../../src/cursor_callbacks";
import {
  _forgetInMemoryJobsForTests,
  recoverInterruptedCallbacks,
} from "../../src/cursor_jobs";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  removePendingCallback("job-usage-replay");
});

describe("boot replay keeps token usage", () => {
  test("recoverInterruptedCallbacks sends usage and model", async () => {
    const calls: { body: { job?: { model?: string; usage?: Record<string, unknown>; status?: string } } }[] = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ body: JSON.parse(String(init?.body || "{}")) });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    persistPendingCallback({
      jobId: "job-usage-replay",
      projectId: "demo",
      callbackUrl: "http://127.0.0.1:9/usage-replay",
      startedAt: Date.now(),
      jobStatus: "done",
      model: "composer-2.5",
      usage: {
        inputTokens: 11,
        outputTokens: 7,
        totalTokens: 18,
        model: "composer-2.5",
        source: "unknown",
      },
    });
    _forgetInMemoryJobsForTests();

    const stats = await recoverInterruptedCallbacks();
    expect(stats.resumed).toBe(1);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.body.job?.status).toBe("done");
    expect(calls[0]?.body.job?.model).toBe("composer-2.5");
    expect(calls[0]?.body.job?.usage).toEqual({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      model: "composer-2.5",
      source: "unknown",
    });
  });
});
