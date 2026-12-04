import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-chat-clear-"));
process.env.HOMEBASE_RUNTIME = runtime;

const { createChat, deleteChat, getWorkspace, listChatsForClear } = await import("../../src/cursor");
const {
  CLEAR_ALL_WORD,
  ClearScopeError,
  RECENT_ACTIVE_MS,
  clearChats,
  isRecentlyActive,
  previewClearChats,
} = await import("../../src/chat_clear");
const { OPEN_CHAT_TTL_MS, _resetOpenChatsForTests, openChatIds, reportOpenChats } = await import("../../src/open_chats");
const {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  _setRecursiveReportDirForTests,
  _setRecursiveRolesForTests,
  _setRecursiveSettingsForTests,
  _setRecursiveWorkRootForTests,
  _setRecursiveMinBudgetForTests,
  approveRecursiveChecklist,
  cancelCursorJob,
  chatClearBlocker,
  getCursorJob,
  startCursorJob,
} = await import("../../src/cursor_jobs");
const { createStubRoles } = await import("../../src/recursive/stub");
const { DEFAULT_SETTINGS } = await import("../../src/recursive/settings");
const { makeFixture } = await import("./_recursive_fixture");
type ClearDeps = import("../../src/chat_clear").ClearDeps;

const A = "clr-a";
const B = "clr-b";
const PROJECTS = [A, B];

function deps(over: Partial<ClearDeps> = {}): ClearDeps {
  return {
    projectIds: () => PROJECTS,
    listChats: listChatsForClear,
    blocker: () => null,
    del: (p, c) => deleteChat(p, c),
    ...over,
  };
}
const titles = (p: string) => getWorkspace(p).tabs.map((t) => t.title).sort();

function wipe() {
  for (const p of PROJECTS) for (const t of [...getWorkspace(p).tabs]) deleteChat(p, t.id);
}
beforeEach(wipe);
afterEach(wipe);
afterAll(() => {
  try {
    rmSync(runtime, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const STALE = 20 * 60 * 1000;

/** Default seed is stale and has no selected tab, so existing tests are not affected by the open / 15-minute skips. */
function ageAndDeselect(projectId: string, updatedAt = Date.now() - STALE) {
  const ws = getWorkspace(projectId);
  ws.activeId = null;
  for (const t of ws.tabs) t.updatedAt = updatedAt;
}

function seed() {
  createChat(A, { title: "a-agent-1", origin: "agent" });
  createChat(A, { title: "a-agent-2", origin: "agent" });
  createChat(A, { title: "a-work", origin: "work" });
  createChat(A, { title: "a-legacy" });
  createChat(B, { title: "b-agent", origin: "agent" });
  createChat(B, { title: "b-work", origin: "work" });
  createChat(B, { title: "b-legacy" });
  ageAndDeselect(A);
  ageAndDeselect(B);
}

describe("clear chats: scope", () => {
  test("origin marker: agent/work stored, none -> legacy", () => {
    seed();
    const o = Object.fromEntries(listChatsForClear(A).map((c) => [c.title, c.origin]));
    expect(o).toEqual({ "a-agent-1": "agent", "a-agent-2": "agent", "a-work": "work", "a-legacy": "legacy" });
  });

  test("workspace A clears A's agent + legacy chats only; B and A's work chat untouched", () => {
    seed();
    const pv = previewClearChats({ scope: "workspace", projectId: A }, deps());
    expect(pv.willClear).toBe(3);
    expect(pv.untouched).toBe(1);
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: 3 }, deps());
    expect(r.cleared).toBe(3);
    expect(r.skipped).toBe(0);
    expect(titles(A)).toEqual(["a-work"]);
    expect(titles(B)).toEqual(["b-agent", "b-legacy", "b-work"]);
  });

  test("includeLegacy=false keeps legacy chats; includeWork=true adds work chats (separate, default off)", () => {
    seed();
    expect(previewClearChats({ scope: "workspace", projectId: A, includeLegacy: false }, deps()).willClear).toBe(2);
    expect(previewClearChats({ scope: "workspace", projectId: A, includeWork: true }, deps()).willClear).toBe(4);
    clearChats({ scope: "workspace", projectId: A, includeLegacy: false, expectedCount: 2 }, deps());
    expect(titles(A)).toEqual(["a-legacy", "a-work"]);
  });

  test("scope 'all' needs the typed word, then clears every workspace's agent chats, not work chats", () => {
    seed();
    expect(() => clearChats({ scope: "all", expectedCount: 5 }, deps())).toThrow(ClearScopeError);
    expect(() => clearChats({ scope: "all", expectedCount: 5, confirm: "clear all" }, deps())).toThrow(ClearScopeError);
    expect(titles(A)).toHaveLength(4);
    const r = clearChats({ scope: "all", expectedCount: 5, confirm: CLEAR_ALL_WORD }, deps());
    expect(r.cleared).toBe(5);
    expect(titles(A)).toEqual(["a-work"]);
    expect(titles(B)).toEqual(["b-work"]);
  });

  test("rejects unknown scope, missing/unknown workspace", () => {
    seed();
    expect(() => previewClearChats({ scope: "everything" as never }, deps())).toThrow("unknown scope");
    expect(() => previewClearChats({ scope: "workspace" }, deps())).toThrow("projectId is required");
    expect(() => previewClearChats({ scope: "workspace", projectId: "nope" }, deps())).toThrow("unknown workspace");
    expect(titles(A)).toHaveLength(4);
  });

  test("preview deletes nothing", () => {
    seed();
    previewClearChats({ scope: "all" }, deps());
    expect(titles(A)).toHaveLength(4);
    expect(titles(B)).toHaveLength(3);
  });
});

describe("clear chats: preview == actual, stale count refused", () => {
  test("preview count equals cleared count", () => {
    seed();
    for (const sc of [
      { scope: "workspace" as const, projectId: B },
      { scope: "workspace" as const, projectId: A, includeWork: true },
    ]) {
      const pv = previewClearChats(sc, deps());
      const r = clearChats({ ...sc, expectedCount: pv.willClear }, deps());
      expect(r.cleared).toBe(pv.willClear);
    }
  });

  test("a changed count is refused (409) and deletes nothing", () => {
    seed();
    let status = 0;
    try {
      clearChats({ scope: "workspace", projectId: A, expectedCount: 99 }, deps());
    } catch (e) {
      status = (e as InstanceType<typeof ClearScopeError>).status;
    }
    expect(status).toBe(409);
    expect(titles(A)).toHaveLength(4);
  });
});

describe("clear chats: protected chats are skipped", () => {
  test("running chat and job-blocked chats are skipped and reported", () => {
    seed();
    const tabs = getWorkspace(A).tabs;
    const idOf = (t: string) => tabs.find((x) => x.title === t)!.id;
    const d = deps({
      listChats: (p) => listChatsForClear(p).map((c) => (c.title === "a-agent-1" ? { ...c, running: true } : c)),
      blocker: (_p, id) => (id === idOf("a-agent-2") ? "recursive_awaiting_approval" : id === idOf("a-legacy") ? "job_running" : null),
    });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.willClear).toBe(0);
    expect(pv.willSkip).toBe(3);
    expect(pv.skippedByReason).toEqual({ running: 1, recursive_awaiting_approval: 1, job_running: 1 });
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: 0 }, d);
    expect(r.cleared).toBe(0);
    expect(r.skipped).toBe(3);
    expect(titles(A)).toHaveLength(4);
  });

  test("a chat that becomes protected between preview and delete survives", () => {
    seed();
    let calls = 0;
    const d = deps({ blocker: () => (++calls > 3 ? "job_running" : null) });
    // 3 chats planned (3 blocker calls), re-check at delete time now blocks the rest.
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: 3 }, d);
    expect(r.cleared).toBe(0);
    expect(r.skipped).toBe(3);
    expect(titles(A)).toHaveLength(4);
  });
});

describe("chatClearBlocker with real jobs", () => {
  let fx: ReturnType<typeof makeFixture>;
  let tabs: Array<{ id: string; running: boolean; messages: unknown[]; title: string; cwd: string }> = [];
  let reportDir: string;
  let baseDeps: Parameters<typeof _setCursorJobDepsForTests>[0] = null;
  beforeEach(() => {
    fx = makeFixture();
    reportDir = mkdtempSync(join(tmpdir(), "hb-clr-rep-"));
    let seq = 0;
    tabs = [];
    baseDeps = {
      configured: () => true,
      getProject: (id) => (id === "demo" ? { path: fx.repo } : undefined),
      createChat: ((_p: string, o: { title?: string; cwd?: string }) => {
        const t = { id: `jchat-${++seq}`, running: false, messages: [], title: o.title || "", cwd: o.cwd || "" };
        tabs.push(t);
        return t;
      }) as never,
      workspace: (() => ({ tabs })) as never,
      runner: async () => {},
      validateModel: async () => {},
      lastRunError: () => undefined,
      modelIds: async () => ["auto"],
    };
    _setCursorJobDepsForTests(baseDeps);
    _setRecursiveRolesForTests(
      (ctx) =>
        createStubRoles(
          {
            checklist: { items: [{ text: "a" }, { text: "b" }, { text: "c" }], allowedPaths: ["src/a.ts"] },
            worker: [{ writes: { "src/a.ts": "export const a = 2;\n" } }],
            reviewer: [{}],
          },
          { repoCwd: ctx.cwd },
        ).roles,
    );
    _setRecursiveWorkRootForTests(fx.workRoot);
    _setRecursiveMinBudgetForTests(3_600_000);
    _setRecursiveReportDirForTests(reportDir);
    _setRecursiveSettingsForTests(() => structuredClone(DEFAULT_SETTINGS));
    _resetCursorJobsForTests();
  });
  afterEach(() => {
    _setCursorJobDepsForTests(null);
    _setRecursiveRolesForTests(null);
    _setRecursiveWorkRootForTests(undefined);
    _setRecursiveMinBudgetForTests(undefined);
    _setRecursiveReportDirForTests(null);
    _setRecursiveSettingsForTests(null);
    _resetCursorJobsForTests();
    fx.cleanup();
  });

  test("unknown chat: no blocker", () => {
    expect(chatClearBlocker("demo", "nope")).toBeNull();
  });

  test("Recursive job awaiting approval blocks until approved/cancelled", async () => {
    const j = await startCursorJob({
      projectId: "demo",
      prompt: "p",
      mode: "recursive",
      waitMs: 0,
      recursive: { requireChecklistApproval: true },
    });
    await Bun.sleep(150);
    expect(getCursorJob(j.id)!.recursive!.awaitingApproval).toBeDefined();
    expect(chatClearBlocker("demo", j.chatId)).toBe("recursive_awaiting_approval");
    expect(chatClearBlocker("demo", "some-other-chat")).toBeNull();
    expect(chatClearBlocker("other-project", j.chatId)).toBeNull();
    approveRecursiveChecklist(j.id);
    await cancelCursorJob({ projectId: "demo", jobId: j.id });
    for (let i = 0; i < 200 && chatClearBlocker("demo", j.chatId); i++) await Bun.sleep(25);
    expect(chatClearBlocker("demo", j.chatId)).toBeNull();
  });

  test("a running plain job blocks its chat until it ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    _setCursorJobDepsForTests({
      ...baseDeps,
      runner: async (_p, o) => {
        const t = tabs.find((x) => x.id === o.chatId);
        if (t) t.running = true;
        await gate;
        if (t) t.running = false;
      },
    });
    const j = await startCursorJob({ projectId: "demo", prompt: "p", waitMs: 0 });
    for (let i = 0; i < 100 && !tabs.some((t) => t.running); i++) await Bun.sleep(10);
    expect(chatClearBlocker("demo", j.chatId)).toBe("job_running");
    release();
    await cancelCursorJob({ projectId: "demo", jobId: j.id }).catch(() => {});
    for (let i = 0; i < 100 && chatClearBlocker("demo", j.chatId); i++) await Bun.sleep(20);
    expect(chatClearBlocker("demo", j.chatId)).toBeNull();
  });
});

describe("root cause regression: wiping the chat files alone leaves chats listed", () => {
  test("create → clear (scoped, via real delete path) → re-list finds none, in memory and on disk", async () => {
    const { listChatSummaries } = await import("../../src/cursor");
    const { existsSync, readFileSync } = await import("node:fs");
    for (let i = 0; i < 3; i++) createChat(A, { title: `a${i}`, origin: "agent" });
    for (let i = 0; i < 2; i++) createChat(B, { title: `b${i}`, origin: "agent" });
    ageAndDeselect(A);
    ageAndDeselect(B);
    expect(listChatSummaries(A).chats).toHaveLength(3);
    const pv = previewClearChats({ scope: "all" }, deps());
    clearChats({ scope: "all", expectedCount: pv.willClear, confirm: CLEAR_ALL_WORD }, deps());
    expect(listChatSummaries(A).chats).toHaveLength(0);
    expect(listChatSummaries(B).chats).toHaveLength(0);
    const f = join(runtime, "chats", `${A}.json`);
    if (existsSync(f)) expect(JSON.parse(readFileSync(f, "utf8")).tabs).toHaveLength(0);
  });

  const isolated = async () => (await import("../../src/config")).RUNTIME_DIR.startsWith(runtime);
  test("Reset data (softReset) drops the in-memory chats too, so they are not listed or re-saved", async () => {
    // softReset deletes files under RUNTIME_DIR: only run when it is this test's temp dir.
    if (!(await isolated())) return;
    const { listChatSummaries, flushAllChatWorkspaces } = await import("../../src/cursor");
    const { softReset } = await import("../../src/system_reset");
    const { existsSync, readFileSync } = await import("node:fs");
    createChat(A, { title: "keep-me-not", origin: "agent" });
    expect(listChatSummaries(A).chats).toHaveLength(1);
    softReset();
    expect(listChatSummaries(A).chats).toHaveLength(0);
    flushAllChatWorkspaces();
    const f = join(runtime, "chats", `${A}.json`);
    if (existsSync(f)) expect(JSON.parse(readFileSync(f, "utf8")).tabs).toHaveLength(0);
  });

  test("Reset data (softReset) keeps bots.json and bot workspace files", async () => {
    if (!(await isolated())) return;
    const { listChatSummaries } = await import("../../src/cursor");
    const { softReset } = await import("../../src/system_reset");
    const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
    const botsPath = join(runtime, "bots.json");
    const botsBody = `${JSON.stringify({
      bots: [{ id: "qa-bot", memory: ["prefer short updates"] }],
      sections: [],
    }, null, 2)}\n`;
    writeFileSync(botsPath, botsBody);
    const accessPath = join(runtime, "home_access.json");
    writeFileSync(accessPath, '{"widgets":[]}\n');
    const wsDir = mkdtempSync(join(tmpdir(), "hb-bot-ws-keep-"));
    const wsFile = join(wsDir, ".homebase-bot-workspace");
    writeFileSync(wsFile, "keep-me\n");
    createChat(A, { title: "from-bot", origin: "agent" });
    expect(listChatSummaries(A).chats).toHaveLength(1);
    softReset();
    expect(existsSync(botsPath)).toBe(true);
    expect(readFileSync(botsPath, "utf8")).toBe(botsBody);
    expect(existsSync(wsFile)).toBe(true);
    expect(readFileSync(wsFile, "utf8")).toBe("keep-me\n");
    expect(existsSync(accessPath)).toBe(false);
    expect(listChatSummaries(A).chats).toHaveLength(0);
    try {
      rmSync(wsDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
});

describe("clear chats leaves Bots memory alone", () => {
  test("origin=agent chats are still cleared; bots.json is unchanged", async () => {
    const { existsSync, readFileSync, unlinkSync, writeFileSync } = await import("node:fs");
    const botsPath = join(runtime, "bots.json");
    const botsBody = '{\n  "bots": [{ "id": "qa-bot" }]\n}\n';
    writeFileSync(botsPath, botsBody);
    createChat(A, { title: "from-bot", origin: "agent" });
    ageAndDeselect(A);
    const pv = previewClearChats({ scope: "workspace", projectId: A }, deps());
    expect(pv.willClear).toBe(1);
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: 1 }, deps());
    expect(r.cleared).toBe(1);
    expect(titles(A)).toEqual([]);
    expect(existsSync(botsPath)).toBe(true);
    expect(readFileSync(botsPath, "utf8")).toBe(botsBody);
    try {
      unlinkSync(botsPath);
    } catch {
      /* ignore */
    }
  });
});

describe("clear chats: legacy count + unregistered workspaces", () => {
  const O = "clr-orphan";
  const O2 = "clr-orphan-2";
  const wipeOrphans = () => {
    for (const p of [O, O2]) for (const t of [...getWorkspace(p).tabs]) deleteChat(p, t.id);
  };
  beforeEach(wipeOrphans);
  afterEach(wipeOrphans);
  const withOrphans = (ids = [A, B, O, O2]) => deps({ chatWorkspaceIds: () => ids });

  test("preview reports the legacy count for the covered workspaces", () => {
    seed();
    expect(previewClearChats({ scope: "workspace", projectId: A }, deps()).legacyCount).toBe(1);
    expect(previewClearChats({ scope: "all" }, deps()).legacyCount).toBe(2);
    // count is reported even when the toggle is off
    expect(previewClearChats({ scope: "all", includeLegacy: false }, deps()).legacyCount).toBe(2);
  });

  test("'all' includes chats of unregistered workspaces and reports them separately", () => {
    seed();
    createChat(O, { title: "o-agent", origin: "agent" });
    createChat(O, { title: "o-legacy" });
    createChat(O, { title: "o-work", origin: "work" });
    createChat(O2, { title: "o2-agent", origin: "agent" });
    ageAndDeselect(O);
    ageAndDeselect(O2);
    const p = previewClearChats({ scope: "all" }, withOrphans());
    expect(p.unregistered).toEqual({ workspaces: 2, clear: 3, skipped: 0, untouched: 1 });
    expect(p.willClear).toBe(8); // 5 registered + 3 unregistered
  });

  test("workspace scope never reaches unregistered workspaces", () => {
    createChat(O, { title: "o-agent", origin: "agent" });
    createChat(A, { title: "a-agent", origin: "agent" });
    ageAndDeselect(O);
    ageAndDeselect(A);
    const p = previewClearChats({ scope: "workspace", projectId: A }, withOrphans());
    expect(p.willClear).toBe(1);
    expect(p.unregistered.workspaces).toBe(0);
    clearChats({ scope: "workspace", projectId: A, expectedCount: 1 }, withOrphans());
    expect(titles(O)).toEqual(["o-agent"]);
  });

  test("clear 'all' leaves no chats behind in unregistered workspaces (and respects the toggles)", () => {
    seed();
    createChat(O, { title: "o-agent", origin: "agent" });
    createChat(O, { title: "o-legacy" });
    createChat(O, { title: "o-work", origin: "work" });
    createChat(O2, { title: "o2-agent", origin: "agent" });
    ageAndDeselect(O);
    ageAndDeselect(O2);
    const d = withOrphans();
    const p = previewClearChats({ scope: "all", includeLegacy: false }, d);
    expect(p.willClear).toBe(5 - 2 + 2); // registered agent x3, orphan agent x2
    const r = clearChats({ scope: "all", includeLegacy: false, expectedCount: p.willClear, confirm: CLEAR_ALL_WORD }, d);
    expect(r.cleared).toBe(p.willClear);
    expect(titles(O)).toEqual(["o-legacy", "o-work"]);
    expect(titles(O2)).toEqual([]);
    // second pass with legacy on: orphan legacy goes too; work chat stays (separate scope)
    const p2 = previewClearChats({ scope: "all" }, d);
    clearChats({ scope: "all", expectedCount: p2.willClear, confirm: CLEAR_ALL_WORD }, d);
    expect(titles(O)).toEqual(["o-work"]);
    expect(titles(A)).toEqual(["a-work"]);
    expect(previewClearChats({ scope: "all" }, d).willClear).toBe(0);
  });

  test("protected chats in unregistered workspaces are skipped and counted", () => {
    createChat(O, { title: "o-busy", origin: "agent" });
    createChat(O, { title: "o-free", origin: "agent" });
    ageAndDeselect(O);
    const busy = getWorkspace(O).tabs.find((t) => t.title === "o-busy")!.id;
    const d = deps({
      chatWorkspaceIds: () => [A, B, O],
      blocker: (_p, c) => (c === busy ? "job_running" : null),
    });
    const p = previewClearChats({ scope: "all" }, d);
    expect(p.unregistered).toEqual({ workspaces: 1, clear: 1, skipped: 1, untouched: 0 });
    clearChats({ scope: "all", expectedCount: 1, confirm: CLEAR_ALL_WORD }, d);
    expect(titles(O)).toEqual(["o-busy"]);
  });

  test("real listChatWorkspaceIds finds an unregistered workspace from memory and disk", async () => {
    const { listChatWorkspaceIds, flushAllChatWorkspaces } = await import("../../src/cursor");
    createChat(O, { title: "o-agent", origin: "agent" });
    ageAndDeselect(O);
    flushAllChatWorkspaces();
    expect(listChatWorkspaceIds()).toContain(O);
    const p = previewClearChats({ scope: "all" }, deps({ chatWorkspaceIds: listChatWorkspaceIds }));
    expect(p.unregistered.workspaces).toBeGreaterThanOrEqual(1);
    expect(p.unregistered.clear).toBe(1);
  });
});

describe("clear chats: open and recently active are skipped", () => {
  test("keepChatIds is never deleted, even with scope all", () => {
    seed();
    const keep = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!.id;
    const d = deps();
    const pv = previewClearChats({ scope: "all", keepChatIds: [keep] }, d);
    expect(pv.willSkip).toBe(1);
    expect(pv.skippedByReason).toEqual({ open_in_ui: 1 });
    expect(pv.willClear).toBe(4); // 5 agent+legacy minus the kept one
    const r = clearChats({ scope: "all", keepChatIds: [keep], expectedCount: pv.willClear, confirm: CLEAR_ALL_WORD }, d);
    expect(r.cleared).toBe(pv.willClear);
    expect(r.skipped).toBe(1);
    expect(titles(A)).toEqual(["a-agent-1", "a-work"]);
    expect(titles(B)).toEqual(["b-work"]);
  });

  test("workspace activeId is skipped as open_in_ui even without keepChatIds", () => {
    seed();
    const open = getWorkspace(A).tabs.find((t) => t.title === "a-agent-2")!;
    getWorkspace(A).activeId = open.id;
    const pv = previewClearChats({ scope: "workspace", projectId: A }, deps());
    expect(pv.willClear).toBe(2);
    expect(pv.skippedByReason).toEqual({ open_in_ui: 1 });
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: pv.willClear }, deps());
    expect(r.cleared).toBe(2);
    expect(titles(A)).toEqual(["a-agent-2", "a-work"]);
  });

  test("recently_active chats are skipped; stale chats are still cleared", () => {
    seed();
    const recent = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!;
    const now = Date.now();
    recent.updatedAt = now - 5 * 60 * 1000;
    const d = deps({ now: () => now });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.willClear).toBe(2);
    expect(pv.skippedByReason).toEqual({ recently_active: 1 });
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: pv.willClear }, d);
    expect(r.cleared).toBe(pv.willClear);
    expect(r.skipped).toBe(1);
    expect(titles(A)).toEqual(["a-agent-1", "a-work"]);
  });

  test("preview count equals clear count when open and recent skips apply", () => {
    seed();
    const keep = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!.id;
    const recent = getWorkspace(A).tabs.find((t) => t.title === "a-agent-2")!;
    const now = Date.now();
    recent.updatedAt = now - 60 * 1000;
    const d = deps({ now: () => now });
    const sc = { scope: "workspace" as const, projectId: A, keepChatIds: [keep] };
    const pv = previewClearChats(sc, d);
    expect(pv.willClear).toBe(1);
    expect(pv.skippedByReason).toEqual({ open_in_ui: 1, recently_active: 1 });
    const r = clearChats({ ...sc, expectedCount: pv.willClear }, d);
    expect(r.cleared).toBe(pv.willClear);
    expect(r.skipped).toBe(2);
  });

  test("invalid keepChatIds is refused", () => {
    seed();
    expect(() => previewClearChats({ scope: "all", keepChatIds: "x" as never }, deps())).toThrow(ClearScopeError);
    expect(() => previewClearChats({ scope: "all", keepChatIds: [""] }, deps())).toThrow(ClearScopeError);
    expect(() => previewClearChats({ scope: "all", keepChatIds: ["x".repeat(81)] }, deps())).toThrow(ClearScopeError);
    expect(() => previewClearChats({ scope: "all", keepChatIds: Array.from({ length: 51 }, (_, i) => `id${i}`) }, deps())).toThrow(
      ClearScopeError,
    );
    expect(titles(A)).toHaveLength(4);
  });

  test("exact 15-minute boundary is recently_active; one millisecond older is cleared", () => {
    seed();
    const edge = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!;
    const stale = getWorkspace(A).tabs.find((t) => t.title === "a-agent-2")!;
    const now = Date.now();
    edge.updatedAt = now - RECENT_ACTIVE_MS;
    stale.updatedAt = now - RECENT_ACTIVE_MS - 1;
    const d = deps({ now: () => now });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.skippedByReason).toEqual({ recently_active: 1 });
    expect(pv.willClear).toBe(2); // a-agent-2 + a-legacy
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: pv.willClear }, d);
    expect(r.cleared).toBe(2);
    expect(titles(A)).toEqual(["a-agent-1", "a-work"]);
  });

  test("missing, unparseable, or future-dated updatedAt is recently_active", () => {
    seed();
    const missing = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!;
    const bad = getWorkspace(A).tabs.find((t) => t.title === "a-agent-2")!;
    const future = getWorkspace(A).tabs.find((t) => t.title === "a-legacy")!;
    const now = Date.now();
    (missing as { updatedAt?: number }).updatedAt = 0;
    (bad as { updatedAt?: unknown }).updatedAt = "not-a-date";
    future.updatedAt = now + 60_000;
    const d = deps({ now: () => now });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.willClear).toBe(0);
    expect(pv.skippedByReason).toEqual({ recently_active: 3 });
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: 0 }, d);
    expect(r.cleared).toBe(0);
    expect(titles(A)).toEqual(["a-agent-1", "a-agent-2", "a-legacy", "a-work"]);
  });

  test("isRecentlyActive fail-safe cases", () => {
    const now = 1_700_000_000_000;
    expect(isRecentlyActive(undefined, now)).toBe(true);
    expect(isRecentlyActive(null, now)).toBe(true);
    expect(isRecentlyActive(0, now)).toBe(true);
    expect(isRecentlyActive(Number.NaN, now)).toBe(true);
    expect(isRecentlyActive("nope", now)).toBe(true);
    expect(isRecentlyActive(now + 1, now)).toBe(true);
    expect(isRecentlyActive(now - RECENT_ACTIVE_MS, now)).toBe(true);
    expect(isRecentlyActive(now - RECENT_ACTIVE_MS - 1, now)).toBe(false);
    expect(isRecentlyActive(now - 60_000, now)).toBe(true);
  });
});

describe("clear chats: open in another window", () => {
  test("a chat reported open by another client is skipped as open_elsewhere", () => {
    seed();
    const other = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!;
    const now = Date.now();
    const d = deps({
      now: () => now,
      openElsewhereIds: () => new Set([other.id]),
    });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.willClear).toBe(2);
    expect(pv.skippedByReason).toEqual({ open_elsewhere: 1 });
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: pv.willClear }, d);
    expect(r.cleared).toBe(pv.willClear);
    expect(r.skipped).toBe(1);
    expect(r.skippedByReason).toEqual({ open_elsewhere: 1 });
    expect(titles(A)).toEqual(["a-agent-1", "a-work"]);
  });

  test("keepChatIds of the requesting client still counts as open_in_ui, not open_elsewhere", () => {
    seed();
    const keep = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!.id;
    const now = Date.now();
    const d = deps({
      now: () => now,
      openElsewhereIds: () => new Set([keep]),
    });
    const pv = previewClearChats({ scope: "workspace", projectId: A, keepChatIds: [keep] }, d);
    expect(pv.skippedByReason).toEqual({ open_in_ui: 1 });
    expect(pv.skippedByReason.open_elsewhere).toBeUndefined();
  });

  test("a report that arrives between preview and delete is re-checked and skipped", () => {
    seed();
    const target = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!;
    const now = Date.now();
    // plan() reads presence once; the pre-delete recheck reads it again. Appear only on the recheck
    // so expectedCount still matches (a mid-plan change would 409, which is also correct).
    let reads = 0;
    const d = deps({
      now: () => now,
      openElsewhereIds: () => {
        reads++;
        return reads >= 3 ? new Set([target.id]) : new Set();
      },
    });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.willClear).toBe(3);
    const r = clearChats({ scope: "workspace", projectId: A, expectedCount: pv.willClear }, d);
    expect(r.cleared).toBe(2);
    expect(r.skipped).toBe(1);
    expect(r.skippedByReason).toEqual({ open_elsewhere: 1 });
    expect(titles(A)).toEqual(["a-agent-1", "a-work"]);
  });

  test("expired presence reports are not skipped; exact TTL still protects", () => {
    _resetOpenChatsForTests();
    seed();
    const protectedChat = getWorkspace(A).tabs.find((t) => t.title === "a-agent-1")!;
    const expired = getWorkspace(A).tabs.find((t) => t.title === "a-agent-2")!;
    const now = Date.now();
    reportOpenChats("client-a", [protectedChat.id], now - OPEN_CHAT_TTL_MS);
    reportOpenChats("client-b", [expired.id], now - OPEN_CHAT_TTL_MS - 1);
    const d = deps({ now: () => now, openElsewhereIds: (t) => openChatIds(t) });
    const pv = previewClearChats({ scope: "workspace", projectId: A }, d);
    expect(pv.skippedByReason).toEqual({ open_elsewhere: 1 });
    expect(pv.willClear).toBe(2); // a-agent-2 + a-legacy
    clearChats({ scope: "workspace", projectId: A, expectedCount: pv.willClear }, d);
    expect(titles(A)).toEqual(["a-agent-1", "a-work"]);
    _resetOpenChatsForTests();
  });
});
