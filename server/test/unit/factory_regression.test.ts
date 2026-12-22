/**
 * Factory phase 1 J8 — Bots roster, MCP bot list, and jobs list stay put (AC21, AC22).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { createBot, listBotRoster, _resetBotsStoreForTests } from "../../src/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetProgressForTests } from "../../src/factory/progress";
import { formatCursorJobListLabel, listCursorJobs } from "../../src/cursor_jobs";
import { buildMcpTools, MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";

const PASSWORD = "Factory-regression-auth-ok-1!";
const root = resolve(import.meta.dir, "../../..");

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetProgressForTests();
  _resetBotsStoreForTests();
  if (!auth.passwordIsSet()) auth.bootstrapPassword(PASSWORD);
});

describe("factory regression", () => {
  test("Floors do not change the bots roster, /api/bots, or the MCP bot list (AC21)", async () => {
    const normal = await createBot({ name: "Roster Mate", isTest: true });
    const floor = createFloor({
      name: "Regression Floor",
      idea: "bots stay listed as before",
      createdBy: { type: "human", id: "dan" },
      isDevcon1: false,
    });
    const managerId = listBotRoster({ includeHidden: true }).bots.find((b) => b.name.includes("Floor Manager"));
    expect(managerId).toBeUndefined();

    const roster = listBotRoster({ includeHidden: true });
    expect(roster.bots.map((b) => b.id)).toEqual([normal.id]);
    expect(roster.hiddenCount).toBe(0);

    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const res = await app.request(
      new Request("http://127.0.0.1/api/bots?includeHidden=true", {
        headers: { authorization: `Bearer ${session.token}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { bots: Array<{ id: string }> };
    expect(body.bots.map((b) => b.id)).toEqual([normal.id]);

    const tools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, factory: true, bots: true });
    const listed = JSON.parse(
      String(
        await mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, () =>
          tools.homebase_bot_list!.execute({ includeHidden: true }),
        ),
      ),
    ) as { bots: Array<{ id: string }> };
    expect(listed.bots.some((b) => b.id === normal.id)).toBe(true);
    const raw = JSON.stringify(listed);
    expect(raw).not.toContain(floor.id);
    expect(listed.bots.map((b) => b.id)).toEqual([normal.id]);
  });

  test("jobs list labels and the jobs module are unchanged by Factory (AC22)", () => {
    const before = listCursorJobs(20).map((j) => j.id);
    createFloor({
      name: "Jobs Floor",
      idea: "does not touch jobs",
      createdBy: { type: "human", id: "dan" },
      isDevcon1: false,
    });
    expect(listCursorJobs(20).map((j) => j.id)).toEqual(before);
    expect(formatCursorJobListLabel({ status: "queued" })).toBe("queued");
    expect(formatCursorJobListLabel({ status: "running" })).toBe("running");
    expect(formatCursorJobListLabel({ status: "cancelled" })).toBe("abandoned");
    expect(formatCursorJobListLabel({ status: "done", dismissed: true })).toBe("dismissed");
    expect(formatCursorJobListLabel({ status: "needs_you" })).toBe("needs you");
    expect(
      formatCursorJobListLabel({ status: "done", resolved: true, openItemCount: 2 }),
    ).toBe("superseded (2 open items)");
    expect(formatCursorJobListLabel({ status: "done", resolved: true, openItemCount: 0 })).toBe("done");

    const jobsSrc = readFileSync(resolve(root, "server/src/cursor_jobs.ts"), "utf8");
    const panel = readFileSync(resolve(root, "web/src/components/CursorJobsPanel.tsx"), "utf8");
    const botsTab = readFileSync(resolve(root, "web/src/components/HomeBotsTab.tsx"), "utf8");
    const routes = readFileSync(resolve(root, "web/src/lib/appRoutes.ts"), "utf8");
    expect(jobsSrc).not.toContain("factoryFloorId");
    expect(panel).toContain("Past jobs");
    expect(panel).not.toContain("factoryFloorId");
    expect(botsTab).not.toContain("/api/factory");
    expect(routes).toContain("head === 'work'");
    expect(routes).toContain("head === 'factory'");
    const dash = readFileSync(resolve(root, "web/src/components/HomeDashboard.tsx"), "utf8");
    expect(dash).toContain("data-testid={area === 'factory' ? 'factory-nav' : undefined}");
    const workAt = dash.indexOf("{card('homework')}");
    const factoryAt = dash.indexOf("{card('factory')}");
    expect(workAt).toBeGreaterThan(0);
    expect(workAt).toBeLessThan(factoryAt);
    expect(dash).toContain("const tools: Destination[] = ['bots', 'agent', 'vision']");
    expect(dash).toContain("label: 'Agents'");
  });

  test("the seed script refuses a live runtime and requires both stub env vars", () => {
    const src = readFileSync(resolve(root, "scripts/factory-seed.ts"), "utf8");
    expect(src).toContain("HB_BOT_RUNTIME");
    expect(src).toContain("HB_ALLOW_STUB_RUNTIME");
    expect(src).toContain("stubRuntimeRequested");
    expect(src).toContain("/var/lib/homebased");
    expect(src).toContain("Seed Floor 01");
    expect(src).toContain("fixture reopen after sign-off");
    const both =
      src.includes('=== "stub"') && src.includes('=== "1"') && src.includes("return runtime && allow");
    expect(both).toBe(true);
  });
});
