/**
 * Maps F1-AC1..AC31 to the test that covers it.
 * status "manual" means this repo run cannot automate the check.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

type Row = {
  ac: string;
  status: "auto" | "partial" | "manual";
  tests: string[];
  reason?: string;
};

const root = resolve(import.meta.dir, "../../..");

const COVERAGE: Row[] = [
  { ac: "F1-AC1", status: "auto", tests: ["web/src/lib/appRoutes.test.ts", "server/test/unit/factory_regression.test.ts"] },
  { ac: "F1-AC2", status: "auto", tests: ["server/test/unit/factory_floors.test.ts", "server/test/unit/factory_routes.test.ts", "web/src/lib/factoryView.test.ts"] },
  { ac: "F1-AC3", status: "auto", tests: ["server/test/unit/factory_routes.test.ts", "web/src/lib/factoryView.test.ts"] },
  { ac: "F1-AC4", status: "auto", tests: ["server/test/unit/factory_routes.test.ts", "web/src/lib/factoryProgress.test.ts"] },
  { ac: "F1-AC5", status: "auto", tests: ["server/test/unit/factory_floors.test.ts", "server/test/unit/factory_routes.test.ts"] },
  { ac: "F1-AC6", status: "auto", tests: ["server/test/unit/factory_bots_stub.test.ts"] },
  { ac: "F1-AC7", status: "auto", tests: ["server/test/unit/factory_bots_stub.test.ts", "server/test/unit/factory_routes.test.ts", "server/test/unit/factory_mcp.test.ts"] },
  { ac: "F1-AC8", status: "auto", tests: ["server/test/unit/factory_bots_stub.test.ts", "server/test/unit/factory_routes.test.ts"] },
  { ac: "F1-AC9", status: "auto", tests: ["server/test/unit/factory_ledger.test.ts"] },
  { ac: "F1-AC10", status: "auto", tests: ["server/test/unit/factory_ledger.test.ts", "web/src/lib/factoryProgress.test.ts"] },
  { ac: "F1-AC11", status: "auto", tests: ["server/test/unit/factory_settings.test.ts", "server/test/unit/factory_routes.test.ts"] },
  { ac: "F1-AC12", status: "auto", tests: ["server/test/unit/factory_routes.test.ts", "server/test/unit/factory_mcp.test.ts"] },
  { ac: "F1-AC13", status: "auto", tests: ["server/test/unit/factory_routes.test.ts"] },
  { ac: "F1-AC14", status: "auto", tests: ["server/test/unit/factory_routes.test.ts"] },
  { ac: "F1-AC15", status: "auto", tests: ["server/test/unit/factory_settings.test.ts", "server/test/unit/factory_routes.test.ts", "web/src/lib/factoryProgress.test.ts"] },
  { ac: "F1-AC16", status: "auto", tests: ["server/test/unit/factory_floors.test.ts", "server/test/unit/factory_ledger.test.ts", "server/test/unit/factory_routes.test.ts"] },
  {
    ac: "F1-AC17",
    status: "partial",
    tests: ["server/test/unit/factory_regression.test.ts"],
    reason: "MANUAL: a live hook payload is not compared here. The gate modules are checked for a Factory exemption in the fix regression when present; QA still compares one Factory run and one normal bot run.",
  },
  {
    ac: "F1-AC18",
    status: "partial",
    tests: ["server/test/unit/factory_routes.test.ts", "server/test/unit/factory_mcp.test.ts"],
    reason: "MANUAL remainder: no separate approval-gate execution trace beyond the source and credential refusals.",
  },
  {
    ac: "F1-AC19",
    status: "partial",
    tests: ["web/src/lib/factoryProgress.test.ts"],
    reason: "MANUAL: pixel overflow at 390 and 1280 is not run in this environment (no browser). CSS locks overflow-x hidden, the ledger max-height, and the 1280px grid.",
  },
  {
    ac: "F1-AC20",
    status: "partial",
    tests: ["web/src/lib/factoryProgress.test.ts", "scripts/factory-seed.ts"],
    reason: "MANUAL: scrolling a 20-row ledger in a browser is QA. The seed builds that fixture and CSS sets the max height.",
  },
  { ac: "F1-AC21", status: "auto", tests: ["server/test/unit/factory_regression.test.ts", "server/test/unit/factory_bots_stub.test.ts"] },
  { ac: "F1-AC22", status: "auto", tests: ["server/test/unit/factory_regression.test.ts"] },
  { ac: "F1-AC23", status: "auto", tests: ["server/test/unit/factory_progress_signoffs.test.ts", "server/test/unit/factory_routes.test.ts", "web/src/lib/factoryProgress.test.ts"] },
  { ac: "F1-AC24", status: "auto", tests: ["server/test/unit/factory_progress_signoffs.test.ts", "web/src/lib/factoryProgress.test.ts"] },
  { ac: "F1-AC25", status: "auto", tests: ["server/test/unit/factory_progress_signoffs.test.ts", "web/src/lib/factoryProgress.test.ts", "scripts/factory-seed.ts"] },
  { ac: "F1-AC26", status: "auto", tests: ["server/test/unit/factory_progress_signoffs.test.ts", "web/src/lib/factoryView.test.ts", "web/src/lib/factoryProgress.test.ts"] },
  { ac: "F1-AC27", status: "auto", tests: ["server/test/unit/factory_floors.test.ts", "server/test/unit/factory_routes.test.ts"] },
  { ac: "F1-AC28", status: "auto", tests: ["server/test/unit/factory_bots_stub.test.ts", "server/test/unit/factory_routes.test.ts", "server/test/unit/factory_manager_guard.test.ts"] },
  { ac: "F1-AC29", status: "auto", tests: ["server/test/unit/factory_bots_stub.test.ts", "server/test/unit/factory_routes.test.ts", "web/src/lib/factoryView.test.ts"] },
  { ac: "F1-AC30", status: "auto", tests: ["server/test/unit/factory_floors.test.ts", "server/test/unit/factory_policy.test.ts", "web/src/lib/factoryView.test.ts"] },
  { ac: "F1-AC31", status: "auto", tests: ["server/test/unit/factory_policy.test.ts", "server/test/unit/factory_routes.test.ts", "web/src/lib/factoryProgress.test.ts"] },
];

describe("factory phase 1 AC checklist", () => {
  test("every F1-AC1..AC31 is mapped, and manual rows say why", () => {
    expect(COVERAGE).toHaveLength(31);
    for (let n = 1; n <= 31; n++) {
      const row = COVERAGE.find((r) => r.ac === `F1-AC${n}`);
      expect(row, `missing F1-AC${n}`).toBeTruthy();
      if (row!.status === "manual" || row!.status === "partial") {
        expect(row!.reason || "").toMatch(/MANUAL/);
      }
      expect(row!.tests.length).toBeGreaterThan(0);
      for (const rel of row!.tests) {
        if (rel.endsWith(".ts") || rel.endsWith(".tsx")) {
          expect(existsSync(resolve(root, rel)), rel).toBe(true);
        }
      }
    }
  });
});
