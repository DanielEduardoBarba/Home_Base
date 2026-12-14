/**
 * GET /api/factory/floors/:id usageStartGated must match the public start path:
 * true and waiting_on_dan on UNKNOWN and on stale usage; false and started
 * when usage is fresh and under the pause line.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { upsertProjectFromInput } from "../../src/config";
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
} from "../../src/cursor_jobs";
import { emptySpending, mapCursorSpending } from "../../src/cursor_spending";
import * as cursorSpending from "../../src/cursor_spending";
import { createFactoryFloor } from "../../src/factory/lifecycle";
import { _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import {
  DEFAULT_USAGE_PAUSE_PERCENT,
  loadUsagePause,
  usagePauseSettingsPath,
} from "../../src/factory/usage_pause";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import * as usageStats from "../../src/usage_stats";
import type { UsageOverviewFn } from "../../src/usage_stats";

const PASSWORD = "Usage-start-gated-match-1!";
const dirs: string[] = [];
const overviewSpies: Array<ReturnType<typeof spyOn>> = [];
const peekSpies: Array<ReturnType<typeof spyOn>> = [];

function setUsageOverview(fn: UsageOverviewFn | null): void {
  for (const s of overviewSpies.splice(0)) s.mockRestore();
  if (!fn) return;
  overviewSpies.push(spyOn(usageStats, "usageOverview").mockImplementation(fn));
}

function setPeekCache(
  next: { at: number; data: ReturnType<typeof emptySpending> } | null,
): void {
  for (const s of peekSpies.splice(0)) s.mockRestore();
  peekSpies.push(spyOn(cursorSpending, "peekCursorSpendingCache").mockReturnValue(next));
}

function resetPauseFile(): void {
  try {
    rmSync(usagePauseSettingsPath(), { recursive: true, force: true });
  } catch {
    /* missing */
  }
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-gate-match-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

async function sessionToken(): Promise<string> {
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  const session = await auth.issueJwt({ kind: "session", subject: "dan" });
  return session.token;
}

function cookieHeaders(token: string): Record<string, string> {
  const csrf = "csrf-gate-match";
  return {
    cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
    origin: "http://127.0.0.1",
    [CSRF_HEADER]: csrf,
  };
}

async function floorView(token: string, floorId: string) {
  const res = await app.request(`http://127.0.0.1/api/factory/floors/${floorId}`, {
    headers: cookieHeaders(token),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { usageStartGated?: boolean };
}

async function publicStart(token: string, floorId: string) {
  const res = await app.request(`http://127.0.0.1/api/factory/floors/${floorId}/start`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...cookieHeaders(token),
    },
    body: "{}",
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { status: string; gate?: string };
}

function spendingAt(autoPercentUsed: number) {
  return {
    spending: mapCursorSpending({
      period: { planUsage: { autoPercentUsed, apiPercentUsed: 1 } },
      plan: { planInfo: { planName: "Ultra" } },
      summary: { individualUsage: { onDemand: { enabled: false } } },
      hard: { noUsageBasedAllowed: true },
    }),
    homebase: {} as never,
    cursor: {} as never,
    ai: {} as never,
    projects: 1,
    generatedAt: Date.now(),
  };
}

function makeFloor(title: string, projectId: string) {
  const repo = initRepo();
  upsertProjectFromInput({ path: repo, id: projectId, name: title });
  const floor = createFactoryFloor({
    projectId,
    title,
    brief: title,
    actor: { type: "human", id: "dan" },
  });
  return { floor, repo };
}

function armStart(repo: string, projectId: string) {
  _setAgentFactoryForTests(async () => ({
    agent: {
      agentId: "agent-gate-match",
      send: async () => ({
        id: "run-gate-match",
        stream: async function* () {},
        wait: async () => ({ status: "finished", result: "done" }),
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
      await startCursorRun(pid, opts);
    },
    validateModel: async () => {},
    lastRunError: getLastCursorRunError,
    modelIds: async () => ["composer-2.5"],
  });
  process.env.CURSOR_API_KEY = "test-key-not-sent";
}

afterEach(() => {
  setSystemTime();
  resetPauseFile();
  for (const s of overviewSpies.splice(0)) s.mockRestore();
  for (const s of peekSpies.splice(0)) s.mockRestore();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  delete process.env.CURSOR_API_KEY;
  for (const dir of dirs.splice(0)) {
    try {
      purgeProjectWorkspace(dir);
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET usageStartGated matches public start on UNKNOWN, stale, and fresh under the line", async () => {
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  resetPauseFile();
  const token = await sessionToken();

  setPeekCache(null);
  setUsageOverview(async () => {
    throw new Error("no session");
  });
  const unknown = makeFloor("Unknown gate", "gate-unknown");
  const unknownView = await floorView(token, unknown.floor.id);
  expect(unknownView.usageStartGated).toBe(true);
  const unknownStart = await publicStart(token, unknown.floor.id);
  expect(unknownStart.status).toBe("waiting_on_dan");
  expect(unknownStart.gate).toBe("usage");

  const cachedAt = 1_234_567_890;
  setSystemTime(new Date(cachedAt + 3_600_000));
  setUsageOverview(async () => {
    throw new Error("auth failed");
  });
  const staleSpend = emptySpending(null);
  staleSpend.ok = true;
  staleSpend.cursorModels = {
    label: "Cursor Models",
    percent: 12,
    width: 12,
    detail: null,
  };
  setPeekCache({ at: cachedAt, data: staleSpend });
  const stale = makeFloor("Stale gate", "gate-stale");
  const staleView = await floorView(token, stale.floor.id);
  expect(staleView.usageStartGated).toBe(true);
  const staleStart = await publicStart(token, stale.floor.id);
  expect(staleStart.status).toBe("waiting_on_dan");
  expect(staleStart.gate).toBe("usage");
  setSystemTime();

  setPeekCache(null);
  const supplied = spendingAt(5);
  setUsageOverview(async () => supplied);
  const fresh = makeFloor("Fresh under", "gate-fresh");
  const freshView = await floorView(token, fresh.floor.id);
  expect(freshView.usageStartGated).toBe(false);
  const pause = loadUsagePause();
  expect(pause.status).toBe("ok");
  const line = pause.status === "ok" ? pause.percent : Number.NaN;
  expect(line).toBe(DEFAULT_USAGE_PAUSE_PERCENT);
  const suppliedPercent = supplied.spending.cursorModels?.percent;
  expect(typeof suppliedPercent).toBe("number");
  expect(suppliedPercent as number).toBeLessThan(line);
  expect(freshView.usageStartGated).toBe((suppliedPercent as number) >= line);
  armStart(fresh.repo, "gate-fresh");
  const freshStart = await publicStart(token, fresh.floor.id);
  expect(freshStart.status).toBe("started");
  expect(freshStart.gate).toBeUndefined();
});
