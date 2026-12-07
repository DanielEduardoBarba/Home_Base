/**
 * Merge regression for Factory 10e4f4a into Cloud Agents.
 * Runs only when server/src/factory exists (the 1dcfd1d tree). No real Cursor key.
 */
import { existsSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const repo = join(import.meta.dir, "../..");
const factoryPresent = existsSync(join(repo, "server/src/factory/routes.ts"));
const suite = factoryPresent ? describe : describe.skip;

const root = mkdtempSync(join(tmpdir(), "hb-qa-merge-"));
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = join(root, ".runtime");
delete process.env.CURSOR_API_KEY;
delete process.env.HOMEBASE_TRUSTED_PROXIES;

const CLOUD_TOOLS = [
  "homebase_cloud_agent_launch",
  "homebase_cloud_agent_list",
  "homebase_cloud_agent_status",
  "homebase_cloud_agent_followup",
  "homebase_cloud_agent_cancel",
] as const;

const PHASE1 = [
  "autoMergeDevelopmentMain",
  "autoStoreSubmit",
  "spendWithoutAsking",
  "newPaidAccounts",
] as const;

suite("Factory merge regression", () => {
  test("Cloud Agents routes and bot/MCP tools are present", async () => {
    const { app } = await import("../../server/src/app");
    const { buildHomebaseTools, buildMcpTools } = await import("../../server/src/homebase_tools");
    const paths = (app as { routes?: { method: string; path: string }[] }).routes || [];
    const cloud = paths.filter((r) => r.path.includes("/api/cloud-agents"));
    expect(cloud.some((r) => r.method === "GET" && r.path === "/api/cloud-agents")).toBe(true);
    expect(cloud.some((r) => r.method === "POST" && r.path === "/api/cloud-agents")).toBe(true);
    expect(cloud.some((r) => r.path === "/api/cloud-agents/settings")).toBe(true);
    const bot = buildHomebaseTools("qa", false, {}, "cursor");
    const mcp = buildMcpTools();
    for (const name of CLOUD_TOOLS) {
      expect(typeof bot[name]?.execute).toBe("function");
      expect(typeof mcp[name]?.execute).toBe("function");
    }
  });

  test("two verified Build items are 35%", async () => {
    const { createFloor, _resetFloorsForTests } = await import("../../server/src/factory/floors");
    const { _resetLedgerForTests } = await import("../../server/src/factory/ledger");
    const { registerItems, verifyItem, getProgress, _resetProgressForTests } = await import(
      "../../server/src/factory/progress"
    );
    const { verifiedHumanFromSession } = await import("../../server/src/factory/session_actor");
    _resetFloorsForTests();
    _resetLedgerForTests();
    _resetProgressForTests();
    const actor = { type: "human" as const, id: "dan" };
    const human = verifiedHumanFromSession({ sub: "dan" });
    const evidence = [{ type: "file" as const, ref: "qa/evidence.txt" }];
    const floor = createFloor({
      name: "QaWeightedBuild",
      idea: "stage weights",
      createdBy: actor,
      isDevcon1: false,
    });
    const items = registerItems({
      floorId: floor.id,
      stage: "build",
      actor,
      items: [
        { label: "API", weight: 1 },
        { label: "UI", weight: 99 },
      ],
    });
    verifyItem({ floorId: floor.id, itemId: items[0]!.id, actor: human, evidence });
    verifyItem({ floorId: floor.id, itemId: items[1]!.id, actor: human, evidence });
    const progress = getProgress(floor.id);
    expect(progress.percentVerified).toBe(35);
    expect(progress.percentVerified).not.toBe(100);
  });

  test("phase-1 toggles are 403 with confirmRestricted and auto-merge is 409 without confirm", async () => {
    const auth = await import("../../server/src/auth");
    const { app } = await import("../../server/src/app");
    const { createFloor, getFloor, _resetFloorsForTests } = await import("../../server/src/factory/floors");
    const { _resetLedgerForTests } = await import("../../server/src/factory/ledger");
    const { _resetProgressForTests } = await import("../../server/src/factory/progress");
    const { _resetBotsStoreForTests } = await import("../../server/src/bots");
    const { getFloorManager } = await import("../../server/src/factory/bots");
    _resetFloorsForTests();
    _resetLedgerForTests();
    _resetProgressForTests();
    _resetBotsStoreForTests();
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Qa-Factory-Merge-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan", ttl: 3600 });
    const csrf = "csrf-qa-merge-regression";
    const write = (path: string, body: unknown) =>
      app.request(
        new Request(`http://127.0.0.1${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `hb_session=${session.token}; hb_csrf=${csrf}`,
            origin: "http://127.0.0.1",
            "x-csrf-token": csrf,
          },
          body: JSON.stringify(body),
        }),
      );
    const created = await write("/api/factory/floors", {
      name: "QaMergeFloor",
      idea: "regression",
      isDevcon1: true,
    });
    expect(created.status).toBe(200);
    const floorId = ((await created.json()) as { floor: { id: string } }).floor.id;
    const patch = (body: unknown) =>
      app.request(
        new Request(`http://127.0.0.1/api/factory/floors/${floorId}/settings`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: `hb_session=${session.token}; hb_csrf=${csrf}`,
            origin: "http://127.0.0.1",
            "x-csrf-token": csrf,
          },
          body: JSON.stringify(body),
        }),
      );
    for (const key of PHASE1) {
      const res = await patch({ settings: { [key]: true }, confirmRestricted: true });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text.includes("confirmRestricted") || text.toLowerCase().includes("phase 1")).toBe(true);
      expect(getFloor(floorId)!.settings[key]).toBe(false);
    }
    const merge = await patch({ settings: { autoMergeDevelopmentGrok: true } });
    expect(merge.status).toBe(409);
    expect(getFloor(floorId)!.settings.autoMergeDevelopmentGrok).toBe(false);

    const manager = getFloorManager(floorId);
    expect(manager?.hidden).toBe(true);
    const hidden = await app.request(
      new Request(`http://127.0.0.1/api/bots/${manager!.id}`, {
        headers: { authorization: `Bearer ${session.token}` },
      }),
    );
    expect(hidden.status).toBe(404);
  });

  test("Home dashboard source shows Cloud Agents and Factory", async () => {
    const dash = await Bun.file(join(repo, "web/src/components/HomeDashboard.tsx")).text();
    expect(dash.includes('label="Factory"')).toBe(true);
    expect(dash.includes('label="Cloud Agents"')).toBe(true);
    expect(dash.includes("<<<<<<<")).toBe(false);
  });
});
