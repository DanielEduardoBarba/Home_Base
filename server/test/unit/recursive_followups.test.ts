/**
 * Factory follow-ups: test-file scope, and optional checklist criterion ids.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildChecklist,
  editChecklist,
  editLockedChecklist,
  initialResults,
  mergeSeedItemsIntoChecklist,
  normalizeCriterionId,
  parseChecklistWriterText,
} from "../../src/recursive/checklist";
import { runRecursive, type EngineDeps, type EngineRoles } from "../../src/recursive/engine";
import { toPublic } from "../../src/recursive/public";
import { evaluateScope, isAllowedPath, isTestEditAllowed, isTestPath } from "../../src/recursive/scope";
import { createStubRoles, type StubScript } from "../../src/recursive/stub";
import { DEFAULT_SETTINGS, resolveRecursiveOptions } from "../../src/recursive/settings";
import { SCOPE_ITEM_ID, type RecursiveOptions } from "../../src/recursive/types";
import { makeFixture, type Fixture } from "./_recursive_fixture";

describe("test-path scope", () => {
  test("classifies test files, playwright specs, and leaves ordinary source alone", () => {
    for (const p of [
      "src/a.test.ts",
      "src/a.test.tsx",
      "src/Foo.TEST.ts",
      "pages/login.spec.ts",
      "web/e2e/factory-phase1.spec.ts",
      "web/e2e/cloud-agents-layout.mjs",
      "src/__tests__/setup.ts",
      "src/tests/unit/a.ts",
      "test/helpers.ts",
      "tests/login.spec.ts",
      "e2e/login.e2e.ts",
      "components/Button.pw.ts",
    ]) {
      expect(isTestPath(p)).toBe(true);
    }
    for (const p of [
      "src/a.ts",
      "src/index.ts",
      "src/testing/a.ts",
      "src/contest.ts",
      "src/latest.ts",
      "src/test.ts",
      "web/playwright.config.ts",
      "web/playwright.factory.config.ts",
      "package-lock.json",
      ".env",
    ]) {
      expect(isTestPath(p)).toBe(false);
    }
  });

  test("a test edit outside allowed paths fails; an explicit file, test dir, or test glob passes", () => {
    const outside = evaluateScope(["src/a.ts", "src/a.test.ts"], ["src"]);
    expect(outside.ok).toBe(false);
    expect(outside.offending).toEqual(["src/a.test.ts"]);
    expect(outside.unverifiable).toBe(false);

    const parentGlob = evaluateScope(["src/deep/foo.test.ts"], ["src/**/*.ts"]);
    expect(parentGlob.ok).toBe(false);
    expect(parentGlob.offending).toEqual(["src/deep/foo.test.ts"]);

    const named = evaluateScope(["src/a.ts", "src/a.test.ts"], ["src", "src/a.test.ts"]);
    expect(named.ok).toBe(true);
    expect(named.offending).toEqual([]);

    const testGlob = evaluateScope(["src/deep/foo.test.ts", "src/deep/foo.ts"], ["src/**/*.test.ts", "src/deep/foo.ts"]);
    expect(testGlob.ok).toBe(true);

    const testDir = evaluateScope(
      ["src/__tests__/a.ts", "test/helpers.ts", "web/e2e/login.spec.ts", "tests/login.spec.ts"],
      ["src/__tests__", "test", "web/e2e", "tests"],
    );
    expect(testDir.ok).toBe(true);

    const specGlob = evaluateScope(["web/e2e/factory-phase1.spec.ts"], ["**/*.spec.ts"]);
    expect(specGlob.ok).toBe(true);
    expect(isTestEditAllowed("web/e2e/login.spec.ts", ["web"])).toBe(false);
    expect(evaluateScope(["web/e2e/login.spec.ts"], ["web"]).offending).toEqual(["web/e2e/login.spec.ts"]);
    expect(evaluateScope(["web/playwright.config.ts"], ["web"]).ok).toBe(true);
  });

  test("an unscoped test edit is offending, not unverifiable", () => {
    const hit = evaluateScope(["src/foo.test.ts"], []);
    expect(hit.ok).toBe(false);
    expect(hit.unscoped).toBe(true);
    expect(hit.unverifiable).toBe(false);
    expect(hit.offending).toEqual(["src/foo.test.ts"]);
    expect(hit.note || "").toContain("src/foo.test.ts");

    const mixed = evaluateScope(["src/a.ts", "src/a.test.ts"], []);
    expect(mixed.ok).toBe(false);
    expect(mixed.unverifiable).toBe(false);
    expect(mixed.offending).toEqual(["src/a.test.ts"]);
  });

  test("non-test files keep the previous scope rules", () => {
    expect(isAllowedPath("src/a.ts", ["src"])).toBe(true);
    expect(isAllowedPath("srcx/a.ts", ["src"])).toBe(false);
    expect(isAllowedPath("a/b/c.ts", ["a/**/*.ts"])).toBe(true);

    const dir = evaluateScope(["src/a.ts", "src/deep/b.ts"], ["src"]);
    expect(dir.ok).toBe(true);
    expect(dir.offending).toEqual([]);

    const missed = evaluateScope(["src/a.ts", "extra/new.txt"], ["src"]);
    expect(missed.ok).toBe(false);
    expect(missed.offending).toEqual(["extra/new.txt"]);

    const unscoped = evaluateScope(["src/a.ts"], []);
    expect(unscoped.ok).toBe(false);
    expect(unscoped.unverifiable).toBe(true);
    expect(unscoped.offending).toEqual([]);

    expect(evaluateScope([], []).ok).toBe(true);
    const protectedHit = evaluateScope([".git/config", ".env", "package-lock.json"], []);
    expect(protectedHit.ok).toBe(false);
    expect(protectedHit.unverifiable).toBe(false);
    expect(protectedHit.offending).toEqual([".git/config", ".env", "package-lock.json"]);
    expect(protectedHit.note || "").toContain("only protected paths");

    const locked = evaluateScope(["src/a.ts", "package-lock.json"], ["src"]);
    expect(locked.offending).toEqual(["package-lock.json"]);
  });
});

describe("checklist criterion ids", () => {
  test("valid ids are kept, invalid ids are dropped, items without one stay unchanged", () => {
    expect(normalizeCriterionId("  AC12  ")).toBe("AC12");
    expect(normalizeCriterionId("F1-AC12")).toBe("F1-AC12");
    expect(normalizeCriterionId("A" + "1".repeat(39))).toHaveLength(40);
    expect(normalizeCriterionId("A" + "1".repeat(40))).toBeUndefined();
    expect(normalizeCriterionId("not an id")).toBeUndefined();
    expect(normalizeCriterionId("")).toBeUndefined();
    expect(normalizeCriterionId(12)).toBeUndefined();

    const plain = buildChecklist({ items: [{ text: "a" }, { text: "b" }, { text: "c" }] });
    expect(plain.items[0]).toEqual({ id: "c1", text: "a", kind: "RUNNABLE", source: "writer" });
    expect(plain.items[0]).not.toHaveProperty("criterionId");

    const built = buildChecklist({
      items: [
        { text: "tests pass", criterionId: " AC12 " },
        { text: "build ok", criterionId: "no spaces" },
        { text: "matches prompt" },
      ],
    });
    expect(built.items.find((i) => i.text === "tests pass")!.criterionId).toBe("AC12");
    expect(built.items.find((i) => i.text === "build ok")).not.toHaveProperty("criterionId");
    expect(built.items.find((i) => i.text === "matches prompt")).not.toHaveProperty("criterionId");
    expect(built.items.find((i) => i.scopeGuard)).not.toHaveProperty("criterionId");

    const parsed = parseChecklistWriterText(
      JSON.stringify({
        items: [
          { text: "tests pass", criterionId: "AC12" },
          { text: "build ok", criterionId: "too long ".repeat(8) },
          { text: "matches prompt" },
        ],
        allowedPaths: ["src/a.ts"],
      }),
    );
    const fromWriter = buildChecklist(parsed!);
    expect(fromWriter.items.find((i) => i.text === "tests pass")!.criterionId).toBe("AC12");
    expect(fromWriter.items.find((i) => i.text === "build ok")).not.toHaveProperty("criterionId");
    expect(fromWriter.allowedPaths).toEqual(["src/a.ts"]);

    const seeded = initialResults(fromWriter);
    expect(seeded.find((r) => r.id === "c1")!.criterionId).toBe("AC12");
    expect(seeded.find((r) => r.id === "c2")).not.toHaveProperty("criterionId");
  });

  test("user edits keep a criterion id, replace a valid one, and drop an invalid one", () => {
    const c = buildChecklist({
      items: [
        { text: "tests pass", criterionId: "AC12" },
        { text: "build ok" },
        { text: "matches prompt", criterionId: "AC3" },
      ],
    });
    const renamed = editChecklist(c, {
      items: c.items
        .filter((i) => !i.scopeGuard)
        .map((i) => ({ id: i.id, text: i.text === "tests pass" ? "tests pass on CI" : i.text, kind: i.kind })),
    });
    expect(renamed.items.find((i) => i.text === "tests pass on CI")!.criterionId).toBe("AC12");
    expect(renamed.items.find((i) => i.text === "matches prompt")!.criterionId).toBe("AC3");
    expect(renamed.items.find((i) => i.text === "build ok")).not.toHaveProperty("criterionId");

    const byText = editChecklist(c, {
      items: [
        { text: "tests pass" },
        { text: "build ok" },
        { text: "matches prompt" },
      ],
    });
    expect(byText.items.find((i) => i.text === "tests pass")!.criterionId).toBe("AC12");

    const replaced = editChecklist(renamed, {
      items: renamed.items
        .filter((i) => !i.scopeGuard)
        .map((i) => ({
          id: i.id,
          text: i.text,
          kind: i.kind,
          criterionId: i.text === "tests pass on CI" ? "AC99" : i.criterionId,
        })),
    });
    expect(replaced.items.find((i) => i.text === "tests pass on CI")!.criterionId).toBe("AC99");

    const dropped = editLockedChecklist(replaced, {
      items: replaced.items
        .filter((i) => !i.scopeGuard)
        .map((i) => ({
          id: i.id,
          text: i.text,
          kind: i.kind,
          criterionId: i.text === "tests pass on CI" ? "not valid" : i.criterionId,
        })),
    });
    expect(dropped.locked).toBe(true);
    expect(dropped.items.find((i) => i.text === "tests pass on CI")).not.toHaveProperty("criterionId");
    expect(dropped.items.find((i) => i.text === "matches prompt")!.criterionId).toBe("AC3");
    expect(dropped.items.some((i) => i.scopeGuard)).toBe(true);

    const merged = mergeSeedItemsIntoChecklist(c, ["Add a README note"]);
    expect(merged.items.find((i) => i.text === "tests pass")!.criterionId).toBe("AC12");
  });
});

describe("criterion id survives a recursive run", () => {
  let fx: Fixture;
  beforeEach(() => {
    fx = makeFixture();
  });
  afterEach(() => fx.cleanup());

  test("writer id is on the checklist, the verdict, and the public report", async () => {
    const script: StubScript = {
      checklist: {
        items: [
          { text: "tests pass", kind: "RUNNABLE", criterionId: "AC12" },
          { text: "build ok", kind: "RUNNABLE" },
          { text: "matches prompt", kind: "RUNNABLE", criterionId: "not a valid id" },
        ],
        allowedPaths: ["src/a.ts"],
      },
      worker: [{ writes: { "src/a.ts": "export const a = 2;\n" } }],
      reviewer: [{ verdicts: { "*": "pass" } }],
    };
    const stub = createStubRoles(script, { repoCwd: fx.repo });
    const roles: EngineRoles = {
      writeChecklist: (i) => stub.roles.writeChecklist(i),
      runWorker: (i) => stub.roles.runWorker(i),
      reviewerAgent: (rc) => stub.roles.reviewerAgent(rc),
    };
    const options = resolveRecursiveOptions({ settings: DEFAULT_SETTINGS, mcp: {}, projectId: "p" });
    const over: RecursiveOptions = { ...options, profileChecks: [] };
    const deps: EngineDeps = {
      roles,
      repoCwd: fx.repo,
      workerModel: "composer-2",
      availableModels: async () => ["auto", "composer-2"],
      workRoot: fx.workRoot,
      minBudgetMs: 3_600_000,
      stub: true,
    };
    const report = await runRecursive({ prompt: "Change src/a.ts to export 2", options: over, deps });
    expect(report.outcome).toEqual({ status: "pass" });
    const tests = report.checklist!.items.find((i) => i.text === "tests pass")!;
    const build = report.checklist!.items.find((i) => i.text === "build ok")!;
    const matches = report.checklist!.items.find((i) => i.text === "matches prompt")!;
    expect(tests.criterionId).toBe("AC12");
    expect(build).not.toHaveProperty("criterionId");
    expect(matches).not.toHaveProperty("criterionId");
    expect(report.results.find((r) => r.id === tests.id)!.criterionId).toBe("AC12");
    expect(report.results.find((r) => r.id === tests.id)!.verdict).toBe("pass");
    expect(report.results.find((r) => r.id === build.id)).not.toHaveProperty("criterionId");
    expect(report.rounds[0]!.items.find((r) => r.id === tests.id)!.criterionId).toBe("AC12");
    expect(report.results.find((r) => r.id === SCOPE_ITEM_ID)).not.toHaveProperty("criterionId");

    const pub = toPublic(report);
    expect(pub.items.find((i) => i.id === tests.id)!.criterionId).toBe("AC12");
    expect(pub.items.find((i) => i.id === build.id)).not.toHaveProperty("criterionId");
    expect(pub.items.find((i) => i.scopeGuard)).not.toHaveProperty("criterionId");
  });
});
