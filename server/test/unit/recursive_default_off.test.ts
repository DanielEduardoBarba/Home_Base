/**
 * Recursive overlay defaults off at every job entry point.
 * A missing flag follows the app-wide setting (fresh install: off).
 * An explicit true or false is kept.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import {
  _resetBotsStoreForTests,
  _setStartCursorRunForTests,
  botChatSend,
  createBot,
} from "../../src/bots";
import { applyPresetRecursiveDefault, loadPreset } from "../../src/config";
import { chatSendWantsRecursive, handleCursorMessage, startCursorRun } from "../../src/cursor";
import {
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  _setRecursiveMinBudgetForTests,
  _setRecursiveReportDirForTests,
  _setRecursiveRolesForTests,
  _setRecursiveSettingsForTests,
  _setRecursiveWorkRootForTests,
  getCursorJob,
  listCursorJobs,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { ensureFloorManager, getFloorManager } from "../../src/factory/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import * as tools from "../../src/homebase_tools";
import {
  DEFAULT_SETTINGS,
  _setRecursiveSettingsLoaderForTests,
  loadRecursiveSettings,
  resolveRecursiveEnabled,
} from "../../src/recursive/settings";
import { createStubRoles, type StubScript } from "../../src/recursive/stub";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import { makeFixture, type Fixture } from "./_recursive_fixture";

const PASSWORD = "Recursive-default-off-ok-1!";
const actor = { type: "human" as const, id: "dan" };

let fx: Fixture;
let reportDir: string;
const script: StubScript = {
  checklist: { items: [{ text: "tests pass" }, { text: "build ok" }, { text: "matches prompt" }], allowedPaths: ["src/a.ts"] },
  worker: [{ writes: { "src/a.ts": "export const a = 2;\n" } }],
  reviewer: [{}],
};

function settings(on: boolean) {
  return { ...structuredClone(DEFAULT_SETTINGS), defaultForNewChats: on };
}

function useAppDefault(on: boolean) {
  const next = settings(on);
  _setRecursiveSettingsLoaderForTests(() => next);
  _setRecursiveSettingsForTests(() => next);
}

beforeEach(() => {
  fx = makeFixture();
  reportDir = mkdtempSync(join(tmpdir(), "hb-rec-default-"));
  _resetBotsStoreForTests();
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _setFactoryInstanceForTests(false);
  _resetCursorJobsForTests();
  _setStartCursorRunForTests(null);
  useAppDefault(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
  const tabs: Array<{ id: string; running: boolean; messages: unknown[]; title: string; cwd: string }> = [];
  let n = 0;
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: () => ({ path: fx.repo }),
    createChat: ((_p: string, o: { title?: string; cwd?: string }) => {
      const t = { id: `chat-${++n}`, running: false, messages: [], title: o.title || "", cwd: o.cwd || "" };
      tabs.push(t);
      return t;
    }) as never,
    workspace: (() => ({ tabs })) as never,
    runner: async () => undefined,
    validateModel: async () => undefined,
    lastRunError: () => undefined,
    modelIds: async () => ["auto"],
  });
  _setRecursiveRolesForTests((ctx) => createStubRoles(script, { repoCwd: ctx.cwd }).roles);
  _setRecursiveWorkRootForTests(fx.workRoot);
  _setRecursiveMinBudgetForTests(3_600_000);
  _setRecursiveReportDirForTests(reportDir);
});

afterEach(() => {
  _setStartCursorRunForTests(null);
  _setRecursiveSettingsLoaderForTests(null);
  _setRecursiveSettingsForTests(null);
  _setCursorJobDepsForTests(null);
  _setRecursiveRolesForTests(null);
  _setRecursiveWorkRootForTests(undefined);
  _setRecursiveMinBudgetForTests(undefined);
  _setRecursiveReportDirForTests(null);
  _resetCursorJobsForTests();
  fx.cleanup();
});

describe("app-wide Recursive default", () => {
  test("fresh install and a saved file missing the flag are off, and an explicit true stays true", () => {
    expect(DEFAULT_SETTINGS.defaultForNewChats).toBe(false);
    expect(resolveRecursiveEnabled()).toBe(false);
    const missing = join(fx.root, "no-such-settings.json");
    expect(loadRecursiveSettings(missing).defaultForNewChats).toBe(false);

    const partial = join(fx.root, "partial.json");
    writeFileSync(partial, JSON.stringify({ maxRounds: 2, checklistModel: "auto" }));
    expect(loadRecursiveSettings(partial).defaultForNewChats).toBe(false);

    const nulled = join(fx.root, "null.json");
    writeFileSync(nulled, JSON.stringify({ defaultForNewChats: null }));
    expect(loadRecursiveSettings(nulled).defaultForNewChats).toBe(false);

    const savedOn = join(fx.root, "on.json");
    writeFileSync(savedOn, JSON.stringify({ ...DEFAULT_SETTINGS, defaultForNewChats: true }));
    expect(loadRecursiveSettings(savedOn).defaultForNewChats).toBe(true);
    expect(loadRecursiveSettings(savedOn).defaultForNewChats).toBe(true);
  });

  test("GET /api/recursive/settings reports the fresh-install default off", async () => {
    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const res = await app.request(
      new Request("http://127.0.0.1/api/recursive/settings", {
        headers: { authorization: `Bearer ${session.token}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { settings: { defaultForNewChats: boolean }; defaults: { defaultForNewChats: boolean } };
    expect(body.defaults.defaultForNewChats).toBe(false);
    expect(body.settings.defaultForNewChats).toBe(false);
  });
});

describe("preset loader", () => {
  test("committed presets default Recursive off and an explicit true is kept", () => {
    for (const name of ["example", "homebase", "unity"]) {
      const preset = loadPreset(name);
      expect(preset.recursive).toBe(false);
    }
    expect(applyPresetRecursiveDefault({ id: "kept", recursive: true }).recursive).toBe(true);
    expect(applyPresetRecursiveDefault({ id: "missing" }).recursive).toBe(false);
  });
});

describe("job entry points", () => {
  test("startCursorJob, MCP, and the chat send gate are off when the flag is missing and on when set", async () => {
    const plain = await startCursorJob({ projectId: "p-plain", prompt: "plain job", waitMs: 0 });
    expect(plain.mode).not.toBe("recursive");

    useAppDefault(true);
    const fromGlobal = await startCursorJob({ projectId: "p-global", prompt: "follow the app setting", waitMs: 0 });
    expect(fromGlobal.mode).toBe("recursive");

    const explicitAgent = await startCursorJob({ projectId: "p-agent", prompt: "base mode only", mode: "agent", waitMs: 0 });
    expect(explicitAgent.mode).toBe("agent");

    useAppDefault(false);
    const opted = await startCursorJob({ projectId: "p-opt", prompt: "opt in", mode: "recursive", waitMs: 0 });
    expect(opted.mode).toBe("recursive");

    const mcp = () => tools.buildMcpTools({ ...tools.MCP_FEATURE_DEFAULTS, projects: true });
    const call = async (args: Record<string, unknown>) =>
      JSON.parse(String(await mcp().homebase_cursor_job!.execute(args))) as { ok: boolean; job?: { mode?: string }; error?: string };

    _resetCursorJobsForTests();
    const mcpOff = await call({ projectId: "p-mcp-off", prompt: "mcp omitted" });
    expect(mcpOff.ok).toBe(true);
    expect(mcpOff.job?.mode).not.toBe("recursive");

    const mcpOn = await call({ projectId: "p-mcp-on", prompt: "mcp explicit", recursive: true });
    expect(mcpOn.ok).toBe(true);
    expect(mcpOn.job?.mode).toBe("recursive");

    useAppDefault(true);
    const mcpGlobal = await call({ projectId: "p-mcp-global", prompt: "mcp follows setting" });
    expect(mcpGlobal.ok).toBe(true);
    expect(mcpGlobal.job?.mode).toBe("recursive");

    const mcpForcedOff = await call({ projectId: "p-mcp-force", prompt: "mcp forced off", recursive: false });
    expect(mcpForcedOff.ok).toBe(true);
    expect(mcpForcedOff.job?.mode).not.toBe("recursive");

    useAppDefault(false);
    expect(chatSendWantsRecursive({ type: "send", prompt: "hi", mode: "agent" })).toBe(false);
    expect(chatSendWantsRecursive({ type: "send", prompt: "hi", recursive: true })).toBe(true);
    expect(chatSendWantsRecursive({ type: "send", prompt: "hi", mode: "recursive" })).toBe(true);
    useAppDefault(true);
    expect(chatSendWantsRecursive({ type: "send", prompt: "hi", mode: "agent" })).toBe(true);
    expect(chatSendWantsRecursive({ type: "send", prompt: "hi", recursive: false })).toBe(false);

    useAppDefault(false);
    const before = listCursorJobs().length;
    const sent: unknown[] = [];
    await handleCursorMessage("demo", { type: "send", prompt: "", chatId: "none" }, (m) => sent.push(m));
    expect(listCursorJobs().length).toBe(before);

    useAppDefault(false);
    _resetCursorJobsForTests();
    await handleCursorMessage(
      "p-ws",
      { type: "send", prompt: "Change src/a.ts to export 2", recursive: true },
      (m) => sent.push(m),
    );
    let started = listCursorJobs().find((j) => j.prompt.startsWith("Change src/a.ts"));
    for (let i = 0; i < 40 && !started; i++) {
      await Bun.sleep(25);
      started = listCursorJobs().find((j) => j.prompt.startsWith("Change src/a.ts"));
    }
    expect(started?.mode).toBe("recursive");
    if (started) {
      for (let i = 0; i < 80 && getCursorJob(started.id)?.status === "running"; i++) await Bun.sleep(25);
    }
  });

  test("startCursorRun follows the app-wide setting when the caller omits recursive", async () => {
    const tabs: Array<{ id: string; running: boolean; messages: unknown[]; title: string; cwd: string }> = [
      { id: "worker-chat", running: false, messages: [], title: "w", cwd: fx.repo },
    ];
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: () => ({ path: fx.repo }),
      createChat: (() => tabs[0]) as never,
      workspace: (() => ({ tabs })) as never,
      runner: async (_p: string, o: CursorJobRunOpts) => {
        o.onStarted?.();
      },
      validateModel: async () => undefined,
      lastRunError: () => undefined,
      modelIds: async () => ["auto"],
    });
    useAppDefault(true);
    await startCursorRun("demo", {
      chatId: "worker-chat",
      prompt: "Change src/a.ts to export 2",
      model: "auto",
      mode: "agent",
    });
    const job = listCursorJobs().find((j) => j.chatId === "worker-chat");
    expect(job?.mode).toBe("recursive");

    useAppDefault(false);
    _resetCursorJobsForTests();
    await startCursorRun("demo", {
      chatId: "worker-chat",
      prompt: "   ",
      model: "auto",
      mode: "agent",
    });
    expect(listCursorJobs().some((j) => j.mode === "recursive")).toBe(false);
  });

  test("bot and factory chat routes stay off unless opted in, and a saved explicit true is honored", async () => {
    const seen: Array<Record<string, unknown>> = [];
    _setStartCursorRunForTests(async (_projectId, opts) => {
      seen.push(opts);
      const done = opts.onStartResult as ((r: { ok: boolean }) => void) | undefined;
      done?.({ ok: true });
    });
    const bot = await createBot({ name: "recursion-default-bot", isTest: true });
    const session = await auth.issueJwt({ kind: "session", ttl: 3600 });
    const postBot = (body: Record<string, unknown>) =>
      app.request(
        new Request(`http://127.0.0.1/api/bots/${bot.id}/chat`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${session.token}`,
          },
          body: JSON.stringify(body),
        }),
      );

    const off = await postBot({ prompt: "bot omitted" });
    expect(off.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(false);

    const opted = await postBot({ prompt: "bot opted in", recursive: true });
    expect(opted.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(true);

    useAppDefault(true);
    const globalOn = await postBot({ prompt: "bot follows setting" });
    expect(globalOn.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(true);

    const forced = await postBot({ prompt: "bot forced off", recursive: false });
    expect(forced.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(false);

    const direct = await botChatSend({ botId: bot.id, prompt: "direct explicit", recursive: true });
    expect(direct.ok).toBe(true);
    expect(seen.at(-1)?.recursive).toBe(true);

    useAppDefault(false);
    const floor = createFloor({ name: "RecDefault", idea: "stay off", createdBy: actor, isDevcon1: false });
    ensureFloorManager(floor);
    const mgr = getFloorManager(floor.id);
    expect(mgr).toBeTruthy();
    const csrf = "csrf-recursion-default";
    const factoryRes = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/bots/${mgr!.id}/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ prompt: "factory omitted" }),
      }),
    );
    expect(factoryRes.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(false);

    useAppDefault(true);
    const factoryOn = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/bots/${mgr!.id}/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ prompt: "factory follows setting" }),
      }),
    );
    expect(factoryOn.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(true);

    const factoryOff = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/bots/${mgr!.id}/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
        body: JSON.stringify({ prompt: "factory explicit off", recursive: false }),
      }),
    );
    expect(factoryOff.status).toBe(200);
    expect(seen.at(-1)?.recursive).toBe(false);
  });
});
