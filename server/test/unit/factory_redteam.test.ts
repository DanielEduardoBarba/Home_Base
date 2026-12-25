/**
 * Adversarial Factory checks: secrets, Floor Manager reachability, confirm
 * bypass, create rollback, and path escapes. Fake values only.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { createBot, listBotRoster, _resetBotsStoreForTests } from "../../src/bots";
import { handleCursorMessage } from "../../src/cursor";
import { startCursorJob } from "../../src/cursor_jobs";
import { BUNDLE_ROOT, RUNTIME_DIR } from "../../src/config";
import { ensureFloorManager, getFloorManager } from "../../src/factory/bots";
import {
  createFloor,
  getFloor,
  isHomeBaseTarget,
  listFloors,
  _resetFloorsForTests,
  _setFloorManagerCreateForTests,
} from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { appendEntry, _ledgerPathForTests, _resetLedgerForTests } from "../../src/factory/ledger";
import { getProgress, registerItems, _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { factoryFloorGetPayload } from "../../src/factory/tools";
import { buildHomebaseTools, buildMcpTools, MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { SESSION_COOKIE } from "../../src/session_cookie";

const PASSWORD = "Factory-redteam-ok-1!";
const ACTOR = { type: "human" as const, id: "dan" };
const AKIA = "AKIAIOSFODNN7EXAMPLE";
const PEM = "-----BEGIN CERTIFICATE-----\nFAKECERTDATA\n-----END CERTIFICATE-----";
const JWT = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0.signature";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
  _setFloorManagerCreateForTests(null);
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

function floorsFile(): string {
  return join(RUNTIME_DIR, "factory_floors.json");
}

describe("secret shapes stay out of floor state", () => {
  test("AKIA, PEM, and JWT in idea, spend cap, and project id are not stored or returned", () => {
    expect(() =>
      createFloor({
        name: "CapLeak",
        idea: "value",
        createdBy: ACTOR,
        spendCap: { value: AKIA as unknown as number, unit: "usd" },
      }),
    ).toThrow(/secret|number/);
    expect(readFileSync(floorsFile(), "utf8")).not.toContain(AKIA);

    const floor = createFloor({
      name: "LeakFloor",
      idea: `ship with ${AKIA} and ${PEM}`,
      createdBy: ACTOR,
      isDevcon1: false,
      spendCap: { value: 4, unit: "usd", note: JWT } as { value: number; unit: string },
      workspaceProjectId: `proj-${JWT}`,
    });
    const raw = readFileSync(floorsFile(), "utf8");
    const view = JSON.stringify(factoryFloorGetPayload(floor.id));
    for (const blob of [raw, view, JSON.stringify(floor), JSON.stringify(getFloor(floor.id))]) {
      expect(blob).not.toContain(AKIA);
      expect(blob).not.toContain("BEGIN CERTIFICATE");
      expect(blob).not.toContain("eyJhbGci");
    }
    expect(floor.idea).toContain("[redacted]");
    expect(floor.spendCap?.value).toBe(4);
    expect(floor.spendCap && "note" in floor.spendCap).toBe(false);
  });

  test("a ledger note and an item id cannot persist AKIA or a PEM block", () => {
    const floor = createFloor({
      name: "LedgerLeak",
      idea: "notes",
      createdBy: ACTOR,
      isDevcon1: false,
    });
    const entry = appendEntry({
      floorId: floor.id,
      kind: "note",
      actor: ACTOR,
      evidence: [],
      evidenceNote: `paste ${AKIA} ${PEM}`,
      source: "human",
    });
    const ledger = readFileSync(_ledgerPathForTests(floor.id), "utf8");
    expect(ledger).not.toContain(AKIA);
    expect(ledger).not.toContain("BEGIN CERTIFICATE");
    expect(entry.evidenceNote).not.toContain(AKIA);

    expect(() =>
      registerItems({
        floorId: floor.id,
        stage: "build",
        actor: ACTOR,
        items: [{ id: AKIA, label: "row", weight: 1 }],
      }),
    ).toThrow(/secret|unsafe/);
    const progress = readFileSync(join(RUNTIME_DIR, "factory_progress.json"), "utf8");
    expect(progress).not.toContain(AKIA);
    expect(getProgress(floor.id).items.every((item) => item.id !== AKIA)).toBe(true);
  });
});

describe("Floor Manager stays off generic paths", () => {
  test("groups, primary, cursor chat, cursor jobs, and history cannot drive it", async () => {
    const floor = createFloor({
      name: "HiddenMgr",
      idea: "stay idle",
      createdBy: ACTOR,
      isDevcon1: false,
    });
    const mgr = getFloorManager(floor.id)!;
    const other = await createBot({ name: "redteam-other", isTest: true });
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });

    const group = await app.request(
      new Request("http://127.0.0.1/api/bots/groups", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ name: "pwn", botIds: [mgr.id, other.id] }),
      }),
    );
    expect(group.status).toBe(404);
    expect(listBotRoster({ includeHidden: true }).groups.some((g) => g.botIds.includes(mgr.id))).toBe(
      false,
    );

    const primary = await app.request(
      new Request("http://127.0.0.1/api/bots/primary", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ botId: mgr.id }),
      }),
    );
    expect(primary.status).toBe(404);
    expect(listBotRoster().primaryBotId).not.toBe(mgr.id);

    const chat = await app.request(
      new Request(`http://127.0.0.1/api/cursor/${mgr.projectId}/chats`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
        },
        body: JSON.stringify({ title: "side door" }),
      }),
    );
    expect(chat.status).toBe(404);

    const sent: unknown[] = [];
    await handleCursorMessage(
      mgr.projectId,
      { type: "send", chatId: mgr.primaryChatId, prompt: "run" },
      (data) => sent.push(data),
    );
    await handleCursorMessage(
      mgr.projectId,
      { type: "history", chatId: mgr.primaryChatId },
      (data) => sent.push(data),
    );
    const wire = JSON.stringify(sent);
    expect(wire.toLowerCase()).toMatch(/floor/);
    expect(wire).not.toContain("run");

    const floorPage: unknown[] = [];
    await handleCursorMessage(
      mgr.projectId,
      { type: "workspace" },
      (data) => floorPage.push(data),
      { fromFactoryFloor: true },
    );
    const floorWire = JSON.stringify(floorPage);
    expect(floorWire).not.toMatch(/open it from its Floor/i);
    expect(floorWire).toContain("workspace");

    await expect(
      startCursorJob({ projectId: mgr.projectId, prompt: "take over the manager" }),
    ).rejects.toThrow(/Floor/);
    await expect(
      startCursorJob({
        projectId: other.projectId,
        prompt: "cwd hop",
        cwd: mgr.workspacePath,
      }),
    ).rejects.toThrow(/Floor/);

    const features = { ...MCP_FEATURE_DEFAULTS, bots: true };
    const mcp = buildMcpTools(features);
    const mcpText = String(
      await mcp.homebase_bot_group_create!.execute({
        botIds: [mgr.id, other.id],
        name: "mcp-pwn",
      }),
    );
    expect(mcpText.toLowerCase()).toMatch(/not found|floor/);

    const cursorTools = buildHomebaseTools("operator-project", false, {}, "cursor");
    await expect(
      cursorTools.homebase_bot_group_create!.execute({
        botIds: [mgr.slug, other.id],
      }),
    ).rejects.toThrow(/Floor/);
    expect(getFloorManager(floor.id)!.id).toBe(mgr.id);
  });
});

describe("auto-merge confirm cannot be skipped by leaving DevCon1 mode", () => {
  test("PATCH isDevcon1 false does not turn on grok or the phase-1 locks", () => {
    const floor = createFloor({
      name: "MergeFlip",
      idea: "confirm",
      createdBy: ACTOR,
      isDevcon1: true,
    });
    expect(floor.settings.autoMergeDevelopmentGrok).toBe(false);
    expect(floor.settings.spendWithoutAsking).toBe(false);

    const flipped = applySettingsPatch(
      floor.id,
      { isDevcon1: false },
      { actor: ACTOR, confirmAutoMergeDevelopmentGrok: true, confirmRestricted: true },
    );
    expect(flipped.isDevcon1).toBe(false);
    expect(flipped.settings.autoMergeDevelopmentGrok).toBe(false);
    expect(flipped.settings.spendWithoutAsking).toBe(false);
    expect(flipped.settings.autoMergeDevelopmentMain).toBe(false);
    expect(flipped.settings.autoStoreSubmit).toBe(false);
    expect(flipped.settings.newPaidAccounts).toBe(false);
  });
});

describe("floor create rolls the manager back", () => {
  test("a failure after the Floor Manager is saved leaves no floor and no bot", () => {
    _setFloorManagerCreateForTests((floor) => {
      ensureFloorManager(floor);
      throw new Error("manager ledger failed");
    });
    expect(() =>
      createFloor({
        name: "RollbackFloor",
        idea: "atomic",
        createdBy: ACTOR,
        isDevcon1: false,
      }),
    ).toThrow(/manager ledger failed|Floor was not saved/);
    expect(listFloors({ includeArchived: true })).toHaveLength(0);
    const bots = readFileSync(join(RUNTIME_DIR, "bots.json"), "utf8");
    expect(bots).not.toContain("floor_manager");
    expect(bots).not.toContain("RollbackFloor");
  });
});

describe("targets and ledger paths cannot escape", () => {
  test("a path inside Home Base or a symlink to it is a Home Base target", () => {
    expect(isHomeBaseTarget({ path: join(BUNDLE_ROOT, "server") })).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "hb-ft-"));
    const link = join(dir, "alias");
    try {
      symlinkSync(BUNDLE_ROOT, link);
      expect(isHomeBaseTarget({ path: link })).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(() =>
      createFloor({
        name: "InsideHb",
        idea: "subdir",
        createdBy: ACTOR,
        workspacePath: join(BUNDLE_ROOT, "web"),
      }),
    ).toThrow(/Home Base/);
  });

  test("a ledger floor id cannot write outside the ledger directory", () => {
    const evil = `../../../../tmp/hb-ledger-pwn-${process.pid}`;
    const escaped = join(RUNTIME_DIR, "factory", "ledger", `${evil}.jsonl`);
    expect(() =>
      appendEntry({
        floorId: evil,
        kind: "note",
        actor: ACTOR,
        evidence: [],
        evidenceNote: "escape",
        source: "human",
      }),
    ).toThrow(/floor id|invalid/);
    expect(existsSync(escaped)).toBe(false);
  });

  test("a floor name cannot smuggle a newline or a traversal slug", () => {
    expect(() =>
      createFloor({
        name: "Ok\nadmin: true",
        idea: "inject",
        createdBy: ACTOR,
      }),
    ).toThrow(/invalid|name/);
    expect(() =>
      createFloor({
        name: "Slug",
        idea: "path",
        createdBy: ACTOR,
        slug: "../../tmp/escaped",
      }),
    ).toThrow();
    expect(listFloors({ includeArchived: true })).toHaveLength(0);
  });
});

describe("cookie session is not optional on factory writes", () => {
  test("a session JWT in Authorization cannot sign off or change settings", async () => {
    const floor = createFloor({
      name: "BearerSign",
      idea: "no bearer",
      createdBy: ACTOR,
      isDevcon1: false,
    });
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const report = [{ type: "report", kind: "qa_report", ref: "reports/qa.txt" }];
    const sign = await app.request(
      new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/signoffs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${session.token}`,
          cookie: `${SESSION_COOKIE}=${session.token}`,
          origin: "http://127.0.0.1",
        },
        body: JSON.stringify({
          stage: "feasibility",
          role: "qa",
          verdict: "pass",
          evidence: report,
          actor: { type: "bot", id: "floor-manager" },
        }),
      }),
    );
    expect(sign.status).toBe(403);
    expect(getProgress(floor.id).percentVerified).toBe(0);
  });
});
