/**
 * 1.26 (23) — spending-cap boundary: a run never starts at or over the cap,
 * and every later pass (recursive checklist / worker / reviewer) is checked
 * before it starts, so a follow-up pass cannot push a bot past its cap.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.HOMEBASE_RUNTIME) {
  const runtime = mkdtempSync(join(tmpdir(), "hb-spendpass-rt-"));
  process.env.HOMEBASE_RUNTIME = runtime;
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = mkdtempSync(join(tmpdir(), "hb-spendpass-ws-"));
  process.env.HOMEBASE_PROJECTS = join(runtime, "projects.json");
  writeFileSync(process.env.HOMEBASE_PROJECTS, '{"projects":[]}\n');
}

const spend = await import("../../src/bot_spend");
const { runRecursive } = await import("../../src/recursive/engine");
const { createStubRoles } = await import("../../src/recursive/stub");
const { makeFixture } = await import("./_recursive_fixture");
type Fixture = ReturnType<typeof makeFixture>;

describe("cap boundary (pure)", () => {
  beforeEach(() => spend._resetBotSpendForTests());

  test("at the cap or over it, nothing starts; under it, exactly the remaining turns start", () => {
    spend.setBotSpendCap("b", { period: "day", maxTurns: 3 });
    expect(spend.beginBotTurn("b", "c").allowed).toBe(true);
    expect(spend.beginBotTurn("b", "c").allowed).toBe(true);
    // cap-1: one more run may start ...
    expect(spend.botPassGate("b")).toBe("");
    expect(spend.beginBotTurn("b", "c").allowed).toBe(true);
    // ... and then neither a new run nor a further pass.
    expect(spend.beginBotTurn("b", "c").allowed).toBe(false);
    expect(spend.botPassGate("b")).toBe("3 of 3 turns this day");
    expect(spend.botPassGate("b", { count: true })).toContain("3 of 3");
    expect(spend.getBotSpend("b").usage.turns).toBe(3); // never past the cap
  });

  test("a counting pass gate uses a turn only when allowed; a check-only gate never counts", () => {
    spend.setBotSpendCap("b", { period: "day", maxTurns: 2 });
    expect(spend.botPassGate("b")).toBe("");
    expect(spend.getBotSpend("b").usage.turns).toBe(0);
    expect(spend.botPassGate("b", { count: true })).toBe("");
    expect(spend.botPassGate("b", { count: true })).toBe("");
    expect(spend.botPassGate("b", { count: true })).toContain("2 of 2");
    expect(spend.getBotSpend("b").usage.turns).toBe(2);
  });

  test("token cap: over the cap after a pass blocks the next pass", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 1000 });
    expect(spend.botPassGate("b")).toBe("");
    spend.recordBotTokens("b", 1200); // a pass in progress is not cut off ...
    expect(spend.botPassGate("b")).toContain("1,200 of 1,000 tokens"); // ... but nothing follows it
    expect(spend.beginBotTurn("b", "c").allowed).toBe(false);
  });

  test("no cap: gates always allow", () => {
    expect(spend.botPassGate("nobody", { count: true })).toBe("");
    expect(spend.beginBotTurn("nobody", "c").allowed).toBe(true);
  });
});

describe("recursive job checks the cap before every pass", () => {
  let fx: Fixture;
  beforeEach(() => {
    fx = makeFixture();
  });
  afterEach(() => fx.cleanup());

  const CHECK = {
    items: [
      { text: "tests pass", kind: "RUNNABLE" },
      { text: "build ok", kind: "RUNNABLE" },
    ],
    allowedPaths: ["src/a.ts"],
  };
  const okWorker = { writes: { "src/a.ts": "export const a = 2;\n" } };

  async function go(gate: (pass: "checklist" | "worker" | "reviewer", seen: string[]) => string) {
    const stub = createStubRoles(
      { checklist: CHECK, worker: [okWorker], reviewer: [{ verdicts: { "*": "pass", c1: "fail" } }, { verdicts: { "*": "pass" } }] } as never,
      { repoCwd: fx.repo },
    );
    const order: string[] = [];
    const gates: string[] = [];
    const report = await runRecursive({
      prompt: "Change src/a.ts to export 2",
      options: {
        maxRounds: 3,
        jobBudget: {},
        checklistModel: "auto",
        reviewerModel: "auto",
        preferDifferentModel: true,
        strictness: "normal",
        requireChecklistApproval: false,
        checklistApprovalTimeoutMs: 3_600_000,
        evidence: ["tests"],
        stuckRule: false,
        stuckThreshold: 2,
        profileChecks: [],
      } as never,
      deps: {
        roles: {
          writeChecklist: async (i) => (order.push("checklist"), stub.roles.writeChecklist(i)),
          runWorker: async (i) => (order.push("worker"), stub.roles.runWorker(i)),
          reviewerAgent: async (rc) => (order.push("reviewer"), stub.roles.reviewerAgent(rc)),
        },
        repoCwd: fx.repo,
        workerModel: "composer-2",
        availableModels: async () => ["auto"],
        workRoot: fx.workRoot,
        minBudgetMs: 3_600_000,
        stub: true,
        spendGate: (pass) => {
          gates.push(pass);
          return gate(pass, order);
        },
      },
    });
    return { report, order, gates };
  }

  test("no cap: the gate is asked before each pass and the job runs normally", async () => {
    const { report, order, gates } = await go(() => "");
    expect(report.outcome).toEqual({ status: "pass" });
    expect(order).toEqual(["checklist", "worker", "reviewer", "worker", "reviewer"]);
    expect(gates).toEqual(order);
  });

  test("already at the cap: no agent starts at all", async () => {
    const { report, order } = await go(() => "5 of 5 turns this day");
    expect(order).toEqual([]);
    expect(report.outcome).toEqual({ status: "needs_you", reason: "budget_exceeded" });
    expect(report.notes.join(" ")).toContain("Stopped before the checklist pass: this bot reached its spending cap (5 of 5 turns this day)");
  });

  test("cap reached during round 1: the follow-up worker pass does not start", async () => {
    const { report, order } = await go((pass, seen) =>
      pass === "worker" && seen.includes("reviewer") ? "4 of 4 turns this day" : "",
    );
    expect(order).toEqual(["checklist", "worker", "reviewer"]);
    expect(report.outcome).toEqual({ status: "needs_you", reason: "budget_exceeded" });
    expect(report.notes.join(" ")).toContain("Stopped before the worker pass");
  });

  test("cap reached by the worker: its reviewer pass does not start", async () => {
    const { report, order } = await go((pass) => (pass === "reviewer" ? "1,000 of 1,000 tokens this day" : ""));
    expect(order).toEqual(["checklist", "worker"]);
    expect(report.notes.join(" ")).toContain("Stopped before the reviewer pass");
  });
});

describe("cap boundary is stated plainly", () => {
  test("note wording, MCP descriptions, and the web copy all say the same", async () => {
    const { readFileSync } = await import("node:fs");
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("checked before each pass");
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("A turn cap is exact.");
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("A token cap can be exceeded by up to one pass that is already running");
    const src = readFileSync(join(import.meta.dir, "../../src/homebase_tools.ts"), "utf8");
    expect(src.match(/\$\{SPEND_CAP_NOTE\}/g)?.length).toBe(2); // spend_get + spend_set descriptions
    const app = readFileSync(join(import.meta.dir, "../../src/app.ts"), "utf8");
    expect(app.match(/note: SPEND_CAP_BOUNDARY_NOTE/g)?.length).toBe(2); // GET + PUT /spend
    const web = readFileSync(join(import.meta.dir, "../../../web/src/lib/botSpendForm.ts"), "utf8");
    expect(web).toContain(spend.SPEND_CAP_BOUNDARY_NOTE);
  });
});
