import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  _setRecursiveReportDirForTests,
  _setRecursiveRolesForTests,
  _setRecursiveSettingsForTests,
  _setRecursiveWorkRootForTests,
  _setRecursiveMinBudgetForTests,
  approveRecursiveChecklist,
  cancelCursorJob,
  getCursorJob,
  getRecursivePendingChecklist,
  getRecursiveChecklistView,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { createStubRoles, type StubScript } from "../../src/recursive/stub";
import { DEFAULT_SETTINGS, loadRecursiveSettings, mergeRecursiveSettings, saveRecursiveSettings } from "../../src/recursive/settings";
import * as tools from "../../src/homebase_tools";
import { setTraceMirrorConsole } from "../../src/trace";
import { makeFixture, sh, type Fixture } from "./_recursive_fixture";

setTraceMirrorConsole(false);

let fx: Fixture;
let reportDir: string;
let agentRunnerCalls: CursorJobRunOpts[] = [];
let script: StubScript = {};
let tabs: Array<{ id: string; running: boolean; messages: unknown[]; title: string; cwd: string }> = [];
let createdChats = 0;
let captured: Array<{ headers: Record<string, string>; body: any }> = [];
let server: ReturnType<typeof Bun.serve>;

const CHECK3 = {
  items: [{ text: "tests pass" }, { text: "build ok" }, { text: "matches prompt" }],
  allowedPaths: ["src/a.ts"],
};
const okWorker = { writes: { "src/a.ts": "export const a = 2;\n" } };

beforeEach(() => {
  fx = makeFixture();
  reportDir = mkdtempSync(join(tmpdir(), "hb-rec-reports-"));
  agentRunnerCalls = [];
  captured = [];
  script = { checklist: CHECK3, worker: [okWorker], reviewer: [{}] };
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      captured.push({ headers: Object.fromEntries(req.headers), body: await req.json() });
      return new Response("ok");
    },
  });
  let tabSeq = 0;
  tabs = [{ id: "web-chat", running: false, messages: [], title: "web", cwd: "" }];
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === "demo" ? { path: fx.repo } : undefined),
    createChat: ((_p: string, o: { title?: string; cwd?: string }) => {
      createdChats++;
      const t = { id: `chat-${++tabSeq}`, running: false, messages: [], title: o.title || "", cwd: o.cwd || "" };
      tabs.push(t);
      return t;
    }) as never,
    workspace: (() => ({ tabs })) as never,
    runner: async (_p, o) => {
      agentRunnerCalls.push(o);
    },
    validateModel: async (m) => {
      if (m && m !== "auto" && m !== "composer-2" && m !== "composer-2.5" && m !== "other-model") throw new Error(`Unknown Cursor model "${m}"`);
    },
    lastRunError: () => undefined,
    modelIds: async () => ["auto", "composer-2", "other-model"],
  });
  _setRecursiveRolesForTests((ctx) => createStubRoles(script, { repoCwd: ctx.cwd }).roles);
  _setRecursiveWorkRootForTests(fx.workRoot);
  _setRecursiveMinBudgetForTests(3_600_000);
  _setRecursiveReportDirForTests(reportDir);
  _setRecursiveSettingsForTests(() => structuredClone(DEFAULT_SETTINGS));
  _resetCursorJobsForTests();
});
afterEach(() => {
  server.stop(true);
  _setCursorJobDepsForTests(null);
  _setRecursiveRolesForTests(null);
  _setRecursiveWorkRootForTests(undefined);
  _setRecursiveMinBudgetForTests(undefined);
  _setRecursiveReportDirForTests(null);
  _setRecursiveSettingsForTests(null);
  _resetCursorJobsForTests();
  fx.cleanup();
});


async function waitStatus(id: string, pred: (s: string) => boolean) {
  for (let i = 0; i < 200 && !pred(getCursorJob(id)!.status); i++) await Bun.sleep(25);
  return getCursorJob(id)!;
}

describe("MCP: checklist get / approve (requireChecklistApproval)", () => {
  const mcp = () => tools.buildMcpTools({ ...tools.MCP_FEATURE_DEFAULTS, projects: true });
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(String(await mcp()[name]!.execute(args)));

  // Approval is a human action: the function the auth-gated UI route calls (never an AI/MCP tool).
  const approve = async (jobId: string, edits?: Parameters<typeof approveRecursiveChecklist>[1]) => approveRecursiveChecklist(jobId, edits);

  test("read tool is registered (projects permission); the approve tool is NOT a tool on any AI/MCP surface; job tool carries the approval params", () => {
    expect(tools.MCP_TOOL_FEATURE.homebase_cursor_job_checklist).toBe("projects");
    const m = mcp();
    expect(m.homebase_cursor_job_checklist).toBeDefined();
    for (const surface of ["cursor", "mcp"] as const) {
      const names = tools.listHomebaseToolNames(surface);
      expect(names).not.toContain("homebase_cursor_job_approve_checklist");
      expect(names).not.toContain("homebase_cursor_job_recheck");
      expect(names).not.toContain("homebase_cursor_job_force_done");
      expect(names).not.toContain("homebase_cursor_job_edit_checklist");
      expect(names.filter((n) => /approve|force_done|recheck|edit_checklist/.test(n))).toEqual([]);
      expect(Object.keys(tools.buildHomebaseTools("p", false, {}, surface)).some((n) => /approve|force_done|recheck|edit_checklist/.test(n))).toBe(false);
    }
    for (const n of ["homebase_cursor_job_approve_checklist", "homebase_cursor_job_recheck", "homebase_cursor_job_force_done", "homebase_cursor_job_edit_checklist"]) {
      expect(tools.AI_DENIED_TOOL_SET.has(n)).toBe(true);
    }
    expect(m.homebase_cursor_job_approve_checklist).toBeUndefined();
    const props = (m.homebase_cursor_job!.parameters as { properties: Record<string, unknown> }).properties;
    expect(props.requireChecklistApproval).toBeDefined();
    expect(props.checklistApprovalTimeoutMinutes).toBeDefined();
  });

  test("status shows awaiting approval + deadline; invalid edit is refused and the wait continues; valid edit locks and runs", async () => {
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 0, recursive: { requireChecklistApproval: true } });
    await Bun.sleep(150);
    const st = getCursorJob(j.id)!;
    expect(st.status).toBe("running");
    expect(st.recursive!.awaitingApproval!.deadline).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(st.recursive!.locked).toBe(false);
    const view = getRecursiveChecklistView(j.id);
    expect(view).toMatchObject({ ok: true, awaitingApproval: true, locked: false });
    expect((view as { items: Array<{ scopeGuard?: boolean }> }).items.some((i) => i.scopeGuard)).toBe(true);

    const bad = await approve(j.id, { items: [{ text: "   " }, { text: "" }] });
    expect(bad.ok).toBe(false);
    expect(getRecursivePendingChecklist(j.id)).not.toBeNull(); // still waiting
    expect(getCursorJob(j.id)!.status).toBe("running");

    const ok = await approve(j.id, {
      items: [{ text: "edited a" }, { text: "edited b", kind: "MANUAL" }, { text: "edited c" }],
      allowedPaths: ["src/a.ts"],
    });
    expect(ok.ok).toBe(true);
    const done = await waitStatus(j.id, (s) => s !== "running");
    expect(done.recursive!.locked).toBe(true);
    expect(done.recursive!.awaitingApproval).toBeUndefined();
    expect(done.recursive!.items.map((i) => i.text)).toContain("edited a");
    expect(done.recursive!.items.some((i) => i.scopeGuard)).toBe(true); // scope item cannot be removed by an edit
    // a second approve is refused (already locked)
    expect((await approve(j.id)).ok).toBe(false);
  });

  test("approve without edits locks the proposed checklist as is", async () => {
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 0, recursive: { requireChecklistApproval: true } });
    await Bun.sleep(150);
    expect((await approve(j.id)).ok).toBe(true);
    const done = await waitStatus(j.id, (s) => s !== "running");
    expect(done.status).toBe("done");
  });

  test("approval timeout: job ends needs_you / approval_timeout, no worker, approve afterwards is refused", async () => {
    const j = await startCursorJob({
      projectId: "demo",
      prompt: "p",
      mode: "recursive",
      waitMs: 0,
      recursive: { requireChecklistApproval: true, checklistApprovalTimeoutMinutes: 0.002 }, // ~120ms
    });
    const done = await waitStatus(j.id, (s) => s !== "running");
    expect(done.status).toBe("needs_you");
    expect(done.recursive).toMatchObject({ status: "needs_you", reason: "approval_timeout" });
    expect(done.recursive!.plainReason).toContain("approval timeout");
    expect(done.recursive!.awaitingApproval).toBeUndefined();
    expect(done.recursive!.locked).toBe(false);
    const res = await approve(j.id);
    expect(res.ok).toBe(false);
  });

  test("cancel while waiting for approval ends the job cancelled", async () => {
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 0, recursive: { requireChecklistApproval: true } });
    await Bun.sleep(150);
    await cancelCursorJob({ projectId: "demo", jobId: j.id });
    expect(getCursorJob(j.id)!.status).toBe("cancelled");
  });
});

describe("web chat: Recursive on an EXISTING chat tab", () => {
  test("job reuses the chat (no new chat is created); busy or unknown chats are refused", async () => {
    const before = createdChats;
    const j = await startCursorJob({ projectId: "demo", prompt: "Change src/a.ts to export 2", mode: "recursive", chatId: "web-chat", source: "web", waitMs: 20_000 });
    expect(j.chatId).toBe("web-chat");
    expect(j.source).toBe("web");
    expect(createdChats).toBe(before);
    expect(j.status).toBe("done");
    await expect(startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", chatId: "nope", source: "web" })).rejects.toThrow("chat not found");
    tabs[0]!.running = true;
    await expect(startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", chatId: "web-chat", source: "web" })).rejects.toThrow("already running");
    tabs[0]!.running = false;
  });

  test("chatId is ignored for non-recursive modes (MCP behavior unchanged: a new chat is created)", async () => {
    const before = createdChats;
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "agent", chatId: "web-chat", waitMs: 0 });
    expect(createdChats).toBe(before + 1);
    expect(j.chatId).not.toBe("web-chat");
    await cancelCursorJob({ projectId: "demo", jobId: j.id }).catch(() => {});
  });

  test("one job per project: a second recursive launch while one runs is refused", async () => {
    script = { checklist: CHECK3, worker: [{ ...okWorker, delayMs: 800 }], reviewer: [{}] };
    const j = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", chatId: "web-chat", source: "web", waitMs: 0 });
    await expect(startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", chatId: "web-chat", source: "web" })).rejects.toThrow();
    await cancelCursorJob({ projectId: "demo", jobId: j.id });
  });
});

describe("settings (AC13, AC16 server side)", () => {
  test("validation: bad values are refused with a message; good ones merge; guard has no setting", () => {
    expect(() => mergeRecursiveSettings(DEFAULT_SETTINGS, { maxRounds: 9 })).toThrow("maxRounds");
    expect(() => mergeRecursiveSettings(DEFAULT_SETTINGS, { strictness: "nope" })).toThrow("strictness");
    expect(() => mergeRecursiveSettings(DEFAULT_SETTINGS, { stuckRule: "yes" })).toThrow("stuckRule");
    expect(() => mergeRecursiveSettings(DEFAULT_SETTINGS, { evidence: { telepathy: true } })).toThrow("unknown evidence");
    expect(() => mergeRecursiveSettings(DEFAULT_SETTINGS, { checklistApprovalTimeoutHours: 0 })).toThrow();
    expect(() => mergeRecursiveSettings(DEFAULT_SETTINGS, { profile: { default: "x" } })).toThrow("array");
    const m = mergeRecursiveSettings(DEFAULT_SETTINGS, {
      maxRounds: 2,
      strictness: "strict",
      requireChecklistApproval: true,
      evidence: { screenshot: false },
      profile: { default: ["a"], projects: { demo: ["only demo"] } },
      reviewerReadOnlyCommands: false, // unknown key: ignored, there is no such setting
      guardDisabled: true,
    });
    expect(m.maxRounds).toBe(2);
    expect(m.evidence.screenshot).toBe(false);
    expect(m.evidence.tests).toBe(true);
    expect((m as unknown as Record<string, unknown>).reviewerReadOnlyCommands).toBeUndefined();
    expect((m as unknown as Record<string, unknown>).guardDisabled).toBeUndefined();
    expect(DEFAULT_SETTINGS.maxRounds).toBe(3); // base is not mutated
  });

  test("save/load round trip; settings apply to the NEXT job; MCP params override them", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "hb-rec-set-")), "recursive_settings.json");
    saveRecursiveSettings(mergeRecursiveSettings(DEFAULT_SETTINGS, { maxRounds: 2, profile: { default: ["Dan check A"], projects: { demo: ["Demo-only check"] } } }), path);
    expect(JSON.parse(readFileSync(path, "utf8")).maxRounds).toBe(2);
    _setRecursiveSettingsForTests(() => loadRecursiveSettings(path));
    script = { checklist: CHECK3, worker: [okWorker], reviewer: [{ verdicts: { "*": "pass", c1: "fail" } }] };
    const a = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000 });
    expect(a.recursive!.maxRounds).toBe(2);
    expect(a.recursive!.items.map((i) => i.text)).toContain("Demo-only check"); // per-project profile beats the default
    expect(a.recursive!.items.map((i) => i.text)).not.toContain("Dan check A");
    const b = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000, recursive: { maxRounds: 4 } });
    expect(b.recursive!.maxRounds).toBe(4);
    // change the settings; the next job sees them, a finished job does not change
    saveRecursiveSettings(mergeRecursiveSettings(loadRecursiveSettings(path), { maxRounds: 1 }), path);
    const c = await startCursorJob({ projectId: "demo", prompt: "p", mode: "recursive", waitMs: 20_000 });
    expect(c.recursive!.maxRounds).toBe(1);
    expect(getCursorJob(a.id)!.recursive!.maxRounds).toBe(2);
    expect(existsSync(path)).toBe(true);
  });
});
