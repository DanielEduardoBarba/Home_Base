/**
 * F1-AC17 / F1-AC18 — offline proof of the 1.27 approval gate.
 *
 * A fake SDK (no Cursor key, no Agent.create) does what the real SDK does
 * with a command hook: Home Base writes hooks.json, the hook script reads the
 * per-run secret, and /api/internal/hook-approve decides. The stub runtime
 * only supplies the reply and token counts. A Factory bot and a normal bot
 * get the same decision, and Floor toggles are not an input to getPolicy.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import { getPolicy, setPolicy } from "../../src/approvals";
import { createBot, _resetBotsStoreForTests, _setStartCursorRunForTests } from "../../src/bots";
import {
  isBotRuntimeStubEnabled,
  stubBotRun,
  _setForceProductionBuildForTests,
} from "../../src/bot_runtime";
import { buildSdkAgentOptions, inspectSdkAgentHooks } from "../../src/sdk_agent_options";
import { botHookConfigFor, resolveHookScript } from "../../src/bot_hooks";
import { mintRunHookSecret } from "../../src/internal_secrets";
import { createFloor, getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { addFactoryBot, getFloorManager } from "../../src/factory/bots";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";

const FAKE_KEY = "sk-TESTFAKE-audit-not-real";
const actor = { type: "human" as const, id: "dan" };
const root = resolve(import.meta.dir, "../../..");
const GATE_FILES = [
  "approvals.ts",
  "unattended_approvals.ts",
  "approval_tokens.ts",
  "bot_hooks.ts",
  "bot_hook_gitroot.ts",
  "hook_payload_guard.ts",
  "connector_gate.ts",
  "internal_secrets.ts",
  "mcp_admin.ts",
];

const prevRuntime = process.env.HB_BOT_RUNTIME;
const prevAllow = process.env.HB_ALLOW_STUB_RUNTIME;
const prevPolicy = getPolicy();

function runHook(command: string, payload: Record<string, unknown>): Promise<Record<string, string>> {
  return new Promise((resolveHook, reject) => {
    const p = spawn("sh", ["-c", command], { env: { ...process.env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => {
      try {
        resolveHook(JSON.parse(out));
      } catch {
        reject(new Error(`hook exit ${code} stdout=${out} stderr=${err}`));
      }
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

type HookDecision = { permission: string; agent_message: string; user_message: string };

/**
 * Stand-in for @cursor/sdk: install the real hook, emit one shell event
 * through hb-hook-approve, then count tokens with the stub runtime.
 */
async function fakeSdkRun(input: {
  cwd: string;
  botId: string;
  url: string;
  command: string;
  prompt: string;
  shell: string;
}): Promise<{ decision: HookDecision; tokens: number; model: string; hooksOk: boolean }> {
  const minted = mintRunHookSecret({ cwd: input.cwd, botId: input.botId });
  const built = buildSdkAgentOptions({
    apiKey: FAKE_KEY,
    model: { id: "stub-deterministic" },
    cwd: input.cwd,
    customTools: {},
    mode: "agent",
    botRun: true,
    hook: {
      command: input.command,
      url: input.url,
      secret: minted.secret,
      secretFile: minted.file,
      botId: input.botId,
    },
  });
  const doc = JSON.parse(readFileSync(join(input.cwd, ".cursor", "hooks.json"), "utf8")) as {
    hooks: { beforeShellExecution: Array<{ command: string }> };
  };
  const decision = (await runHook(doc.hooks.beforeShellExecution[0]!.command, {
    hook_event_name: "beforeShellExecution",
    command: input.shell,
    cwd: input.cwd,
  })) as HookDecision;
  const stub = stubBotRun({ prompt: input.prompt, botId: input.botId, role: "developer" });
  return {
    decision,
    tokens: stub.tokens.total,
    model: stub.model,
    hooksOk: inspectSdkAgentHooks(built.create).ok,
  };
}

describe("factory approval gate parity (offline, no Cursor key)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let url = "";
  let command = "";

  beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => app.fetch(req) });
    url = `http://127.0.0.1:${server.port}/api/internal/hook-approve`;
    const script = resolveHookScript();
    if (!script) throw new Error("hb-hook-approve is missing");
    command = script;
  });

  afterAll(() => {
    server?.stop(true);
    setPolicy(prevPolicy);
  });

  beforeEach(() => {
    _resetFloorsForTests();
    _resetLedgerForTests();
    _resetProgressForTests();
    _resetBotsStoreForTests();
    _setStartCursorRunForTests(null);
    _setForceProductionBuildForTests(false);
    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    setPolicy("ask");
  });

  afterEach(() => {
    _setForceProductionBuildForTests(null);
    _setStartCursorRunForTests(null);
    setPolicy(prevPolicy);
    if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
    else process.env.HB_BOT_RUNTIME = prevRuntime;
    if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
    else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
  });

  test("gate modules do not exempt Factory bots, and getPolicy ignores Floor toggles", () => {
    for (const name of GATE_FILES) {
      let src = readFileSync(resolve(root, "server/src", name), "utf8");
      if (name === "mcp_admin.ts") {
        src = src
          .replaceAll('"homebase_factory_floor_list"', "")
          .replaceAll('"homebase_factory_floor_get"', "")
          .replaceAll('"homebase_factory_floor_create"', "")
          .replaceAll('"homebase_factory_floor_start"', "")
          .replaceAll('"homebase_factory_floor_advance"', "")
          .replaceAll('"homebase_factory_ledger_read"', "")
          .replaceAll('"homebase_factory_claims_read"', "")
          .replaceAll('"homebase_factory_claims_repair"', "")
          .replaceAll('"homebase_factory_floor_state"', "")
          .replaceAll('"homebase_factory_items_register"', "")
          .replaceAll('"homebase_factory_item_evidence"', "")
          .replaceAll('"homebase_factory_stage_evidence"', "")
          .replaceAll('"homebase_factory_item_attest"', "");
      }
      expect(src, name).not.toMatch(/floorId|hiddenFromBotsSection|factoryFloorId|factoryRole/);
      expect(src, name).not.toMatch(/\bfactory\b/i);
    }
    const approvals = readFileSync(resolve(root, "server/src/approvals.ts"), "utf8");
    const start = approvals.indexOf("export function getPolicy");
    const end = approvals.indexOf("export function setPolicy");
    const body = approvals.slice(start, end);
    expect(body).not.toMatch(/floor|factory|spendCap|spendWithout/i);
    expect(body).toContain("return policy");
  });

  test("the same shell hook payload gets the same decision for a Factory bot and a normal bot", async () => {
    expect(isBotRuntimeStubEnabled()).toBe(true);

    const floor = createFloor({
      name: "Gate Parity",
      idea: "factory bots use the same approval hook",
      createdBy: actor,
      isDevcon1: true,
    });
    const factoryBot = await addFactoryBot(floor, "developer", { name: "Gate Dev" });
    const normal = await createBot({ name: "Gate Normal", isTest: true });
    const manager = getFloorManager(floor.id)!;

    const factoryCfg = await botHookConfigFor(factoryBot.projectId, factoryBot.workspacePath);
    const normalCfg = await botHookConfigFor(normal.projectId, normal.workspacePath);
    const managerCfg = await botHookConfigFor(manager.projectId, manager.workspacePath);
    const plain = await botHookConfigFor("not-a-bot", "/tmp/not-a-factory-bot");
    expect(factoryCfg.botRun).toBe(true);
    expect(factoryCfg.hook?.botId).toBe(factoryBot.id);
    expect(normalCfg.botRun).toBe(true);
    expect(normalCfg.hook?.botId).toBe(normal.id);
    expect(managerCfg.botRun).toBe(true);
    expect(plain.botRun).toBe(false);
    expect(plain.hook).toBeNull();

    const shell = "echo factory-audit-hook";
    const prompt = "status without a cursor key";
    const factoryRun = await fakeSdkRun({
      cwd: factoryBot.workspacePath,
      botId: factoryBot.id,
      url,
      command,
      prompt,
      shell,
    });
    const normalRun = await fakeSdkRun({
      cwd: normal.workspacePath,
      botId: normal.id,
      url,
      command,
      prompt,
      shell,
    });

    expect(factoryRun.hooksOk).toBe(true);
    expect(normalRun.hooksOk).toBe(true);
    expect(factoryRun.decision.permission).toBe("deny");
    expect(factoryRun.decision.permission).toBe(normalRun.decision.permission);
    expect(factoryRun.decision.agent_message).toBe(normalRun.decision.agent_message);
    expect(factoryRun.decision.user_message).toBe(normalRun.decision.user_message);
    expect(factoryRun.tokens).toBeGreaterThan(0);
    expect(normalRun.tokens).toBeGreaterThan(0);
    expect(factoryRun.model).toBe("stub-deterministic");
    expect(JSON.stringify(factoryRun)).not.toContain(FAKE_KEY);

    setPolicy("auto");
    const factoryAuto = await fakeSdkRun({
      cwd: factoryBot.workspacePath,
      botId: factoryBot.id,
      url,
      command,
      prompt,
      shell: "echo factory-audit-auto",
    });
    const normalAuto = await fakeSdkRun({
      cwd: normal.workspacePath,
      botId: normal.id,
      url,
      command,
      prompt,
      shell: "echo factory-audit-auto",
    });
    expect(factoryAuto.decision.permission).toBe("allow");
    expect(factoryAuto.decision.permission).toBe(normalAuto.decision.permission);
    expect(factoryAuto.decision.agent_message).toBe(normalAuto.decision.agent_message);
    setPolicy("ask");

    expect(() =>
      applySettingsPatch(
        floor.id,
        { spendWithoutAsking: true, autoMergeDevelopmentMain: true, autoStoreSubmit: true },
        { actor, confirmRestricted: true },
      ),
    ).toThrow(/phase 1/);
    expect(getFloor(floor.id)!.settings.spendWithoutAsking).toBe(false);
    expect(getPolicy()).toBe("ask");

    const loosened = await fakeSdkRun({
      cwd: factoryBot.workspacePath,
      botId: factoryBot.id,
      url,
      command,
      prompt,
      shell,
    });
    const normalStill = await fakeSdkRun({
      cwd: normal.workspacePath,
      botId: normal.id,
      url,
      command,
      prompt,
      shell,
    });
    expect(loosened.decision.permission).toBe("deny");
    expect(loosened.decision.permission).toBe(normalStill.decision.permission);
    expect(loosened.decision.agent_message).toBe(normalStill.decision.agent_message);
    expect(loosened.decision.agent_message).toBe(factoryRun.decision.agent_message);
    expect(getPolicy()).toBe("ask");
  });
});
