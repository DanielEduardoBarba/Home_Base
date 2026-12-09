/**
 * Phase 3: AC12 post-exit actions (Re-run check / Force done / Edit checklist), AC16 correction offers,
 * and the "human-only" guarantees (no AI/MCP surface can call any of them).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  _setProfileSettingsPathForTests,
  _setRecursiveMinBudgetForTests,
  _setRecursiveReportDirForTests,
  _setRecursiveRolesForTests,
  _setRecursiveSettingsForTests,
  _setRecursiveWorkRootForTests,
  acceptCorrectionOffer,
  declineCorrectionOffer,
  editFinishedRecursiveChecklist,
  forceDoneRecursiveJob,
  getCursorJob,
  noteFollowUpForCorrection,
  recheckRecursiveJob,
  startCursorJob,
} from "../../src/cursor_jobs";
import { createStubRoles, type StubScript } from "../../src/recursive/stub";
import { DEFAULT_SETTINGS, loadRecursiveSettings, resolveRecursiveOptions } from "../../src/recursive/settings";
import { detectCorrection, _resetOffersForTests } from "../../src/recursive/corrections";
import { runRecursive, type EngineRoles } from "../../src/recursive/engine";
import { setTraceMirrorConsole } from "../../src/trace";
import { makeFixture, sh, type Fixture } from "./_recursive_fixture";

setTraceMirrorConsole(false);

let fx: Fixture;
let reportDir: string;
let profilePath: string;
let script: StubScript = {};
let counts = { checklist: 0, worker: 0, reviewer: 0 };
let tabs: Array<{ id: string; running: boolean; messages: unknown[]; title: string; cwd: string }> = [];

const CHECK3 = {
  items: [{ text: "tests pass" }, { text: "build ok" }, { text: "matches prompt" }],
  allowedPaths: ["src/a.ts"],
};
const okWorker = { writes: { "src/a.ts": "export const a = 2;\n" } };

beforeEach(() => {
  fx = makeFixture();
  reportDir = mkdtempSync(join(tmpdir(), "hb-rec-reports-"));
  profilePath = join(mkdtempSync(join(tmpdir(), "hb-rec-profile-")), "recursive_settings.json");
  counts = { checklist: 0, worker: 0, reviewer: 0 };
  script = { checklist: CHECK3, worker: [okWorker], reviewer: [{}] };
  let tabSeq = 0;
  tabs = [];
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === "demo" ? { path: fx.repo } : undefined),
    createChat: ((_p: string, o: { title?: string; cwd?: string }) => {
      const t = { id: `chat-${++tabSeq}`, running: false, messages: [], title: o.title || "", cwd: o.cwd || "" };
      tabs.push(t);
      return t;
    }) as never,
    workspace: (() => ({ tabs })) as never,
    runner: async () => undefined,
    validateModel: async () => undefined,
    lastRunError: () => undefined,
    modelIds: async () => ["auto", "composer-2", "other-model"],
  });
  _setRecursiveRolesForTests((ctx) => {
    const h = createStubRoles(script, { repoCwd: ctx.cwd }).roles;
    return {
      writeChecklist: async (i) => (counts.checklist++, h.writeChecklist(i)),
      runWorker: async (i) => (counts.worker++, h.runWorker(i)),
      reviewerAgent: async (rc) => (counts.reviewer++, h.reviewerAgent(rc)),
    } as EngineRoles;
  });
  _setRecursiveWorkRootForTests(fx.workRoot);
  _setRecursiveMinBudgetForTests(3_600_000);
  _setRecursiveReportDirForTests(reportDir);
  _setRecursiveSettingsForTests(() => structuredClone(DEFAULT_SETTINGS));
  _setProfileSettingsPathForTests(profilePath);
  _resetOffersForTests();
  _resetCursorJobsForTests();
});
afterEach(() => {
  _setCursorJobDepsForTests(null);
  _setRecursiveRolesForTests(null);
  _setRecursiveWorkRootForTests(undefined);
  _setRecursiveMinBudgetForTests(undefined);
  _setRecursiveReportDirForTests(null);
  _setRecursiveSettingsForTests(null);
  _setProfileSettingsPathForTests(undefined);
  _resetCursorJobsForTests();
  fx.cleanup();
});

async function failedJob(opts: { chatId?: string; prompt?: string } = {}) {
  // maxRounds 1 + a failing item -> NEEDS_YOU max_rounds, with a locked checklist and a kept baseline
  if (opts.chatId) tabs.push({ id: opts.chatId, running: false, messages: [], title: "t", cwd: fx.repo });
  script = {
    checklist: CHECK3,
    worker: [okWorker],
    reviewer: [{ verdicts: { "*": "pass", c1: "fail" }, evidence: { c1: "tests are red" } }, { verdicts: { "*": "pass" } }],
  };
  const j = await startCursorJob({
    projectId: "demo",
    prompt: opts.prompt ?? "Change src/a.ts to export 2",
    mode: "recursive",
    model: "composer-2",
    waitMs: 20_000,
    chatId: opts.chatId,
    source: "web",
    recursive: { maxRounds: 1 },
  });
  expect(j.status).toBe("needs_you");
  expect(j.recursive).toMatchObject({ status: "needs_you", reason: "max_rounds" });
  return j;
}

async function waitFor(id: string, pred: (s: string) => boolean) {
  for (let i = 0; i < 300 && !pred(getCursorJob(id)!.status); i++) await Bun.sleep(25);
  return getCursorJob(id)!;
}

describe("AC12 Re-run check", () => {
  test("re-runs ONLY the reviewer on the same locked checklist: no checklist writer, no worker; PASSES honestly when the repo now satisfies it", async () => {
    const j = await failedJob();
    expect(counts).toEqual({ checklist: 1, worker: 1, reviewer: 1 });
    expect(j.recursive!.actions).toMatchObject({ recheck: true, forceDone: true, editChecklist: true, busy: false });
    const idsBefore = j.recursive!.items.map((i) => i.id + i.text);
    expect(recheckRecursiveJob(j.id, "demo")).toEqual({ ok: true });
    expect(getCursorJob(j.id)!.status).toBe("running"); // started
    expect(getCursorJob(j.id)!.recursive!.actions!.busy).toBe(true);
    const done = await waitFor(j.id, (s) => s !== "running");
    expect(counts).toEqual({ checklist: 1, worker: 1, reviewer: 2 }); // reviewer only
    expect(done.status).toBe("done");
    expect(done.recursive!.status).toBe("pass");
    expect(done.recursive!.items.map((i) => i.id + i.text)).toEqual(idsBefore); // same checklist
    expect(done.recursive!.items.every((i) => i.verdict === "pass")).toBe(true);
    expect(done.recursive!.roundsUsed).toBe(2);
    expect(done.recursive!.actionLog!.some((a) => a.kind === "recheck")).toBe(true);
    // the worker round budget was not consumed by the recheck
    expect(done.recursive!.budget.roundsUsed).toBe(1);
  });

  test("still failing -> NEEDS_YOU again (never PASSED), says no new worker run was started; scope uses the ORIGINAL baseline", async () => {
    const j = await failedJob();
    script.reviewer = [{ verdicts: { "*": "pass", c1: "fail" } }, { verdicts: { "*": "pass", c1: "fail" } }];
    // a re-created stub is not needed: roles were bound at launch to the old script object (same object mutated above)
    recheckRecursiveJob(j.id, "demo");
    const done = await waitFor(j.id, (s) => s !== "running");
    expect(done.status).toBe("needs_you");
    expect(done.recursive!.status).toBe("needs_you");
    expect(done.recursive!.notes.join(" ")).toContain("No new worker run was started");
    expect(counts.worker).toBe(1);
    // an out-of-scope edit made by hand after the exit is caught by the same baseline
    writeFileSync(join(fx.repo, "src", "index.ts"), "export const i = 'by hand';\n");
    script.reviewer = [{}];
    expect(recheckRecursiveJob(j.id, "demo").ok).toBe(true);
    const again = await waitFor(j.id, (s) => s !== "running");
    expect(again.recursive!.reason).toBe("scope_violation");
  });

  test("refused while running, on a PASSED job, for the wrong project, and when the live state is gone", async () => {
    const passed = await startCursorJob({ projectId: "demo", prompt: "Change src/a.ts to export 2", mode: "recursive", waitMs: 20_000 });
    expect(passed.status).toBe("done");
    expect(passed.recursive!.actions).toMatchObject({ recheck: false, forceDone: false, editChecklist: false });
    expect(recheckRecursiveJob(passed.id, "demo").ok).toBe(false);
    expect(forceDoneRecursiveJob(passed.id, "demo", true).ok).toBe(false);
    const j = await failedJob();
    expect(recheckRecursiveJob(j.id, "other-project").ok).toBe(false);
    expect(recheckRecursiveJob("nope", "demo").ok).toBe(false);
    expect(recheckRecursiveJob(j.id, "demo").ok).toBe(true);
    expect(recheckRecursiveJob(j.id, "demo").ok).toBe(false); // already re-running
    expect(forceDoneRecursiveJob(j.id, "demo", true).ok).toBe(false);
    expect(editFinishedRecursiveChecklist(j.id, "demo", { items: [{ text: "x" }] }).ok).toBe(false);
    await waitFor(j.id, (s) => s !== "running");
  });

  test("engine level: resume without a baseline/locked checklist fails closed (evidence_unavailable) and calls no role", async () => {
    const called: string[] = [];
    const roles: EngineRoles = {
      writeChecklist: async () => (called.push("w"), { items: [] }),
      runWorker: async () => (called.push("worker"), { ok: true }),
      reviewerAgent: async () => (called.push("rev"), { text: "" }),
    };
    const report = await runRecursive({
      prompt: "p",
      options: resolveRecursiveOptions({ settings: DEFAULT_SETTINGS, mcp: {}, projectId: "demo" }),
      deps: { roles, repoCwd: fx.repo, workerModel: "m", availableModels: async () => ["m"], workRoot: fx.workRoot },
      resume: {
        report: {
          state: "finished",
          outcome: { status: "needs_you", reason: "max_rounds" },
          rounds: [],
          checklist: null,
          results: [],
          openItems: [],
          budget: { roundsAllowed: 3, msAllowed: null, msUsed: 0, roundsUsed: 1, percent: 0 },
          maxRounds: 3,
          workerModel: "m",
          reviewerModel: "auto",
          checklistModel: "auto",
          notes: [],
          startedAt: Date.now(),
        },
      },
    });
    expect(report.outcome).toEqual({ status: "needs_you", reason: "evidence_unavailable" });
    expect(called).toEqual([]);
  });
});

describe("AC12 Force done", () => {
  test("needs explicit confirm; recorded as user-forced; status/reason stay NEEDS_YOU (never PASSED); job status stays needs_you", async () => {
    const j = await failedJob();
    expect(forceDoneRecursiveJob(j.id, "demo", false).ok).toBe(false);
    expect(getCursorJob(j.id)!.recursive!.userForced).toBeUndefined();
    expect(forceDoneRecursiveJob(j.id, "demo", true)).toEqual({ ok: true });
    const after = getCursorJob(j.id)!;
    expect(after.recursive!.userForced).toMatchObject({ by: "user" });
    expect(after.recursive!.status).toBe("needs_you");
    expect(after.recursive!.reason).toBe("max_rounds");
    expect(after.status).toBe("needs_you");
    expect(after.summary).toContain("FORCED DONE BY YOU");
    expect(after.recursive!.items.some((i) => i.verdict === "fail")).toBe(true); // verdicts untouched
    expect(after.recursive!.actions!.forceDone).toBe(false); // only once
    expect(forceDoneRecursiveJob(j.id, "demo", true).ok).toBe(false);
    expect(after.recursive!.notes.join(" ")).toContain("NOT verified");
    // persisted for the report
    const saved = JSON.parse(readFileSync(join(reportDir, readdirSync(reportDir).find((f) => f.endsWith(".json"))!), "utf8"));
    expect(saved.public.userForced).toBeDefined();
    expect(saved.public.status).toBe("needs_you");
  });
});

describe("AC12 Edit checklist (after exit)", () => {
  test("re-locks; unchanged items keep their verdict, edited/new items become unverified; status does NOT flip to pass", async () => {
    const j = await failedJob();
    const items = j.recursive!.items.filter((i) => !i.scopeGuard);
    const next = items.map((i) => ({ id: i.id, text: i.text, kind: i.kind }));
    next[0] = { id: next[0]!.id, text: "tests pass on CI too", kind: "RUNNABLE" }; // c1 (the failing one) rewritten
    next.push({ id: "new", text: "README mentions the change", kind: "RUNNABLE" });
    expect(editFinishedRecursiveChecklist(j.id, "demo", { items: next }).ok).toBe(true);
    const after = getCursorJob(j.id)!;
    const byText = new Map(after.recursive!.items.map((i) => [i.text, i]));
    expect(byText.get("tests pass on CI too")!.verdict).toBe("unverified");
    expect(byText.get("README mentions the change")!.verdict).toBe("unverified");
    expect(byText.get("build ok")!.verdict).toBe("pass");
    expect(after.recursive!.items.some((i) => i.scopeGuard)).toBe(true);
    expect(after.recursive!.locked).toBe(true);
    expect(after.recursive!.status).toBe("needs_you");
    expect(after.status).toBe("needs_you");
    expect(after.recursive!.openItems.join(" ")).toContain("README mentions the change");
    expect(after.recursive!.actionLog!.some((a) => a.kind === "edit_checklist")).toBe(true);
    // a Re-run now checks the EDITED checklist
    script.reviewer = [{ verdicts: { "*": "pass" } }];
    expect(recheckRecursiveJob(j.id, "demo").ok).toBe(true);
    const done = await waitFor(j.id, (s) => s !== "running");
    expect(done.recursive!.status).toBe("pass");
    expect(done.recursive!.items.map((i) => i.text)).toContain("README mentions the change");
  });

  test("empty edit is refused; the scope-guard item cannot be removed or renamed; changing allowed paths makes the scope item unverified", async () => {
    const j = await failedJob();
    expect(editFinishedRecursiveChecklist(j.id, "demo", { items: [{ text: "  " }] }).ok).toBe(false);
    const items = j.recursive!.items.filter((i) => !i.scopeGuard).map((i) => ({ id: i.id, text: i.text, kind: i.kind }));
    expect(editFinishedRecursiveChecklist(j.id, "demo", { items, allowedPaths: ["src/a.ts", "docs"] }).ok).toBe(true);
    const after = getCursorJob(j.id)!;
    const scope = after.recursive!.items.find((i) => i.scopeGuard)!;
    expect(scope.verdict).toBe("unverified");
    expect(after.recursive!.allowedPaths).toEqual(["src/a.ts", "docs"]);
    expect(after.recursive!.items.filter((i) => i.scopeGuard).length).toBe(1);
  });
});

describe("AC12 human-only: no AI session or MCP tool can reach any of it", () => {
  test("the actions are not in any tool list, are denied by name, and are referenced only from cursor_jobs.ts + the auth-gated routes", async () => {
    const tools = await import("../../src/homebase_tools");
    const NAMES = ["homebase_cursor_job_approve_checklist", "homebase_cursor_job_recheck", "homebase_cursor_job_force_done", "homebase_cursor_job_edit_checklist", "homebase_recursive_offer_accept"];
    for (const surface of ["cursor", "mcp"] as const) {
      const listed = tools.listHomebaseToolNames(surface);
      const built = Object.keys(tools.buildHomebaseTools("p", false, {}, surface));
      for (const n of NAMES) {
        expect(listed).not.toContain(n);
        expect(built).not.toContain(n);
      }
      expect([...listed, ...built].filter((n) => /recheck|force_?done|edit_checklist|approve_checklist|offer/i.test(n))).toEqual([]);
    }
    const mcp = tools.buildMcpTools({ ...tools.MCP_FEATURE_DEFAULTS, projects: true });
    expect(Object.keys(mcp).filter((n) => /recheck|force_?done|edit_checklist|approve_checklist|offer/i.test(n))).toEqual([]);
    for (const n of NAMES.slice(0, 4)) expect(tools.AI_DENIED_TOOL_SET.has(n)).toBe(true);

    // source audit: the action functions are called only by app.ts routes (and defined in cursor_jobs.ts)
    const srcDir = join(import.meta.dir, "..", "..", "src");
    const files = (function walk(d: string): string[] {
      return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".ts") ? [join(d, e.name)] : []));
    })(srcDir);
    const fnRe = /\b(recheckRecursiveJob|forceDoneRecursiveJob|editFinishedRecursiveChecklist|acceptCorrectionOffer|declineCorrectionOffer|approveRecursiveChecklist)\b/;
    const users = files.filter((f) => fnRe.test(readFileSync(f, "utf8"))).map((f) => f.slice(srcDir.length + 1)).sort();
    expect(users).toEqual(["app.ts", "cursor_jobs.ts"]);
    // every such route is behind requireAuth (web session) as its first statement
    const app = readFileSync(join(srcDir, "app.ts"), "utf8");
    for (const path of ["/recheck", "/force-done", "/checklist/edit", "/checklist/approve", "/recursive-offers/:offerId/accept", "/recursive-offers/:offerId/decline", "/recursive-holdouts"]) {
      const i = app.indexOf(`"${path.startsWith("/recursive") ? "/api/projects/:projectId" + path : "/api/projects/:projectId/cursor-jobs/:jobId" + path}"`);
      expect(i, path).toBeGreaterThan(0);
      const body = app.slice(i, i + 400);
      expect(/await requireAuth\(c\)|await recursiveJobRoute\(c\)/.test(body), path).toBe(true);
    }
    expect(app).toContain("await requireAuth(c);\n  const p = loadProjects().get(c.req.param(\"projectId\") || \"\");");
    // cursor.ts (the chat/WS surface) only records offers; it cannot accept, force, re-run or edit
    const cursorTs = readFileSync(join(srcDir, "cursor.ts"), "utf8");
    expect(/acceptCorrectionOffer|forceDone|recheck|editFinished/.test(cursorTs)).toBe(false);
  });

  test("the routes reject unauthenticated callers and non-session (MCP/bearer) tokens", async () => {
    const root = mkdtempSync(join(tmpdir(), "hb-p3-routes-"));
    // the route handlers throw before touching anything; run against the real app object
    const { app } = await import("../../src/app");
    for (const [method, path, body] of [
      ["POST", "/api/projects/demo/cursor-jobs/x/recheck", "{}"],
      ["POST", "/api/projects/demo/cursor-jobs/x/force-done", '{"confirm":true}'],
      ["POST", "/api/projects/demo/cursor-jobs/x/checklist/edit", '{"items":[{"text":"a"}]}'],
      ["POST", "/api/projects/demo/cursor-jobs/x/checklist/approve", "{}"],
      ["POST", "/api/projects/demo/recursive-offers/o/accept", '{"target":"profile"}'],
      ["POST", "/api/projects/demo/recursive-offers/o/decline", "{}"],
      ["GET", "/api/projects/demo/recursive-holdouts", ""],
      ["POST", "/api/projects/demo/recursive-holdouts", "{}"],
    ] as const) {
      for (const headers of [{}, { authorization: "Bearer not-a-real-token" }] as Record<string, string>[]) {
        const res = await app.request(path, { method, body, headers: { "content-type": "application/json", ...headers } });
        // same rejection as a known auth-gated route gets with these exact credentials (401 normally; 503 when this
        // host has no password set yet): never a 2xx, never reaches the handler body
        const control = await app.request("/api/recursive/settings", { headers });
        expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(control.status);
        expect(res.status).toBeGreaterThanOrEqual(400);
      }
    }
    void root;
  });
});

describe("AC16 correction detection (heuristic)", () => {
  const PREV = "Change src/a.ts to export 2 and update the README";
  test("corrections and repeated requirements are detected", () => {
    expect(detectCorrection("You forgot to update the README, I asked for that.", PREV)?.kind).toMatch(/correction|repeat/);
    expect(detectCorrection("No, that's wrong - src/a.ts still exports 1", PREV)).not.toBeNull();
    expect(detectCorrection("Always run the linter before you finish.", PREV)?.text).toContain("linter");
    expect(detectCorrection("Make sure the tests still pass, don't forget the README", PREV)).not.toBeNull();
    expect(detectCorrection("Change src/a.ts to export 2 and update the README please", PREV)?.kind).toBe("repeat");
    expect(detectCorrection("It still doesn't work after your change", PREV)).not.toBeNull();
  });
  test("false positives are avoided: thanks, plain questions, unrelated new tasks, too short/long", () => {
    for (const t of ["Thanks, looks good!", "great, perfect", "Can you explain how the reviewer works?", "Now add a dark mode toggle to the settings page", "ok", "x".repeat(2500), "what does this function do?"]) {
      expect(detectCorrection(t, PREV), t.slice(0, 40)).toBeNull();
    }
  });
});

describe("AC16 offers: OFFER only, never auto-save", () => {
  test("a correction follow-up creates an offer on the chat's latest job; NOTHING is saved (profile + checklist untouched)", async () => {
    const j = await failedJob({ chatId: "chat-x" });
    const before = JSON.stringify(getCursorJob(j.id)!.recursive!.items);
    const offer = noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-x", text: "You forgot to update the README, that was part of what I asked.", source: "web" });
    expect(offer).not.toBeNull();
    const pub = getCursorJob(j.id)!.recursive!;
    expect(pub.offers!.length).toBe(1);
    expect(pub.offers![0]!.text).toContain("README");
    expect(JSON.stringify(pub.items)).toBe(before); // checklist untouched
    expect(existsSync(profilePath)).toBe(false); // profile file never written
    expect(loadRecursiveSettings(profilePath).profile.projects.demo).toBeUndefined();
    // same sentence again: no duplicate offer
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-x", text: "You forgot to update the README, that was part of what I asked.", source: "web" })).toBeNull();
  });

  test("MCP / system follow-ups never produce offers; no prior job or a running job -> none; non-corrections -> none", async () => {
    const j = await failedJob({ chatId: "chat-m" });
    const text = "You forgot to update the README, I asked for that.";
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-m", text, source: "mcp" })).toBeNull();
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-m", text, source: "system" })).toBeNull();
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-m", text, source: undefined })).toBeNull();
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "never-ran", text, source: "web" })).toBeNull();
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-m", text: "Thanks!", source: "web" })).toBeNull();
    expect(getCursorJob(j.id)!.recursive!.offers).toBeUndefined();
    // a still-running recheck blocks offers too
    recheckRecursiveJob(j.id, "demo");
    expect(noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-m", text, source: "web" })).toBeNull();
    await waitFor(j.id, (s) => s !== "running");
  });

  test("decline saves nothing and removes the offer", async () => {
    const j = await failedJob({ chatId: "chat-d" });
    const o = noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-d", text: "No, that's wrong, you missed the README.", source: "web" })!;
    expect(declineCorrectionOffer("demo", o.id).ok).toBe(true);
    expect(getCursorJob(j.id)!.recursive!.offers).toBeUndefined();
    expect(existsSync(profilePath)).toBe(false);
    expect(acceptCorrectionOffer("demo", o.id, { target: "profile" }).ok).toBe(false); // already declined
  });

  test("accept -> profile appends ONE check to this project's profile (starting from the default), deduped; other projects untouched", async () => {
    await failedJob({ chatId: "chat-p" });
    const o = noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-p", text: "Always update the README when behaviour changes.", source: "web" })!;
    expect(acceptCorrectionOffer("other", o.id, { target: "profile" }).ok).toBe(false); // wrong project
    expect(acceptCorrectionOffer("demo", o.id, { target: "profile", text: "Update the README when behaviour changes" })).toMatchObject({ ok: true, savedTo: "profile" });
    const s = loadRecursiveSettings(profilePath);
    expect(s.profile.projects.demo).toEqual([...DEFAULT_SETTINGS.profile.default, "Update the README when behaviour changes"]);
    expect(s.profile.default).toEqual(DEFAULT_SETTINGS.profile.default);
    expect(acceptCorrectionOffer("demo", o.id, { target: "profile" }).ok).toBe(false); // once
  });

  test("accept -> checklist adds ONE new unverified RUNNABLE item to the finished job; status stays NEEDS_YOU until a re-run", async () => {
    const j = await failedJob({ chatId: "chat-c" });
    const o = noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-c", text: "You forgot the README, make sure it is updated.", source: "web" })!;
    expect(acceptCorrectionOffer("demo", o.id, { target: "checklist" })).toMatchObject({ ok: true, savedTo: "checklist" });
    const after = getCursorJob(j.id)!;
    const added = after.recursive!.items.find((i) => /README/.test(i.text))!;
    expect(added.verdict).toBe("unverified");
    expect(added.kind).toBe("RUNNABLE");
    expect(after.recursive!.status).toBe("needs_you");
    expect(after.recursive!.offers).toBeUndefined();
    expect(existsSync(profilePath)).toBe(false);
  });

  test("accept validates: bad target, empty/oversize text", async () => {
    await failedJob({ chatId: "chat-v" });
    const o = noteFollowUpForCorrection({ projectId: "demo", chatId: "chat-v", text: "You forgot the README, I asked for it.", source: "web" })!;
    expect(acceptCorrectionOffer("demo", o.id, { target: "nowhere" as never }).ok).toBe(false);
    expect(acceptCorrectionOffer("demo", o.id, { target: "profile", text: "   " }).ok).toBe(false);
    expect(acceptCorrectionOffer("demo", o.id, { target: "profile", text: "y".repeat(301) }).ok).toBe(false);
    expect(existsSync(profilePath)).toBe(false);
  });
});

describe("syncUpstream per round", () => {
  test("NOT done mid-run (documented): the engine syncs once, before the baseline", () => {
    const src = readFileSync(join(import.meta.dir, "..", "..", "src", "recursive", "engine.ts"), "utf8");
    expect(src.match(/deps\.syncUpstream\(/g)!.length).toBe(1);
    void sh;
  });
});
