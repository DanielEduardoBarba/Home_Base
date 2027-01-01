/**
 * Factory operator MCP. Reads, plus claims repair (the damaged-ledger write).
 * Leak retries for the Floor Manager and the 13th bot.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { createBot, _resetBotsStoreForTests } from "../../src/bots";
import { listFloorBots } from "../../src/factory/bots";
import { appendClaim, claimsLedgerPath, _resetClaimsForTests } from "../../src/factory/claims";
import { listFloors, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import {
  MCP_FEATURE_DEFAULTS,
  MCP_TOOL_FEATURE,
  buildMcpTools,
} from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const PASSWORD = "Factory-mcp-auth-ok-1!";
const features = { ...MCP_FEATURE_DEFAULTS, factory: true as const };

function factoryWrite(path: string, token: string, body: unknown) {
  const csrf = "csrf-factory-mcp-ok";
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

function asAdmin<T>(fn: () => T | Promise<T>): Promise<T> {
  return mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, fn) as Promise<T>;
}

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

describe("factory MCP reads", () => {
  test("factory tools are the reads, create/start/advance, plus claims repair", () => {
    const tools = buildMcpTools(features);
    const factoryNames = Object.keys(tools).filter((n) => n.startsWith("homebase_factory_") || n.startsWith("homebase_floor_"));
    expect(factoryNames.sort()).toEqual([
      "homebase_factory_claims_read",
      "homebase_factory_claims_repair",
      "homebase_factory_floor_advance",
      "homebase_factory_floor_create",
      "homebase_factory_floor_get",
      "homebase_factory_floor_list",
      "homebase_factory_floor_start",
      "homebase_factory_floor_state",
      "homebase_factory_item_attest",
      "homebase_factory_item_evidence",
      "homebase_factory_items_register",
      "homebase_factory_ledger_read",
      "homebase_factory_spec_approval_request",
      "homebase_factory_stage_evidence",
    ]);
    expect(tools.homebase_floor_update).toBeUndefined();
    expect(tools.homebase_factory_bot_add).toBeUndefined();
    expect(MCP_TOOL_FEATURE.homebase_factory_floor_list).toBe("factory");
    expect(MCP_FEATURE_DEFAULTS.factory).toBe(true);
  });

  test("list, get, and ledger read go through the store and include the Floor team", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await factoryWrite("/api/factory/floors", session.token, {
      name: "McpFloor",
      idea: "reads",
      isDevcon1: false,
    });
    const floor = ((await created.json()) as { floor: { id: string }; manager: { id: string } });
    const tools = buildMcpTools(features);
    const listed = JSON.parse(String(await asAdmin(() => tools.homebase_factory_floor_list!.execute({})))) as {
      floors: Array<{ id: string }>;
    };
    expect(listed.floors.map((f) => f.id)).toContain(floor.floor.id);
    const got = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_floor_get!.execute({ floorId: floor.floor.id }))),
    ) as { team: Array<{ id: string; role: string }> };
    expect(got.team.some((b) => b.id === floor.manager.id && b.role === "floor_manager")).toBe(true);
    expect(got.team.some((b) => b.role === "auditor")).toBe(true);
    const ledger = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_ledger_read!.execute({ floorId: floor.floor.id }))),
    ) as { entries: Array<{ kind: string }> };
    expect(ledger.entries.some((e) => e.kind === "floor_created")).toBe(true);

    const roster = JSON.parse(
      String(await asAdmin(() => tools.homebase_bot_list!.execute({ includeHidden: true }))),
    ) as { bots: Array<{ id: string }> };
    expect(roster.bots.some((b) => b.id === floor.manager.id)).toBe(false);
    const one = JSON.parse(
      String(await asAdmin(() => tools.homebase_bot_get!.execute({ botId: floor.manager.id }))),
    ) as { error?: string; bot?: { id: string } };
    expect(one.bot).toBeUndefined();
    expect(one.error).toMatch(/not found/i);
  });

  test("a write tool name errors and the 13th bot is not created", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await factoryWrite("/api/factory/floors", session.token, {
      name: "McpCap",
      idea: "cap",
      isDevcon1: false,
    });
    const floorId = ((await created.json()) as { floor: { id: string } }).floor.id;
    for (let i = 0; i < 11; i++) {
      const add = await factoryWrite(`/api/factory/floors/${floorId}/bots`, session.token, {
        role: "developer",
        name: `Mcp Dev ${i}`,
      });
      expect(add.status).toBe(200);
    }
    expect(listFloorBots(floorId)).toHaveLength(12);

    const { mintMcpToken } = await import("../../src/mcp_server");
    const admin = mintMcpToken("factory-mcp-cap");
    const res = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "homebase_factory_bot_add",
          arguments: { floorId, role: "developer", name: "mcp overflow" },
        },
      }),
    });
    const text = await res.text();
    expect(text.toLowerCase()).toMatch(/unknown|not found|error|method/);
    expect(listFloorBots(floorId)).toHaveLength(12);
    expect(listFloors()).toHaveLength(1);
  });

  test("without an admin MCP context the factory reads are 403", async () => {
    const tools = buildMcpTools(features);
    for (const name of [
      "homebase_factory_floor_list",
      "homebase_factory_floor_get",
      "homebase_factory_floor_create",
      "homebase_factory_floor_start",
      "homebase_factory_floor_advance",
      "homebase_factory_ledger_read",
      "homebase_factory_claims_read",
      "homebase_factory_claims_repair",
      "homebase_factory_floor_state",
      "homebase_factory_items_register",
      "homebase_factory_item_evidence",
      "homebase_factory_stage_evidence",
      "homebase_factory_item_attest",
    ] as const) {
      let err: unknown;
      try {
        await tools[name]!.execute({ floorId: "x" });
      } catch (e) {
        err = e;
      }
      expect((err as { status?: number }).status).toBe(403);
    }
  });

  test("a run secret slipped into factory tool args is HTTP 403 and creates nothing", async () => {
    const bot = await createBot({ name: "factory-mcp-slip", isTest: true });
    const { mintRunHookSecret } = await import("../../src/internal_secrets");
    const { mintMcpToken } = await import("../../src/mcp_server");
    const run = mintRunHookSecret({ cwd: bot.workspacePath, botId: bot.id });
    const admin = mintMcpToken("factory-mcp-slip");
    const res = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "homebase_factory_floor_list",
          arguments: { secret: run.secret },
        },
      }),
    });
    expect(res.status).toBe(403);
    expect(listFloors()).toHaveLength(0);
  });

  test("admin MCP can repair a damaged claims ledger and a bot context cannot", async () => {
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const created = await factoryWrite("/api/factory/floors", session.token, {
      name: "RepairFloor",
      idea: "claims",
      isDevcon1: false,
    });
    const floorId = ((await created.json()) as { floor: { id: string } }).floor.id;
    appendClaim({
      floorId,
      step: "dev",
      ask: "add a ping route",
      claim: "added",
      evidenceRef: "diff.txt",
      evidenceShows: "ping",
      verdict: "match",
    });
    const path = claimsLedgerPath(floorId);
    const original = readFileSync(path);
    writeFileSync(path, Buffer.concat([original, Buffer.from("torn")]));
    const tools = buildMcpTools(features);
    let denied: unknown;
    try {
      await tools.homebase_factory_claims_repair!.execute({ floorId });
    } catch (err) {
      denied = err;
    }
    expect((denied as { status?: number }).status).toBe(403);
    expect(readFileSync(path).equals(Buffer.concat([original, Buffer.from("torn")]))).toBe(true);

    const repaired = JSON.parse(
      String(await asAdmin(() => tools.homebase_factory_claims_repair!.execute({ floorId }))),
    ) as { repair: { keptRows: number; sideFile: string | null; chain: { ok: boolean } } };
    expect(repaired.repair.keptRows).toBe(1);
    expect(repaired.repair.chain.ok).toBe(true);
    expect(repaired.repair.sideFile).toBeTruthy();
    expect(readFileSync(repaired.repair.sideFile!).equals(Buffer.from("torn"))).toBe(true);
    expect(readFileSync(path).equals(original)).toBe(true);
  });
});
