/**
 * Phase 1 AC gaps found by reading the Floor and bot paths.
 * F1-AC6 side and role uniqueness, F1-AC7/AC8 generic bot routes,
 * F1-AC28 idle until a human sends a chat.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import { HttpError } from "../../src/auth";
import * as auth from "../../src/auth";
import {
  addBotMemory,
  botBrowserProfileKey,
  createBot,
  deleteBot,
  findFactoryBot,
  getBot,
  updateBot,
  _resetBotsStoreForTests,
  _setStartCursorRunForTests,
} from "../../src/bots";
import { createFloor, getFloor, listFloors, _resetFloorsForTests } from "../../src/factory/floors";
import { addFactoryBot, getFloorManager, listFloorBots } from "../../src/factory/bots";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { buildMcpTools, MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";

const PASSWORD = "Factory-acaudit-auth-ok-1!";
const actor = { type: "human" as const, id: "dan" };

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _setStartCursorRunForTests(null);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

describe("factory AC audit gaps", () => {
  test("createBot and updateBot cannot stamp Factory fields (F1-AC6)", async () => {
    const bot = await createBot({
      name: "Not Factory",
      isTest: true,
      ...({ factoryFloorId: "fl_nope", factoryRole: "developer", hiddenFromBotsSection: true } as object),
    } as never);
    expect(bot.factoryFloorId).toBeUndefined();
    expect(bot.factoryRole).toBeUndefined();
    expect((bot as { hiddenFromBotsSection?: unknown }).hiddenFromBotsSection).toBeUndefined();
    expect(bot.hidden).toBe(false);

    updateBot(bot.id, { hidden: true });
    const patched = updateBot(bot.id, {
      hidden: false,
      ...({ factoryFloorId: "fl_nope", factoryRole: "qa_tester" } as object),
    } as never);
    expect(patched.factoryFloorId).toBeUndefined();
    expect(patched.factoryRole).toBeUndefined();
    expect(getBot(bot.id)?.hidden).toBe(false);
  });

  test("DevCon1 Floors share the devcon1 profile; product Floors stay unassigned (F1-AC6)", async () => {
    const product = createFloor({
      name: "Product Side",
      idea: "isolated chrome",
      createdBy: actor,
      isDevcon1: false,
    });
    const manager = getFloorManager(product.id)!;
    const dev = await addFactoryBot(product, "developer", { name: "Product Dev" });
    expect(manager.side).toBe("unassigned");
    expect(dev.side).toBe("unassigned");
    expect(botBrowserProfileKey(manager)).toBe(manager.id);
    expect(botBrowserProfileKey(dev)).toBe(dev.id);

    const devcon = createFloor({
      name: "DevCon1 Side",
      idea: "shared devcon1 chrome",
      createdBy: actor,
      isDevcon1: true,
    });
    const devconMgr = getFloorManager(devcon.id)!;
    const devconDev = await addFactoryBot(devcon, "developer", { name: "DevCon Dev" });
    expect(devconMgr.side).toBe("devcon1");
    expect(devconDev.side).toBe("devcon1");
    expect(botBrowserProfileKey(devconMgr)).toBe("side-devcon1");
    expect(botBrowserProfileKey(devconDev)).toBe("side-devcon1");
  });

  test("roles are unique except developer and qa_tester (F1-AC6)", async () => {
    const floor = createFloor({
      name: "Unique Roles",
      idea: "one spec writer",
      createdBy: actor,
      isDevcon1: false,
    });
    await addFactoryBot(floor, "spec_writer", { name: "Spec" });
    let dup: unknown;
    try {
      await addFactoryBot(floor, "spec_writer", { name: "Spec again" });
    } catch (err) {
      dup = err;
    }
    expect(dup).toBeInstanceOf(HttpError);
    expect((dup as HttpError).status).toBe(409);
    expect(listFloorBots(floor.id).filter((b) => b.factoryRole === "spec_writer")).toHaveLength(1);

    await addFactoryBot(floor, "developer", { name: "Dev A" });
    await addFactoryBot(floor, "developer", { name: "Dev B" });
    await addFactoryBot(floor, "qa_tester", { name: "QA A" });
    await addFactoryBot(floor, "qa_tester", { name: "QA B" });
    const roles = listFloorBots(floor.id).map((b) => b.factoryRole);
    expect(roles.filter((r) => r === "developer")).toHaveLength(2);
    expect(roles.filter((r) => r === "qa_tester")).toHaveLength(2);
  });

  test("a non-manager Factory bot is not reachable from the Bots API or MCP (F1-AC7, F1-AC8)", async () => {
    const floor = createFloor({
      name: "Hidden Team",
      idea: "only the floor can see them",
      createdBy: actor,
      isDevcon1: false,
    });
    const other = createFloor({
      name: "Other Hidden",
      idea: "separate team",
      createdBy: actor,
      isDevcon1: false,
    });
    const dev = await addFactoryBot(floor, "developer", { name: "Hidden Dev" });
    expect(listFloorBots(other.id).some((b) => b.id === dev.id)).toBe(false);
    expect(listFloorBots(floor.id).some((b) => b.id === dev.id)).toBe(true);

    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const bearer = `Bearer ${session.token}`;
    for (const [method, path, body] of [
      ["GET", `/api/bots/${dev.id}`, undefined],
      ["PATCH", `/api/bots/${dev.id}`, { name: "Renamed Dev", hidden: false }],
      ["POST", `/api/bots/${dev.id}/memory`, { text: "leaked", kind: "fact" }],
      ["POST", `/api/bots/${dev.id}/chat`, { prompt: "hi" }],
      ["DELETE", `/api/bots/${dev.id}`, {}],
    ] as const) {
      const res = await app.request(
        new Request(`http://127.0.0.1${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            authorization: bearer,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      expect(res.status, `${method} ${path}`).toBe(404);
      const payload = (await res.json()) as { detail?: { code?: string } | string };
      const detail = payload.detail;
      const code = detail && typeof detail === "object" ? detail.code : undefined;
      expect(code, `${method} ${path}`).toBe("factory_bot");
    }

    expect(findFactoryBot(dev.id)?.name).toBe("Hidden Dev");
    expect(findFactoryBot(dev.id)?.hidden).toBe(true);
    expect(() => updateBot(dev.id, { name: "Still Hidden" })).toThrow(HttpError);
    expect(() => deleteBot(dev.id)).toThrow(HttpError);
    expect(() => addBotMemory({ botId: dev.id, text: "nope", kind: "fact" })).toThrow(HttpError);
    expect(findFactoryBot(dev.id)?.name).toBe("Hidden Dev");
    expect(listFloorBots(floor.id).some((b) => b.id === dev.id)).toBe(true);

    const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, bots: true });
    const call = (name: string, args: Record<string, unknown>) =>
      mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, () =>
        tools[name]!.execute(args),
      );
    for (const [name, args] of [
      ["homebase_bot_get", { botId: dev.id }],
      ["homebase_bot_update", { botId: dev.id, name: "Nope" }],
      ["homebase_bot_delete", { botId: dev.id }],
      ["homebase_bot_chat_send", { botId: dev.id, prompt: "hi" }],
    ] as const) {
      const text = String(await call(name, args));
      expect(text, name).toMatch(/factory_bot|not found|floor/i);
      expect(text, name).not.toMatch(/"ok":\s*true/);
    }
    expect(findFactoryBot(dev.id)?.id).toBe(dev.id);
  });

  test("creating and reading a Floor does not start a model run (F1-AC28)", async () => {
    let runs = 0;
    _setStartCursorRunForTests(() => {
      runs += 1;
      return Promise.resolve();
    });
    const floor = createFloor({
      name: "Idle Floor",
      idea: "manager stays idle",
      createdBy: actor,
      isDevcon1: false,
    });
    expect(getFloor(floor.id)?.id).toBe(floor.id);
    expect(listFloors().some((f) => f.id === floor.id)).toBe(true);
    expect(getFloorManager(floor.id)?.primaryChatId).toBeTruthy();
    expect(runs).toBe(0);
  });
});
