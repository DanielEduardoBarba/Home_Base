/**
 * 1.29.22 — homebase_cursor_usage_get + Factory Floor create/start/advance MCP.
 * Each case must fail on ea844e1 and pass after the fix.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  getCursorJob,
} from "../../src/cursor_jobs";
import {
  createChat,
  getLastCursorRunError,
  getWorkspace,
  purgeProjectWorkspace,
  startCursorRun,
  _setAgentFactoryForTests,
} from "../../src/cursor";
import { emptySpending, mapCursorSpending } from "../../src/cursor_spending";
import * as cursorSpending from "../../src/cursor_spending";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  approveDanGate,
  createFactoryFloor,
  hasUsageOverride,
  MCP_ACTOR,
} from "../../src/factory/lifecycle";
import { getFloor, listFloors, _resetFloorsForTests } from "../../src/factory/floors";
import { appendEntry, readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { _resetProgressForTests } from "../../src/factory/progress";
import { _upsertCursorJobForTests } from "../../src/cursor_jobs";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import {
  MCP_FEATURE_DEFAULTS,
  MCP_TOOL_FEATURE,
  buildMcpTools,
} from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import * as usageStats from "../../src/usage_stats";
import type { UsageOverviewFn } from "../../src/usage_stats";
import {
  usagePauseSettingsPath,
  DEFAULT_USAGE_PAUSE_PERCENT,
  loadUsagePause,
  saveUsagePausePercent,
} from "../../src/factory/usage_pause";
import * as consoleLog from "../../src/console_log";

const PASSWORD = "Mcp-usage-floor-1.29.22!";
const featuresAll = {
  ...MCP_FEATURE_DEFAULTS,
  browser: true as const,
  vision: false as const,
  factory: true as const,
  status: true as const,
};
const dirs: string[] = [];

function asAdmin<T>(fn: () => T | Promise<T>): Promise<T> {
  return mcpRequestContext.run(
    { actorId: "tok_admin", actorLabel: "test-admin" },
    fn,
  ) as Promise<T>;
}

/** Project dir for pause-file cases: real temp folder, no git init. */
function tempProjectDir(): string {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-muf-corrupt-"));
  if (dir === ROOT || dir.startsWith(ROOT + "/")) {
    throw new Error(`test repo landed inside ROOT: ${dir}`);
  }
  dirs.push(dir);
  return dir;
}

function initRepo(): string {
  // Must sit outside ROOT — floors refuse targets inside the Home Base install tree.
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-muf-out-"));
  if (dir === ROOT || dir.startsWith(ROOT + "/")) {
    throw new Error(`test repo landed inside ROOT: ${dir}`);
  }
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

function registerMonofone(repo: string) {
  return upsertProjectFromInput({
    path: repo,
    id: "monofone",
    name: "MonoFone",
  });
}

/** Job-mode MCP advance now requires a finished run for the current stage. */
function markFinishedRun(floorId: string) {
  const floor = getFloor(floorId);
  if (!floor) throw new Error("floor missing");
  const jobId = `fin_${floor.stage}_${floorId.slice(-6)}`;
  _upsertCursorJobForTests({
    id: jobId,
    projectId: String(floor.workspaceProjectId || "monofone"),
    chatId: "chat-fin",
    status: "done",
    prompt: "stage",
    model: "auto",
    mode: "agent",
    cwd: "",
    branch: "feature/monofone",
    startedAt: Date.now(),
    finishedAt: Date.now(),
  });
  appendEntry({
    floorId,
    kind: "note",
    actor: MCP_ACTOR,
    evidence: [],
    evidenceNote: `Floor started on feature/monofone`,
    stage: floor.stage,
    data: { action: "start", jobId, branch: "feature/monofone", source: "mcp" },
    source: "human",
  });
}

async function sessionCookie(): Promise<string> {
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  const session = await auth.issueJwt({ kind: "session", subject: "dan" });
  return session.token;
}

function uiWrite(path: string, token: string, body: unknown) {
  const csrf = "csrf-muf-ok";
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify(body),
    }),
  );
}

const overviewSpies: Array<ReturnType<typeof spyOn>> = [];
const peekSpies: Array<ReturnType<typeof spyOn>> = [];
const warnSpies: Array<ReturnType<typeof spyOn>> = [];

function setUsageOverview(fn: UsageOverviewFn | null): void {
  for (const s of overviewSpies.splice(0)) s.mockRestore();
  if (!fn) return;
  overviewSpies.push(spyOn(usageStats, "usageOverview").mockImplementation(fn));
}

function setPeekCache(
  next: { at: number; data: ReturnType<typeof emptySpending> } | null,
): void {
  for (const s of peekSpies.splice(0)) s.mockRestore();
  peekSpies.push(
    spyOn(cursorSpending, "peekCursorSpendingCache").mockReturnValue(next),
  );
}

function resetUsagePauseFile(): void {
  const path = usagePauseSettingsPath();
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    /* missing ok */
  }
  try {
    unlinkSync(path);
  } catch {
    /* missing ok */
  }
}

function uiWriteMethod(method: string, path: string, token: string, body: unknown = {}) {
  const csrf = "csrf-muf-ok";
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: method === "GET" ? undefined : JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  _setFactoryInstanceForTests(false);
  setPeekCache(null);
  setUsageOverview(null);
  resetUsagePauseFile();
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setAgentFactoryForTests(null);
  _setFactoryInstanceForTests(null);
  for (const s of overviewSpies.splice(0)) s.mockRestore();
  for (const s of peekSpies.splice(0)) s.mockRestore();
  for (const s of warnSpies.splice(0)) s.mockRestore();
  setSystemTime();
  resetUsagePauseFile();
  for (const dir of dirs.splice(0)) {
    try {
      purgeProjectWorkspace(dir);
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("QA1 / CQ1 homebase_cursor_usage_get", () => {
  test("matches GET /api/usage for the same stubbed usageOverview; failure → UNKNOWN not 0", async () => {
    const stub = {
      homebase: {
        chats: 1,
        projectsWithChats: 1,
        userMessages: 2,
        assistantMessages: 2,
        thinkingMessages: 0,
        thinkingMs: 0,
        toolCalls: 0,
        toolErrors: 0,
        fileEdits: 0,
        imagesAttached: 0,
        models: [],
        modes: [],
        byDay: [],
        tokens: {
          input: 10,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          total: 30,
          events: 1,
          ledgerOnly: true,
        },
        oldestAt: null,
        newestAt: null,
      },
      cursor: {
        ok: true,
        configured: true,
        keyHint: "…test",
        me: null,
        billing: null,
        dashboardUrl: "https://cursor.com/dashboard",
        note: "stub",
      },
      ai: {} as never,
      spending: mapCursorSpending({
        period: {
          planUsage: { autoPercentUsed: 12.2, apiPercentUsed: 3.1 },
        },
        plan: { planInfo: { planName: "Ultra", price: "$200/mo" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      projects: 2,
      generatedAt: 1_700_000_000_000,
    };

    setUsageOverview(async () => stub);

    const token = await sessionCookie();
    const http = await app.request("http://127.0.0.1/api/usage", {
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    });
    expect(http.status).toBe(200);
    const viaHttp = await http.json();

    const tools = buildMcpTools(featuresAll);
    const viaMcp = JSON.parse(
      String(
        await asAdmin(() => tools.homebase_cursor_usage_get!.execute({})),
      ),
    );
    expect(viaMcp).toEqual(viaHttp);
    expect(viaMcp).toEqual(stub);
    expect(viaMcp).not.toHaveProperty("status", "UNKNOWN");

    // Failure path: usageOverview throws → UNKNOWN, no numeric percent.
    setUsageOverview(async () => {
      throw new Error("upstream failed");
    });
    setPeekCache(null);
    const failed = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_cursor_usage_get!.execute({ refresh: true }),
        ),
      ),
    ) as Record<string, unknown>;
    expect(failed.status).toBe("UNKNOWN");
    expect(failed.reason).toMatch(/failed|upstream/i);
    expect(failed).not.toHaveProperty("percent");
    expect(JSON.stringify(failed)).not.toMatch(/"percent"\s*:\s*0/);

    // Stale cache only with timestamp + stale:true (never labeled current).
    // Fake the clock — no sleeps — so "now" is far past the cached `at`.
    setSystemTime(new Date(1_234_567_890 + 3_600_000));
    try {
      setUsageOverview(async () => {
        throw new Error("auth failed");
      });
      const staleSpend = emptySpending(null);
      staleSpend.ok = true;
      staleSpend.cursorModels = {
        label: "Cursor Models",
        percent: 17,
        width: 17,
        detail: null,
      };
      setPeekCache({
        at: 1_234_567_890,
        data: staleSpend,
      });
      const stale = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_cursor_usage_get!.execute({ refresh: true }),
          ),
        ),
      ) as Record<string, unknown>;
      expect(stale.stale).toBe(true);
      expect(stale.timestamp).toBe(1_234_567_890);
      expect(
        (stale.spending as { cursorModels?: { percent?: number } } | undefined)?.cursorModels
          ?.percent,
      ).toBe(17);
      expect(stale).not.toHaveProperty("generatedAt");
    } finally {
      setSystemTime();
    }
  });

  test("empty usage overview → UNKNOWN with no numeric percent", async () => {
    const tools = buildMcpTools(featuresAll);
    setUsageOverview(async () => ({}) as never);
    setPeekCache(null);
    const empty = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_cursor_usage_get!.execute({ refresh: true }),
        ),
      ),
    ) as Record<string, unknown>;
    expect(empty.status).toBe("UNKNOWN");
    expect(String(empty.reason || "")).toMatch(/nothing|empty|unavailable/i);
    expect(empty).not.toHaveProperty("percent");
    expect(JSON.stringify(empty)).not.toMatch(/"percent"\s*:\s*0/);
  });

  test("real AbortSignal timeout → UNKNOWN with no numeric percent", async () => {
    const tools = buildMcpTools(featuresAll);
    // No real sleep: throw a TimeoutError shaped like AbortSignal.timeout.
    setUsageOverview(async (): Promise<never> => {
      const err =
        typeof DOMException === "function"
          ? new DOMException("The operation was aborted due to timeout", "TimeoutError")
          : Object.assign(new Error("The operation was aborted due to timeout"), {
              name: "TimeoutError",
            });
      throw err;
    });
    setPeekCache(null);
    const timed = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_cursor_usage_get!.execute({ refresh: true }),
        ),
      ),
    ) as Record<string, unknown>;
    expect(timed.status).toBe("UNKNOWN");
    expect(String(timed.reason || "")).toMatch(/timeout|timed out|aborted|abort|TimeoutError/i);
    expect(timed).not.toHaveProperty("percent");
    expect(JSON.stringify(timed)).not.toMatch(/"percent"\s*:\s*0/);
  });

  test("call without MCP token / admin context is refused", async () => {
    const tools = buildMcpTools(featuresAll);
    let err: unknown;
    try {
      await tools.homebase_cursor_usage_get!.execute({});
    } catch (e) {
      err = e;
    }
    expect((err as { status?: number }).status).toBe(403);
  });
});

describe("QA2 Floor create / start", () => {
  test("create works on monofone; refuses unknown and duplicate", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const tools = buildMcpTools(featuresAll);
    const created = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_create!.execute({
            projectId: "monofone",
            title: "Mono Floor",
            brief: "Ship dialer polish",
          }),
        ),
      ),
    ) as { floor: { id: string; workspaceProjectId?: string; name: string } };
    expect(created.floor.workspaceProjectId).toBe("monofone");
    expect(created.floor.name).toBe("Mono Floor");
    expect(listFloors()).toHaveLength(1);

    let unknownErr: unknown;
    try {
      await asAdmin(() =>
        tools.homebase_factory_floor_create!.execute({
          projectId: "no-such-project",
          title: "X",
          brief: "Y",
        }),
      );
    } catch (e) {
      unknownErr = e;
    }
    expect((unknownErr as { status?: number }).status).toBe(404);

    let dupErr: unknown;
    try {
      await asAdmin(() =>
        tools.homebase_factory_floor_create!.execute({
          projectId: "monofone",
          title: "Again",
          brief: "nope",
        }),
      );
    } catch (e) {
      dupErr = e;
    }
    expect((dupErr as { status?: number }).status).toBe(409);
    expect(listFloors()).toHaveLength(1);
  });

  test("start refuses when usage >= pause line or UNKNOWN; jobs pin feature branch with writes off", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const floor = createFactoryFloor({
      projectId: "monofone",
      title: "Start floor",
      brief: "brief text",
      actor: MCP_ACTOR,
    });

    const tools = buildMcpTools(featuresAll);

    // UNKNOWN → waiting_on_dan
    setUsageOverview(async () => {
      throw new Error("no session");
    });
    const pausedUnknown = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
        ),
      ),
    ) as { status: string; gate: string };
    expect(pausedUnknown.status).toBe("waiting_on_dan");
    expect(pausedUnknown.gate).toBe("usage");
    expect(getFloor(floor.id)?.stage).toBe("feasibility");

    // >= pause line → waiting_on_dan
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: {
          planUsage: {
            autoPercentUsed: DEFAULT_USAGE_PAUSE_PERCENT,
            apiPercentUsed: 1,
          },
        },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
    const pausedHigh = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
        ),
      ),
    ) as { status: string; gate: string };
    expect(pausedHigh.status).toBe("waiting_on_dan");
    expect(pausedHigh.gate).toBe("usage");

    // Below pause line → job with writes off + feature branch, never development_grok
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: { planUsage: { autoPercentUsed: 5, apiPercentUsed: 2 } },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));

    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-muf",
        send: async () => ({
          id: "run-muf",
          stream: async function* () {},
          wait: async () => ({ status: "finished", result: "done" }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === "monofone" ? { path: repo } : undefined),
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

    try {
      const started = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
          ),
        ),
      ) as {
        status: string;
        branch: string;
        job: { id: string; branch: string; allowGitWrites?: boolean };
      };
      expect(started.status).toBe("started");
      expect(started.branch.startsWith("feature/")).toBe(true);
      expect(started.branch).not.toBe("development_grok");
      expect(started.job.allowGitWrites).toBeUndefined();
      const job = getCursorJob(started.job.id);
      expect(job?.branch).toBe(started.branch);
      expect(job?.branch).not.toBe("development_grok");
      expect(job?.allowGitWrites).not.toBe(true);
    } finally {
      delete process.env.CURSOR_API_KEY;
    }
  });
});

describe("QA3 / CQ2 advance Dan gates", () => {
  test("advance stops with waiting_on_dan at brief, spec, and plan; stage unchanged; mcp ledger row only", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const tools = buildMcpTools(featuresAll);
    const created = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_create!.execute({
            projectId: "monofone",
            title: "Gate floor",
            brief: "gates stay open",
          }),
        ),
      ),
    ) as { floor: { id: string; stage: string } };
    const floorId = created.floor.id;
    expect(created.floor.stage).toBe("feasibility");

    const beforeBrief = readEntries(floorId).length;
    const brief = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({ floorId }),
        ),
      ),
    ) as { status: string; gate: string; stage: string };
    expect(brief.status).toBe("waiting_on_dan");
    expect(brief.gate).toBe("brief");
    expect(getFloor(floorId)?.stage).toBe("feasibility");
    const afterBrief = readEntries(floorId);
    expect(afterBrief.length).toBe(beforeBrief + 1);
    expect(afterBrief.at(-1)?.actor.id).toBe("mcp");
    expect(afterBrief.at(-1)?.kind).toBe("note");

    // Move floor to spec1 / plan via store replace is out of scope for MCP —
    // approve brief via human UI path then advance once, then re-hit next gates.
    const token = await sessionCookie();
    const approveBrief = await uiWrite(
      `/api/factory/floors/${floorId}/dan-gates/brief`,
      token,
      {},
    );
    expect(approveBrief.status).toBe(200);
    markFinishedRun(floorId);
    const advancedToSpec = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({ floorId }),
        ),
      ),
    ) as { status: string; to?: string };
    expect(advancedToSpec.status).toBe("advanced");
    expect(getFloor(floorId)?.stage).toBe("spec1");

    const beforeSpec = readEntries(floorId).length;
    const stageBeforeSpec = getFloor(floorId)!.stage;
    const spec = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({ floorId }),
        ),
      ),
    ) as { status: string; gate: string };
    expect(spec.status).toBe("waiting_on_dan");
    expect(spec.gate).toBe("spec");
    expect(getFloor(floorId)?.stage).toBe(stageBeforeSpec);
    const afterSpec = readEntries(floorId);
    expect(afterSpec.length).toBe(beforeSpec + 1);
    expect(afterSpec.at(-1)?.actor.id).toBe("mcp");

    const specSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const approveSpec = await uiWrite(
      `/api/factory/floors/${floorId}/dan-gates/spec`,
      token,
      { sha: specSha },
    );
    expect(approveSpec.status).toBe(200);
    // Advance through intermediate stages until plan gate.
    for (let i = 0; i < 10; i++) {
      const cur = getFloor(floorId)!;
      if (cur.stage === "plan") break;
      markFinishedRun(floorId);
      const res = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_advance!.execute({ floorId }),
          ),
        ),
      ) as { status: string; gate?: string; to?: string };
      if (res.status === "waiting_on_dan") {
        // Should only be plan once we arrive; intermediate non-gated stages advance.
        expect(res.gate).toBe("plan");
        break;
      }
      expect(res.status).toBe("advanced");
    }
    // If we are not yet on plan (diamond1 in between), keep advancing.
    while (getFloor(floorId)!.stage !== "plan") {
      markFinishedRun(floorId);
      const res = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_advance!.execute({ floorId }),
          ),
        ),
      ) as { status: string };
      expect(res.status).toBe("advanced");
    }

    const beforePlan = readEntries(floorId).length;
    const plan = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({ floorId }),
        ),
      ),
    ) as { status: string; gate: string };
    expect(plan.status).toBe("waiting_on_dan");
    expect(plan.gate).toBe("plan");
    expect(getFloor(floorId)?.stage).toBe("plan");
    const afterPlan = readEntries(floorId);
    expect(afterPlan.length).toBe(beforePlan + 1);
    expect(afterPlan.at(-1)?.actor.id).toBe("mcp");
  });

  test("skipped or backward stage moves refused; no MCP approve/bypass path", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const tools = buildMcpTools(featuresAll);
    const created = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_create!.execute({
            projectId: "monofone",
            title: "Skip floor",
            brief: "no skip",
          }),
        ),
      ),
    ) as { floor: { id: string } };
    const floorId = created.floor.id;

    const skip = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({
            floorId,
            toStage: "build",
          }),
        ),
      ),
    ) as { status: string; reason?: string };
    expect(skip.status).toBe("refused");
    expect(String(skip.reason || "")).toMatch(/skip/i);
    expect(getFloor(floorId)?.stage).toBe("feasibility");

    // Real backward: approve brief, advance to spec1, then try feasibility.
    const token = await sessionCookie();
    const approveBrief = await uiWrite(
      `/api/factory/floors/${floorId}/dan-gates/brief`,
      token,
      {},
    );
    expect(approveBrief.status).toBe(200);
    markFinishedRun(floorId);
    const advanced = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({ floorId }),
        ),
      ),
    ) as { status: string; to?: string };
    expect(advanced.status).toBe("advanced");
    expect(getFloor(floorId)?.stage).toBe("spec1");
    const beforeBack = structuredClone(getFloor(floorId)!);
    const beforeBackLedger = readEntries(floorId).length;
    const back = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_advance!.execute({
            floorId,
            toStage: "feasibility",
          }),
        ),
      ),
    ) as { status: string; reason?: string; floor?: { stage: string; status: string } };
    expect(back.status).toBe("refused");
    expect(String(back.reason || "")).toMatch(/backward/i);
    const afterBack = getFloor(floorId)!;
    expect(afterBack.stage).toBe(beforeBack.stage);
    expect(afterBack.status).toBe(beforeBack.status);
    expect(afterBack.stage).toBe("spec1");
    const afterBackEntries = readEntries(floorId);
    expect(afterBackEntries.length).toBe(beforeBackLedger + 1);
    expect(afterBackEntries.at(-1)?.actor.id).toBe("mcp");
    expect(String(afterBackEntries.at(-1)?.evidenceNote || "")).toMatch(/backward/i);
    expect(afterBack.ledgerHead.seq).toBe(afterBackEntries.at(-1)!.seq);

    // Grep-style: no approve/bypass param on advance tool or lifecycle.
    const toolsSrc = readFileSync(
      join(import.meta.dir, "../../src/homebase_tools.ts"),
      "utf8",
    );
    const lifeSrc = readFileSync(
      join(import.meta.dir, "../../src/factory/lifecycle.ts"),
      "utf8",
    );
    const advanceBlock = toolsSrc.slice(
      toolsSrc.indexOf("homebase_factory_floor_advance"),
      toolsSrc.indexOf("homebase_factory_ledger_read"),
    );
    expect(advanceBlock).not.toMatch(/\bautoApprove\b|\bbypass\b|\bapproveGate\b|approve:\s*true/);
    expect(lifeSrc).not.toMatch(/\bautoApprove\b|\bbypass\s*[:=]|\bapproveGate\b/);
    expect(tools.homebase_factory_floor_advance!.parameters.properties).not.toHaveProperty(
      "approve",
    );
    expect(tools.homebase_factory_floor_advance!.parameters.properties).not.toHaveProperty(
      "bypass",
    );
    expect(tools.homebase_factory_approve_gate).toBeUndefined();
  });

  test("MCP vs UI parity: same Floor state for same create inputs", async () => {
    const repo = initRepo();
    const other = initRepo();
    upsertProjectFromInput({ path: other, id: "parity-ui", name: "Parity UI" });
    registerMonofone(repo);

    const tools = buildMcpTools(featuresAll);
    const viaMcp = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_create!.execute({
            projectId: "monofone",
            title: "Parity",
            brief: "same inputs",
          }),
        ),
      ),
    ) as { floor: { name: string; idea: string; workspaceProjectId?: string; stage: string } };

    const token = await sessionCookie();
    const viaUiRes = await uiWrite("/api/factory/floors", token, {
      workspaceProjectId: "parity-ui",
      title: "Parity",
      brief: "same inputs",
    });
    expect(viaUiRes.status).toBe(200);
    const viaUi = (await viaUiRes.json()) as {
      floor: { name: string; idea: string; workspaceProjectId?: string; stage: string };
    };

    expect(viaMcp.floor.name).toBe(viaUi.floor.name);
    expect(viaMcp.floor.idea).toBe(viaUi.floor.idea);
    expect(viaMcp.floor.stage).toBe(viaUi.floor.stage);
    expect(viaMcp.floor.workspaceProjectId).toBe("monofone");
    expect(viaUi.floor.workspaceProjectId).toBe("parity-ui");
  });
});

describe("CQ3 scope + tool count", () => {
  test("token without factory/status scope refused and nothing written; count is 154", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const before = listFloors().length;

    const noFactory = buildMcpTools({
      ...featuresAll,
      factory: false,
      status: true,
    });
    expect(noFactory.homebase_factory_floor_create).toBeUndefined();
    expect(noFactory.homebase_cursor_usage_get).toBeDefined();

    const noStatus = buildMcpTools({
      ...featuresAll,
      factory: true,
      status: false,
    });
    expect(noStatus.homebase_cursor_usage_get).toBeUndefined();
    expect(noStatus.homebase_factory_floor_create).toBeDefined();

    // Calling create without admin context refuses and writes nothing.
    const withFactory = buildMcpTools(featuresAll);
    let err: unknown;
    try {
      await withFactory.homebase_factory_floor_create!.execute({
        projectId: "monofone",
        title: "No auth",
        brief: "should fail",
      });
    } catch (e) {
      err = e;
    }
    expect((err as { status?: number }).status).toBe(403);
    expect(listFloors().length).toBe(before);

    const count = Object.keys(buildMcpTools(featuresAll)).length;
    expect(count).toBe(154);
    expect(MCP_TOOL_FEATURE.homebase_cursor_usage_get).toBe("status");
    expect(MCP_TOOL_FEATURE.homebase_factory_floor_create).toBe("factory");
    expect(MCP_TOOL_FEATURE.homebase_factory_floor_start).toBe("factory");
    expect(MCP_TOOL_FEATURE.homebase_factory_floor_advance).toBe("factory");
  });
});

describe("1.29.22 follow-up: usage override + refused start floor unchanged", () => {
  function stubHighUsage() {
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: {
          planUsage: {
            autoPercentUsed: DEFAULT_USAGE_PAUSE_PERCENT,
            apiPercentUsed: 1,
          },
        },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
  }

  function stubStartJob(repo: string) {
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-muf-ov",
        send: async () => ({
          id: "run-muf-ov",
          stream: async function* () {},
          wait: async () => ({ status: "finished", result: "done" }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === "monofone" || id.startsWith("muf-") ? { path: repo } : undefined),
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

  test("(a) refused start keeps stage/status/config; ledgerHead syncs; refusal deduped", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const floor = createFactoryFloor({
      projectId: "monofone",
      title: "Refuse floor",
      brief: "leave floor alone",
      actor: MCP_ACTOR,
    });
    const beforeFloor = structuredClone(getFloor(floor.id)!);
    const beforeLedger = readEntries(floor.id).length;
    stubHighUsage();
    const tools = buildMcpTools(featuresAll);
    const paused = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
        ),
      ),
    ) as { status: string; gate: string };
    expect(paused.status).toBe("waiting_on_dan");
    expect(paused.gate).toBe("usage");

    const afterFloor = getFloor(floor.id)!;
    // "Unchanged" covers stage, status, and config — not ledgerHead/updatedAt.
    expect(afterFloor.stage).toBe(beforeFloor.stage);
    expect(afterFloor.status).toBe(beforeFloor.status);
    expect(afterFloor.settings).toEqual(beforeFloor.settings);
    expect(afterFloor.name).toBe(beforeFloor.name);
    expect(afterFloor.idea).toBe(beforeFloor.idea);
    expect(afterFloor.workspaceProjectId).toBe(beforeFloor.workspaceProjectId);

    const entries = readEntries(floor.id);
    expect(entries.length).toBe(beforeLedger + 1);
    const row = entries.at(-1)!;
    expect(row.actor.id).toBe("mcp");
    expect(row.kind).toBe("note");
    expect(String(row.evidenceNote || "")).not.toMatch(/Start paused/i);
    expect(String(row.evidenceNote || "")).toMatch(/refused|waiting on Dan/i);
    expect((row.data as { refused?: boolean } | undefined)?.refused).toBe(true);
    expect(afterFloor.ledgerHead).toEqual({ seq: row.seq, hash: row.hash });
    expect(afterFloor.updatedAt).toBeGreaterThanOrEqual(beforeFloor.updatedAt);

    // Consecutive identical refusals are capped (no second row).
    const paused2 = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
        ),
      ),
    ) as { status: string };
    expect(paused2.status).toBe("waiting_on_dan");
    expect(readEntries(floor.id).length).toBe(beforeLedger + 1);
    expect(getFloor(floor.id)!.ledgerHead).toEqual(afterFloor.ledgerHead);
  });

  test("(b) after Dan UI usage approval, same MCP start succeeds", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const floor = createFactoryFloor({
      projectId: "monofone",
      title: "Override floor",
      brief: "dan approves usage",
      actor: MCP_ACTOR,
    });
    stubHighUsage();
    const tools = buildMcpTools(featuresAll);

    const refused = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
        ),
      ),
    ) as { status: string };
    expect(refused.status).toBe("waiting_on_dan");

    const token = await sessionCookie();
    const approve = await uiWrite(
      `/api/factory/floors/${floor.id}/dan-gates/usage`,
      token,
      {},
    );
    expect(approve.status).toBe(200);
    expect(hasUsageOverride(floor.id)).toBe(true);

    stubStartJob(repo);
    try {
      const started = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
          ),
        ),
      ) as { status: string; job: { id: string }; branch: string };
      expect(started.status).toBe("started");
      expect(started.branch.startsWith("feature/")).toBe(true);
      expect(getCursorJob(started.job.id)?.allowGitWrites).not.toBe(true);
    } finally {
      delete process.env.CURSOR_API_KEY;
    }
  });

  test("(c) MCP cannot create/change/pass the usage override; nothing written", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const floor = createFactoryFloor({
      projectId: "monofone",
      title: "No MCP override",
      brief: "mcp cannot set it",
      actor: MCP_ACTOR,
    });
    const beforeFloor = structuredClone(getFloor(floor.id)!);
    const beforeLedger = readEntries(floor.id);
    const beforeOverrideEntries = beforeLedger.filter(
      (e) =>
        e.kind === "signoff" &&
        String((e.data as { role?: string } | undefined)?.role || "") === "usage",
    ).length;

    const tools = buildMcpTools(featuresAll);
    expect(tools.homebase_factory_floor_start!.parameters.properties).not.toHaveProperty(
      "usageOverride",
    );
    expect(tools.homebase_factory_floor_start!.parameters.properties).not.toHaveProperty(
      "override",
    );
    expect(tools.homebase_factory_floor_start!.parameters.properties).not.toHaveProperty(
      "approve",
    );
    expect(tools.homebase_factory_approve_gate).toBeUndefined();
    expect(tools.homebase_factory_usage_override).toBeUndefined();

    stubHighUsage();
    // Extra params must be ignored — still waiting_on_dan, no override written.
    const paused = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({
            floorId: floor.id,
            usageOverride: true,
            override: true,
            approve: true,
            bypass: true,
            gate: "usage",
          } as never),
        ),
      ),
    ) as { status: string };
    expect(paused.status).toBe("waiting_on_dan");
    expect(hasUsageOverride(floor.id)).toBe(false);

    let mcpApproveErr: unknown;
    try {
      approveDanGate({
        floorId: floor.id,
        gate: "usage",
        actor: MCP_ACTOR,
      });
    } catch (e) {
      mcpApproveErr = e;
    }
    expect((mcpApproveErr as { status?: number }).status).toBe(403);
    expect(hasUsageOverride(floor.id)).toBe(false);

    const afterOverrideEntries = readEntries(floor.id).filter(
      (e) =>
        e.kind === "signoff" &&
        String((e.data as { role?: string } | undefined)?.role || "") === "usage",
    );
    expect(afterOverrideEntries.length).toBe(beforeOverrideEntries);

    // Override itself must write nothing (no signoff). Refusal may sync ledgerHead.
    const afterFloor = getFloor(floor.id)!;
    expect(afterFloor.stage).toBe(beforeFloor.stage);
    expect(afterFloor.status).toBe(beforeFloor.status);
    expect(afterFloor.settings).toEqual(beforeFloor.settings);
    expect(hasUsageOverride(floor.id)).toBe(false);
  });

  test("(d) usage override applies to that Floor only", async () => {
    const repoA = initRepo();
    const repoB = initRepo();
    upsertProjectFromInput({ path: repoA, id: "muf-a", name: "Floor A" });
    upsertProjectFromInput({ path: repoB, id: "muf-b", name: "Floor B" });
    const floorA = createFactoryFloor({
      projectId: "muf-a",
      title: "Floor A",
      brief: "has override",
      actor: MCP_ACTOR,
    });
    const floorB = createFactoryFloor({
      projectId: "muf-b",
      title: "Floor B",
      brief: "no override",
      actor: MCP_ACTOR,
    });

    const token = await sessionCookie();
    const approveA = await uiWrite(
      `/api/factory/floors/${floorA.id}/dan-gates/usage`,
      token,
      {},
    );
    expect(approveA.status).toBe(200);
    expect(hasUsageOverride(floorA.id)).toBe(true);
    expect(hasUsageOverride(floorB.id)).toBe(false);

    stubHighUsage();
    const tools = buildMcpTools(featuresAll);
    stubStartJob(repoA);
    // Point getProject at both repos for start on A.
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => {
        if (id === "muf-a") return { path: repoA };
        if (id === "muf-b") return { path: repoB };
        return undefined;
      },
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: async (pid, opts) => {
        await startCursorRun(pid, opts);
      },
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => ["composer-2.5"],
    });

    try {
      const startedA = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_start!.execute({ floorId: floorA.id }),
          ),
        ),
      ) as { status: string };
      expect(startedA.status).toBe("started");

      const beforeB = structuredClone(getFloor(floorB.id)!);
      const pausedB = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_start!.execute({ floorId: floorB.id }),
          ),
        ),
      ) as { status: string; gate: string };
      expect(pausedB.status).toBe("waiting_on_dan");
      expect(pausedB.gate).toBe("usage");
      const afterB = getFloor(floorB.id)!;
      expect(afterB.stage).toBe(beforeB.stage);
      expect(afterB.status).toBe(beforeB.status);
      expect(afterB.settings).toEqual(beforeB.settings);
      expect(hasUsageOverride(floorB.id)).toBe(false);
    } finally {
      delete process.env.CURSOR_API_KEY;
    }
  });
});

describe("CQ4 no copied logic / no new deps / gitleaks fixtures", () => {
  test("new tools call usageOverview and lifecycle; package deps unchanged shape", () => {
    const toolsSrc = readFileSync(
      join(import.meta.dir, "../../src/homebase_tools.ts"),
      "utf8",
    );
    expect(toolsSrc).toMatch(/cursorUsageGet/);
    expect(toolsSrc).toMatch(/factoryFloorCreatePayload/);
    expect(toolsSrc).toMatch(/factoryFloorStartPayload/);
    expect(toolsSrc).toMatch(/factoryFloorAdvancePayload/);

    const lifeSrc = readFileSync(
      join(import.meta.dir, "../../src/factory/lifecycle.ts"),
      "utf8",
    );
    expect(lifeSrc).toMatch(/createFloor\(/);
    expect(lifeSrc).toMatch(/startCursorJob\(/);
    expect(lifeSrc).toMatch(/cursorUsageGet|readUsagePausePercent/);

    // No duplicated usageOverview body in homebase_tools.
    expect(toolsSrc).not.toMatch(/collectHomebaseUsage/);
    expect(toolsSrc).not.toMatch(/fetchCursorSpending/);

    const pkgPath = join(import.meta.dir, "../../../package.json");
    // Root may be server/package.json depending on layout.
    let pkgRaw = "";
    try {
      pkgRaw = readFileSync(pkgPath, "utf8");
    } catch {
      pkgRaw = readFileSync(join(import.meta.dir, "../../package.json"), "utf8");
    }
    const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies || {}).not.toHaveProperty("mcp-usage-floor");

    // Production must not export floorStartJob / usageOverviewOverride / usageOverviewPort test hooks.
    expect(lifeSrc).not.toMatch(/\bfloorStartJob\b/);
    expect(lifeSrc).not.toMatch(/\bDEFAULT_BRANCH\b|\bUSAGE_PAUSE_LINE\b/);
    const usageSrc = readFileSync(
      join(import.meta.dir, "../../src/usage_stats.ts"),
      "utf8",
    );
    expect(usageSrc).not.toMatch(
      /usageOverviewOverride|_setUsageOverviewForTests|usageOverviewPort/,
    );
    const spendSrc = readFileSync(
      join(import.meta.dir, "../../src/cursor_spending.ts"),
      "utf8",
    );
    expect(spendSrc).not.toMatch(/_setCursorSpendingCacheForTests/);
  });
});

describe("QA gaps: UI routes, stale gate, usage pause setting", () => {
  function stubLowUsage() {
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: { planUsage: { autoPercentUsed: 5, apiPercentUsed: 2 } },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
  }

  function stubStartJob(repo: string) {
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-ui-src",
        send: async () => ({
          id: "run-ui-src",
          stream: async function* () {},
          wait: async () => ({ status: "finished", result: "done" }),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === "monofone" ? { path: repo } : undefined),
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

  test("UI start/advance routes; UI start ledger/job source is dan", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const token = await sessionCookie();
    const createRes = await uiWrite("/api/factory/floors", token, {
      workspaceProjectId: "monofone",
      title: "UI start floor",
      brief: "ui source dan",
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { floor: { id: string } };
    const floorId = created.floor.id;

    stubLowUsage();
    stubStartJob(repo);
    try {
      const startRes = await uiWrite(`/api/factory/floors/${floorId}/start`, token, {});
      expect(startRes.status).toBe(200);
      const started = (await startRes.json()) as {
        status: string;
        job: { id: string; source?: string };
      };
      expect(started.status).toBe("started");
      expect(started.job.source).toBe("dan");
      expect(getCursorJob(started.job.id)?.source).toBe("dan");
      const startRow = readEntries(floorId).at(-1)!;
      expect((startRow.data as { source?: string } | undefined)?.source).toBe("dan");
    } finally {
      delete process.env.CURSOR_API_KEY;
    }

    const advanceRes = await uiWrite(`/api/factory/floors/${floorId}/advance`, token, {});
    expect(advanceRes.status).toBe(200);
    const advanced = (await advanceRes.json()) as {
      status: string;
      gate?: string;
      stage?: string;
    };
    expect(advanced).toMatchObject({
      status: "waiting_on_dan",
      gate: "brief",
      stage: "feasibility",
    });
  });

  test("stale usage cache makes Floor start waiting_on_dan (UNKNOWN)", async () => {
    const repo = initRepo();
    registerMonofone(repo);
    const floor = createFactoryFloor({
      projectId: "monofone",
      title: "Stale gate",
      brief: "stale is unknown",
      actor: MCP_ACTOR,
    });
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
    setPeekCache({
      at: cachedAt,
      data: staleSpend,
    });
    const tools = buildMcpTools(featuresAll);
    const viaGet = await usageStats.cursorUsageGet({ refresh: true });
    expect(viaGet).toMatchObject({
      status: "stale",
      stale: true,
      timestamp: cachedAt,
    });
    expect(
      (viaGet as { spending?: { cursorModels?: { percent?: number } } }).spending
        ?.cursorModels?.percent,
    ).toBe(12);

    const paused = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
        ),
      ),
    ) as { status: string; gate: string; reason?: string };
    expect(paused.status).toBe("waiting_on_dan");
    expect(paused.gate).toBe("usage");
    expect(String(paused.reason || "")).toMatch(/stale/i);
    expect(getFloor(floor.id)?.stage).toBe("feasibility");
  }, 20_000);

  test("both public start paths refuse at or above the line, on UNKNOWN, and on stale; floor unchanged; no repeat ledger row", async () => {
    const tools = buildMcpTools(featuresAll);
    const token = await sessionCookie();
    let n = 0;

    function makeFloor(title: string) {
      n += 1;
      const id = `gate-path-${n}`;
      const repo = tempProjectDir();
      upsertProjectFromInput({ path: repo, id, name: id });
      return createFactoryFloor({
        projectId: id,
        title,
        brief: title,
        actor: MCP_ACTOR,
      });
    }

    async function mcpStart(floorId: string) {
      return JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_start!.execute({ floorId }),
          ),
        ),
      ) as { status: string; gate: string };
    }

    async function httpStart(floorId: string) {
      const res = await uiWrite(`/api/factory/floors/${floorId}/start`, token, {});
      expect(res.status).toBe(200);
      return (await res.json()) as { status: string; gate: string };
    }

    async function assertRefused(
      label: string,
      start: (floorId: string) => Promise<{ status: string; gate: string }>,
    ) {
      const floor = makeFloor(label);
      const before = getFloor(floor.id)!;
      const beforeLen = readEntries(floor.id).length;
      const first = await start(floor.id);
      expect(first.status).toBe("waiting_on_dan");
      expect(first.gate).toBe("usage");
      const after = getFloor(floor.id)!;
      expect(after.stage).toBe(before.stage);
      expect(after.status).toBe(before.status);
      expect(after.name).toBe(before.name);
      expect(after.idea).toBe(before.idea);
      expect(after.settings).toEqual(before.settings);
      expect(readEntries(floor.id).length).toBe(beforeLen + 1);
      const head = after.ledgerHead;
      const second = await start(floor.id);
      expect(second.status).toBe("waiting_on_dan");
      expect(second.gate).toBe("usage");
      expect(readEntries(floor.id).length).toBe(beforeLen + 1);
      expect(getFloor(floor.id)!.ledgerHead).toEqual(head);
      expect(getFloor(floor.id)!.stage).toBe(before.stage);
    }

    setPeekCache(null);
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: {
          planUsage: {
            autoPercentUsed: DEFAULT_USAGE_PAUSE_PERCENT,
            apiPercentUsed: 1,
          },
        },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
    await assertRefused("mcp at line", mcpStart);
    await assertRefused("http at line", httpStart);

    setPeekCache(null);
    setUsageOverview(async () => {
      throw new Error("no session");
    });
    await assertRefused("mcp unknown", mcpStart);
    await assertRefused("http unknown", httpStart);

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
    await assertRefused("mcp stale", mcpStart);
    await assertRefused("http stale", httpStart);
    setSystemTime();
  });

  test("usage pause percent is Dan-only UI setting (default 40); MCP cannot set it", async () => {
    expect(loadUsagePause()).toEqual({
      status: "ok",
      percent: DEFAULT_USAGE_PAUSE_PERCENT,
    });
    const token = await sessionCookie();
    const getRes = await uiWriteMethod("GET", "/api/factory/usage-pause", token);
    expect(getRes.status).toBe(200);
    const got = (await getRes.json()) as {
      status: string;
      percent: number;
      default: number;
    };
    expect(got.status).toBe("ok");
    expect(got.percent).toBe(40);
    expect(got.default).toBe(40);

    const putRes = await uiWriteMethod("PUT", "/api/factory/usage-pause", token, {
      percent: 55,
    });
    expect(putRes.status).toBe(200);
    expect(loadUsagePause()).toEqual({ status: "ok", percent: 55 });

    const { mintMcpToken } = await import("../../src/mcp_server");
    const mcp = mintMcpToken("usage-pause-mcp-refuse");
    const beforeMcp = loadUsagePause();
    const mcpPut = await app.request(
      new Request("http://127.0.0.1/api/factory/usage-pause", {
        method: "PUT",
        headers: {
          authorization: `Bearer ${mcp.token}`,
          "content-type": "application/json",
          origin: "http://127.0.0.1",
        },
        body: JSON.stringify({ percent: 99 }),
      }),
    );
    expect(mcpPut.status).toBe(403);
    expect(loadUsagePause()).toEqual(beforeMcp);
    expect(loadUsagePause()).not.toEqual({ status: "ok", percent: 99 });

    const tools = buildMcpTools(featuresAll);
    expect(tools.homebase_factory_usage_pause_set).toBeUndefined();
    expect(tools.homebase_set_usage_pause).toBeUndefined();

    // MCP start respects the saved pause line.
    const repo = initRepo();
    registerMonofone(repo);
    const floor = createFactoryFloor({
      projectId: "monofone",
      title: "Pause setting",
      brief: "respects 55",
      actor: MCP_ACTOR,
    });
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: {
          planUsage: { autoPercentUsed: 50, apiPercentUsed: 1 },
        },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
    // 50 < 55 → should start if we had job deps; first assert not waiting for usage.
    // With pause at 55, 50 is under — waiting only if UNKNOWN. Stub is ok.
    stubStartJob(repo);
    try {
      const started = JSON.parse(
        String(
          await asAdmin(() =>
            tools.homebase_factory_floor_start!.execute({ floorId: floor.id }),
          ),
        ),
      ) as { status: string };
      expect(started.status).toBe("started");
    } finally {
      delete process.env.CURSOR_API_KEY;
    }

    // Reset pause to 40; 50% usage must wait on Dan.
    saveUsagePausePercent(40);
    const repo2 = initRepo();
    upsertProjectFromInput({ path: repo2, id: "pause-b", name: "Pause B" });
    const floor2 = createFactoryFloor({
      projectId: "pause-b",
      title: "Pause default",
      brief: "40 blocks 50",
      actor: MCP_ACTOR,
    });
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: {
          planUsage: { autoPercentUsed: 50, apiPercentUsed: 1 },
        },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
    const paused = JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId: floor2.id }),
        ),
      ),
    ) as { status: string; gate: string; reason?: string };
    expect(paused.status).toBe("waiting_on_dan");
    expect(paused.gate).toBe("usage");
    expect(String(paused.reason || "")).toMatch(/50%|pause line 40%/i);
  }, 20_000);
});

describe("corrupt usage pause file → UNKNOWN / waiting_on_dan (no silent 40)", () => {
  const cases: Array<{ name: string; body: string; reason: RegExp }> = [
    { name: "bad JSON", body: "{not-json\n", reason: /bad JSON/i },
    { name: "wrong version", body: '{"version":2,"percent":40}\n', reason: /wrong version/i },
    { name: "string percent", body: '{"version":1,"percent":"40"}\n', reason: /string/i },
    { name: "out of range", body: '{"version":1,"percent":140}\n', reason: /out of range/i },
    { name: "empty", body: "\n", reason: /empty/i },
  ];

  function writePause(body: string) {
    const path = usagePauseSettingsPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode: 0o600 });
  }

  function stubLowUsageOverview() {
    setUsageOverview(async () => ({
      spending: mapCursorSpending({
        period: { planUsage: { autoPercentUsed: 5, apiPercentUsed: 1 } },
        plan: { planInfo: { planName: "Ultra" } },
        summary: { individualUsage: { onDemand: { enabled: false } } },
        hard: { noUsageBasedAllowed: true },
      }),
      homebase: {} as never,
      cursor: {} as never,
      ai: {} as never,
      projects: 1,
      generatedAt: Date.now(),
    }));
  }

  async function startPaused(floorId: string) {
    const tools = buildMcpTools(featuresAll);
    return JSON.parse(
      String(
        await asAdmin(() =>
          tools.homebase_factory_floor_start!.execute({ floorId }),
        ),
      ),
    ) as { status: string; gate: string; reason?: string };
  }

  for (const c of cases) {
    test(`${c.name}: logged and start → waiting_on_dan`, async () => {
      const warns: string[] = [];
      warnSpies.push(
        spyOn(consoleLog, "logWarn").mockImplementation((msg: string) => {
          warns.push(String(msg));
        }),
      );
      writePause(c.body);
      const loaded = loadUsagePause();
      expect(loaded.status).toBe("UNKNOWN");
      expect(String((loaded as { reason?: string }).reason || "")).toMatch(c.reason);
      expect(warns.some((w) => /usage pause file corrupt/i.test(w))).toBe(true);
      // Must not silently fall back to 40 for the gate path.
      expect(loaded).not.toEqual({ status: "ok", percent: 40 });

      const repo = tempProjectDir();
      expect(existsSync(join(repo, ".git"))).toBe(false);
      expect(usagePauseSettingsPath().startsWith(tmpdir())).toBe(true);
      registerMonofone(repo);
      const floor = createFactoryFloor({
        projectId: "monofone",
        title: `Corrupt ${c.name}`,
        brief: "pause corrupt",
        actor: MCP_ACTOR,
      });
      stubLowUsageOverview();
      const paused = await startPaused(floor.id);
      expect(paused.status).toBe("waiting_on_dan");
      expect(paused.gate).toBe("usage");
      expect(String(paused.reason || "")).toMatch(/corrupt|pause/i);
      expect(getFloor(floor.id)?.stage).toBe("feasibility");
    });
  }

  const required: Array<{
    name: string;
    prepare: () => void;
    reason: RegExp;
  }> = [
    {
      name: "non-object JSON array",
      prepare: () => writePause("[1,2,3]\n"),
      reason: /not an object/i,
    },
    {
      name: "non-object JSON number",
      prepare: () => writePause("40\n"),
      reason: /not an object/i,
    },
    {
      name: "non-integer percent 40.5",
      prepare: () => writePause('{"version":1,"percent":40.5}\n'),
      reason: /integer/i,
    },
    {
      name: "missing percent key",
      prepare: () => writePause('{"version":1}\n'),
      reason: /percent missing/i,
    },
    {
      name: "unreadable file (directory at path)",
      prepare: () => {
        const path = usagePauseSettingsPath();
        mkdirSync(dirname(path), { recursive: true });
        try {
          unlinkSync(path);
        } catch {
          /* missing ok */
        }
        try {
          rmSync(path, { recursive: true, force: true });
        } catch {
          /* missing ok */
        }
        mkdirSync(path, { recursive: true });
      },
      reason: /file unreadable/i,
    },
  ];

  for (const c of required) {
    test(`${c.name}: logs once, start → waiting_on_dan, Floor unchanged`, async () => {
      const warns: string[] = [];
      warnSpies.push(
        spyOn(consoleLog, "logWarn").mockImplementation((msg: string) => {
          warns.push(String(msg));
        }),
      );
      c.prepare();
      stubLowUsageOverview();
      const repo = tempProjectDir();
      expect(existsSync(join(repo, ".git"))).toBe(false);
      expect(usagePauseSettingsPath().startsWith(tmpdir())).toBe(true);
      registerMonofone(repo);
      const floor = createFactoryFloor({
        projectId: "monofone",
        title: `Required corrupt ${c.name}`,
        brief: "pause corrupt required",
        actor: MCP_ACTOR,
      });
      const stageBefore = getFloor(floor.id)?.stage;
      expect(stageBefore).toBe("feasibility");

      const paused = await startPaused(floor.id);
      const corruptLogs = warns.filter((w) => /usage pause file corrupt/i.test(w));
      expect(corruptLogs).toHaveLength(1);
      expect(corruptLogs[0] || "").toMatch(c.reason);
      expect(paused.status).toBe("waiting_on_dan");
      expect(paused.gate).toBe("usage");
      expect(getFloor(floor.id)?.stage).toBe(stageBefore);

      const token = await sessionCookie();
      const getRes = await uiWriteMethod("GET", "/api/factory/usage-pause", token);
      expect(getRes.status).toBe(200);
      const got = (await getRes.json()) as Record<string, unknown>;
      expect(got.status).toBe("UNKNOWN");
      expect(got.note).toBe("file unreadable");
      expect(got).not.toHaveProperty("percent");
      expect(got.percent).toBeUndefined();
    });
  }

});
