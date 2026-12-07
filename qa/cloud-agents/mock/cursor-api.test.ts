import { afterAll, expect, test } from "bun:test";
import { PLANTED, QA_KEY } from "../markers";
import { startMock } from "./cursor-api";

const mock = startMock();
const auth = { authorization: "Bearer qa-cursor-key-marker" };

afterAll(() => mock.stop());

function v1Paths(): string[] {
  return mock.v1().map((r) => `${r.method} ${r.path}`);
}

test("list defaults to including archived and paginates with limit and cursor", async () => {
  mock.reset();
  const listed = await fetch(`${mock.baseUrl}/v1/agents?limit=1`, { headers: auth });
  expect(listed.status).toBe(200);
  const page1 = (await listed.json()) as { items: { id: string; status: string }[]; nextCursor?: string };
  expect(page1.items).toHaveLength(1);
  expect(page1.nextCursor).toBeTruthy();
  const page2 = await fetch(
    `${mock.baseUrl}/v1/agents?limit=20&cursor=${encodeURIComponent(page1.nextCursor || "")}`,
    { headers: auth },
  );
  const body2 = (await page2.json()) as { items: { id: string }[]; nextCursor?: string };
  const ids = [...page1.items, ...body2.items].map((a) => a.id);
  expect(ids).toContain("bc-foreign-qa-1");
  expect(ids).toContain("bc-foreign-qa-archived");
  expect(body2.nextCursor).toBeUndefined();

  const live = await fetch(`${mock.baseUrl}/v1/agents?includeArchived=false`, { headers: auth });
  const liveBody = (await live.json()) as { items: { id: string }[] };
  expect(liveBody.items.map((a) => a.id)).not.toContain("bc-foreign-qa-archived");
  expect(liveBody.items.map((a) => a.id)).toContain("bc-foreign-qa-1");
});

test("create returns 201 agent and run, and get run exposes result, durationMs, and branch", async () => {
  mock.reset();
  const created = await fetch(`${mock.baseUrl}/v1/agents`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      prompt: { text: "qa-prompt-launch" },
      repos: [{ url: "https://github.com/qa-homebase/widget", startingRef: "qa-work" }],
      workOnCurrentBranch: false,
      autoCreatePR: false,
    }),
  });
  expect(created.status).toBe(201);
  const payload = (await created.json()) as {
    agent: { id: string; latestRunId: string; autoCreatePR: boolean; workOnCurrentBranch: boolean };
    run: { id: string; status: string };
  };
  expect(payload.agent.autoCreatePR).toBe(false);
  expect(payload.agent.workOnCurrentBranch).toBe(false);
  const run = await fetch(
    `${mock.baseUrl}/v1/agents/${payload.agent.id}/runs/${payload.run.id}`,
    { headers: auth },
  );
  expect(run.status).toBe(200);
  const runBody = (await run.json()) as {
    result: string;
    durationMs: number;
    git: { branches: { branch: string }[] };
  };
  expect(runBody.result.length).toBeGreaterThan(0);
  expect(runBody.durationMs).toBeGreaterThan(0);
  expect(runBody.git.branches[0]?.branch).toMatch(/^cursor\/qa-/);
});

test("follow-up is 409 agent_busy while busy, and cancel is 409 run_not_cancellable when it cannot", async () => {
  mock.reset();
  mock.set({ leaveRunsBusy: true });
  const created = await fetch(`${mock.baseUrl}/v1/agents`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({
      prompt: { text: "qa busy" },
      repos: [{ url: "https://github.com/qa-homebase/widget", startingRef: "qa-work" }],
    }),
  });
  const payload = (await created.json()) as { agent: { id: string }; run: { id: string } };
  const follow = await fetch(`${mock.baseUrl}/v1/agents/${payload.agent.id}/runs`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ prompt: { text: "qa follow" } }),
  });
  expect(follow.status).toBe(409);
  const followBody = (await follow.json()) as { error: { code: string } };
  expect(followBody.error.code).toBe("agent_busy");

  mock.set({ runNotCancellable: true });
  const cancelled = await fetch(
    `${mock.baseUrl}/v1/agents/${payload.agent.id}/runs/${payload.run.id}/cancel`,
    { method: "POST", headers: auth },
  );
  expect(cancelled.status).toBe(409);
  const cancelBody = (await cancelled.json()) as { error: { code: string } };
  expect(cancelBody.error.code).toBe("run_not_cancellable");
});

test("stream is SSE and returns 410 stream_expired when expired", async () => {
  mock.reset();
  const stream = await fetch(
    `${mock.baseUrl}/v1/agents/bc-foreign-qa-1/runs/run-bc-foreign-qa-1/stream`,
    { headers: { ...auth, accept: "text/event-stream" } },
  );
  expect(stream.status).toBe(200);
  expect(stream.headers.get("content-type") || "").toContain("text/event-stream");
  const text = await stream.text();
  expect(text).toContain("event: assistant");
  expect(text).toContain(PLANTED.sk);
  expect(text).toContain("git");

  mock.set({ streamExpired: true });
  const expired = await fetch(
    `${mock.baseUrl}/v1/agents/bc-foreign-qa-1/runs/run-bc-foreign-qa-1/stream`,
    { headers: auth },
  );
  expect(expired.status).toBe(410);
  const body = (await expired.json()) as { error: { code: string } };
  expect(body.error.code).toBe("stream_expired");
});

test("models and me respond, 401 and 429 toggles apply, and the key is not stored", async () => {
  mock.reset();
  const me = await fetch(`${mock.baseUrl}/v1/me`, { headers: auth });
  expect(me.status).toBe(200);
  const meBody = (await me.json()) as { apiKeyName: string; userEmail: string };
  expect(meBody.apiKeyName).toBe("qa-cloud-agents");
  expect(meBody.userEmail).toBe("qa-user@example.test");
  const models = await fetch(`${mock.baseUrl}/v1/models`, { headers: auth });
  expect(models.status).toBe(200);
  const modelBody = (await models.json()) as { items: { id: string }[] };
  expect(modelBody.items[0]?.id).toBe("composer-2");

  mock.set({ auth401: true });
  const denied = await fetch(`${mock.baseUrl}/v1/me`, { headers: auth });
  expect(denied.status).toBe(401);
  const deniedBody = (await denied.json()) as { error: { code: string } };
  expect(deniedBody.error.code).toBe("unauthorized");

  mock.set({ auth401: false, rateLimit: true, retryAfterSec: 7 });
  const limited = await fetch(`${mock.baseUrl}/v1/models`, { headers: auth });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("7");
  const limitedBody = (await limited.json()) as { error: { code: string } };
  expect(limitedBody.error.code).toBe("rate_limit_exceeded");

  const leaked = await fetch(`${mock.baseUrl}/v1/agents`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ prompt: { text: `do not keep ${QA_KEY}` }, apiKey: QA_KEY }),
  });
  expect(leaked.status).toBe(429);
  const posted = mock.v1().filter((r) => r.method === "POST");
  expect(posted.some((r) => r.leakedKey)).toBe(true);
  expect(JSON.stringify(posted)).not.toContain(QA_KEY);
  expect(v1Paths().length).toBeGreaterThan(0);
});

test("network failure records nothing because the socket never accepts", async () => {
  mock.reset();
  const before = mock.v1().length;
  mock.set({ networkFailure: true });
  let failed = false;
  try {
    await fetch(`${mock.baseUrl}/v1/me`, { headers: auth });
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  expect(mock.v1().length).toBe(before);
  mock.set({ networkFailure: false });
  const me = await fetch(`${mock.baseUrl}/v1/me`, { headers: auth });
  expect(me.status).toBe(200);
});
