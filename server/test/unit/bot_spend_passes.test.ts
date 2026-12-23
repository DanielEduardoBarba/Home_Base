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
    process.env.HOMEBASE_BOT_MIN_PASS_TOKENS = "1";
    spend._seedLegacyCapForTests("b", { period: "day", maxTokens: 1000 }); // a cap set before the 50k minimum
    expect(spend.botPassGate("b")).toBe("");
    spend.recordBotTokens("b", 1200); // a pass in progress is not cut off ...
    expect(spend.botPassGate("b")).toContain("1,200 of 1,000 tokens"); // ... but nothing follows it
    expect(spend.beginBotTurn("b", "c").allowed).toBe(false);
    delete process.env.HOMEBASE_BOT_MIN_PASS_TOKENS;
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
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("Before EVERY model call");
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("A turn cap is exact.");
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("at least 50,000 tokens");
    expect(spend.SPEND_CAP_BOUNDARY_NOTE).toContain("about 17,000");
    const src = readFileSync(join(import.meta.dir, "../../src/homebase_tools.ts"), "utf8");
    expect(src.match(/\$\{SPEND_CAP_NOTE\}/g)?.length).toBe(2); // spend_get + spend_set descriptions
    const app = readFileSync(join(import.meta.dir, "../../src/app.ts"), "utf8");
    expect(app.match(/note: SPEND_CAP_BOUNDARY_NOTE/g)?.length).toBe(2); // GET + PUT /spend
    const web = readFileSync(join(import.meta.dir, "../../../web/src/lib/botSpendForm.ts"), "utf8");
    // the web note is label + body; both halves must match the server's text exactly
    expect(web).toContain(spend.SPEND_CAP_LABEL);
    expect(web).toContain(spend.SPEND_CAP_BOUNDARY_NOTE.slice(spend.SPEND_CAP_LABEL.length + 1));
    expect(spend.SPEND_CAP_BOUNDARY_NOTE.startsWith(spend.SPEND_CAP_LABEL)).toBe(true);
  });

  test("H5: the label says 50k is about 2 calls and a turn cap is better; it rides on the note (MCP descriptions + API) and on small caps", () => {
    expect(spend.SPEND_CAP_LABEL).toContain("50,000-token cap allows only about 2 model calls");
    expect(spend.SPEND_CAP_LABEL).toContain("turn cap");
    expect(spend.spendCapLabel(50_000)).toBe(spend.SPEND_CAP_LABEL);
    expect(spend.spendCapLabel(199_999)).toBe(spend.SPEND_CAP_LABEL);
    expect(spend.spendCapLabel(200_000)).toBe("");
    expect(spend.spendCapLabel(null)).toBe("");
    // MCP spend_get / spend_set descriptions and the GET/PUT note carry the note, which starts with the label
    expect(spend.SPEND_CAP_BOUNDARY_NOTE.startsWith("A 50,000-token cap allows only about 2 model calls")).toBe(true);
  });

  test("H5: a saved small cap comes back with capLabel from getBotSpend (MCP get/set and the API return it)", () => {
    const id = "bot_label";
    spend.setBotSpendCap(id, { period: "day", maxTokens: 50_000 });
    expect(spend.getBotSpend(id).capLabel).toBe(spend.SPEND_CAP_LABEL);
    spend.setBotSpendCap(id, { period: "day", maxTokens: 400_000 });
    expect(spend.getBotSpend(id).capLabel).toBeUndefined();
    spend.setBotSpendCap(id, { period: "day", maxTurns: 5 });
    expect(spend.getBotSpend(id).capLabel).toBeUndefined();
  });
});

describe("1.27 token cap: 50k floor, check before EACH model call, real SDK events", () => {
  beforeEach(() => {
    spend._resetBotSpendForTests();
    spend._resetBotSpendEstimatesForTests();
    delete process.env.HOMEBASE_BOT_MIN_PASS_TOKENS;
  });
  // Real shapes: model-call-completed {modelCallId, usage}, token-delta {tokens}, turn-ended {usage}.
  const call = (input: number, output: number) => ({ type: "model-call-completed", modelCallId: "m", usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  const ended = (input: number, output: number) => ({ type: "turn-ended", usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  const delta = (tokens: number) => ({ type: "token-delta", tokens });

  /** ~17k calls, mostly input (like a real Home Base bot); stop when told to cancel. Returns [used, calls started]. */
  function simulate(botId: string, size = 17_000, maxCalls = 60): [number, number] {
    let started = 0;
    for (let i = 0; i < maxCalls; i++) {
      started++;
      const out = Math.round(size * 0.04);
      for (let d = 0; d < 4; d++) spend.observeBotUsage(botId, "p:c", delta(out / 4));
      const r = spend.observeBotUsage(botId, "p:c", call(size - out, out));
      if (r.cancel) break;
    }
    const used = spend.getBotSpend(botId).usage.tokens;
    spend.observeBotUsage(botId, "p:c", ended(used, 0)); // turn-ended is only a reconciliation
    return [used, started];
  }

  test("a new token cap below 50,000 is refused with a plain message pointing at the turn cap", () => {
    for (const bad of [1, 1_000, 20_000, 49_999]) {
      expect(() => spend.setBotSpendCap("b", { period: "day", maxTokens: bad })).toThrow(/below 50,000.*turn cap/s);
    }
    expect(spend.getBotSpendCap("b")).toBeNull();
    spend.setBotSpendCap("b", { period: "day", maxTokens: 50_000 });
    expect(spend.getBotSpendCap("b")?.maxTokens).toBe(50_000);
    spend.setBotSpendCap("b", { period: "day", maxTurns: 5 }); // the exact alternative
    expect(spend.getBotSpendCap("b")?.maxTurns).toBe(5);
  });

  test("an existing cap below 50,000 stays exactly as set, warns in getBotSpend, and may be re-saved unchanged", () => {
    spend._seedLegacyCapForTests("old", { period: "week", maxTokens: 30_000 });
    const g = spend.getBotSpend("old");
    expect(g.cap?.maxTokens).toBe(30_000);
    expect(g.warning).toContain("below the 50,000 minimum");
    expect(g.warning).toContain("turn cap");
    expect(spend.getBotSpend("none").warning).toBeUndefined();
    spend.setBotSpendCap("old", { period: "month", maxTokens: 30_000 }); // same value: not a new cap
    expect(spend.getBotSpendCap("old")?.maxTokens).toBe(30_000);
    expect(() => spend.setBotSpendCap("old", { period: "month", maxTokens: 25_000 })).toThrow(/below 50,000/); // a changed value is new
    expect(spend.getBotSpendCap("old")?.maxTokens).toBe(30_000);
  });

  test("a pass is refused before it starts when less than one model call is left, including a start at 49k of 50k", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 50_000 });
    spend.recordBotTokens("b", 49_000);
    const g = spend.getBotSpend("b");
    expect(g.over).toBe(true);
    expect(g.reason).toContain("1,000 left");
    expect(g.reason).toContain("less than one model call");
    expect(spend.beginBotTurn("b", "c").allowed).toBe(false);
    expect(spend.getBotSpend("b").usage.tokens).toBe(49_000); // the refused call spent nothing
  });

  test("50k cap, ~17k calls: stops before the call that would pass it (34,000 used, never over)", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 50_000 });
    expect(spend.beginBotTurn("b", "c").allowed).toBe(true);
    const [used, started] = simulate("b");
    expect(used).toBe(34_000);
    expect(started).toBe(2);
    expect(used).toBeLessThanOrEqual(50_000 * 1.1);
  });

  test("100k cap, ~17k calls: five calls (85,000), the sixth is not started", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 100_000 });
    expect(spend.beginBotTurn("b", "c").allowed).toBe(true);
    const [used, started] = simulate("b");
    expect(used).toBe(85_000);
    expect(started).toBe(5);
    expect(used).toBeLessThanOrEqual(100_000 * 1.1);
  });

  test("a call that would START at 49k of 50k is never started (cancelled after the call that reached 49k)", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 50_000 });
    spend.recordBotTokens("b", 32_000);
    const r = spend.observeBotUsage("b", "p:c", call(16_000, 1_000)); // used is now 49,000
    expect(spend.getBotSpend("b").usage.tokens).toBe(49_000);
    expect(r.cancel).toBe(true);
    expect(r.reason).toContain("the next model call");
    expect(r.reason).toContain("would pass it");
  });

  test("overshoot stays within 10% for 50k..400k caps and 3k..30k calls when calls grow through a pass", () => {
    for (const cap of [50_000, 100_000, 200_000, 400_000]) {
      for (const size of [3_000, 9_000, 17_000, 30_000]) {
        spend._resetBotSpendForTests();
        spend._resetBotSpendEstimatesForTests();
        spend.setBotSpendCap("b", { period: "day", maxTokens: cap });
        if (!spend.beginBotTurn("b", "c").allowed) continue;
        let used = 0;
        for (let i = 0; i < 200; i++) {
          const s = Math.round(size * (1 + i * 0.02)); // context grows ~2% per call
          const r = spend.observeBotUsage("b", "p:c", call(Math.round(s * 0.96), Math.round(s * 0.04)));
          used = spend.getBotSpend("b").usage.tokens;
          if (r.cancel) break;
        }
        expect(used).toBeLessThanOrEqual(cap * 1.1);
      }
    }
  }, 30_000);

  test("streamed output (token-delta) stops a running call at the cap and is still counted", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 50_000 });
    spend.recordBotTokens("b", 40_000);
    spend.observeBotUsage("b", "p:s", call(2_000, 500)); // establishes a small estimate (550) — used 42,500
    let cancelled = false;
    let streamed = 0;
    for (let i = 0; i < 100 && !cancelled; i++) {
      streamed += 300;
      cancelled = spend.observeBotUsage("b", "p:s", delta(300)).cancel;
    }
    expect(cancelled).toBe(true);
    const used = spend.getBotSpend("b").usage.tokens;
    expect(used).toBeGreaterThanOrEqual(50_000);
    expect(used).toBeLessThanOrEqual(50_000 + 300);
    expect(streamed).toBeLessThan(8_100);
    spend.observeBotUsage("b", "p:s", ended(2_000, 500 + streamed)); // reconciliation never double counts
    expect(spend.getBotSpend("b").usage.tokens).toBe(used);
  });

  test("turn-ended only adds what the model calls did not already count", () => {
    spend.setBotSpendCap("b", { period: "day", maxTokens: 1_000_000 });
    spend.observeBotUsage("b", "p:c", call(9_000, 1_000));
    spend.observeBotUsage("b", "p:c", call(9_500, 500));
    spend.observeBotUsage("b", "p:c", ended(18_500, 2_000)); // total 20,500 vs 20,000 counted
    expect(spend.getBotSpend("b").usage.tokens).toBe(20_500);
    spend.observeBotUsage("b", "p:d", ended(1_000, 0)); // no per-call events: the total counts once
    expect(spend.getBotSpend("b").usage.tokens).toBe(21_500);
  });

  test("the estimate follows the bot's observed call size (cold default 20,000)", () => {
    expect(spend.botCallEstimate("b")).toBe(20_000);
    spend.observeBotUsage("b", "p:c", call(29_000, 1_000));
    expect(spend.botCallEstimate("b")).toBe(33_000); // 30,000 + 10% growth
  });

  test("legacy sub-50k caps are still enforced (never loosened)", () => {
    spend._seedLegacyCapForTests("old", { period: "day", maxTokens: 30_000 });
    expect(spend.beginBotTurn("old", "c").allowed).toBe(true); // 30,000 left covers a 20,000 call
    spend.observeBotUsage("old", "p:o", call(16_000, 700)); // 16,700 used
    const r = spend.observeBotUsage("old", "p:o", call(16_000, 700)); // 33,400 used: over
    expect(r.cancel).toBe(true);
    expect(spend.getBotSpend("old").over).toBe(true);
  });

  test("wiring: the run stream feeds token-delta/model-call-completed/turn-ended to the meter, and MCP spend_get returns getBotSpend (with its warning)", async () => {
    const { readFileSync } = await import("node:fs");
    const cur = readFileSync(join(import.meta.dir, "../../src/cursor.ts"), "utf8");
    expect(cur).toMatch(/type !== "token-delta" && type !== "model-call-completed" && type !== "turn-ended"/);
    expect(cur).toContain("spend.observeBotUsage(bot.id");
    const tools = readFileSync(join(import.meta.dir, "../../src/homebase_tools.ts"), "utf8");
    expect(tools).toContain("jsonBot(getBotSpend(String(args.botId");
  });
});
