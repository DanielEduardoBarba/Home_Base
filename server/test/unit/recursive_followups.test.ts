/**
 * Factory follow-ups: test-file scope, and optional checklist criterion ids.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { looksLikeSecret } from "../../src/bots";
import { isSecretShaped } from "../../src/factory/scrub";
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
import { changedSince, evaluateScope, isAllowedPath, isIgnoreEditAllowed, isTestEditAllowed, isTestPath, takeScopeBaseline } from "../../src/recursive/scope";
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

const SECRET_ID = "sk_live_123456789012";
const PLANTED_ID = "sk-abcdefghij12";

describe("secret-shaped criterion ids are dropped", () => {
  test("a secret-shaped id is dropped the same way an invalid id is", () => {
    expect(looksLikeSecret(SECRET_ID)).toBe(true);
    expect(isSecretShaped(SECRET_ID)).toBe(true);
    expect(looksLikeSecret(PLANTED_ID)).toBe(false);
    expect(isSecretShaped(PLANTED_ID)).toBe(true);
    expect(normalizeCriterionId(SECRET_ID)).toBeUndefined();
    expect(normalizeCriterionId(`  ${PLANTED_ID}  `)).toBeUndefined();
    expect(normalizeCriterionId("AC12")).toBe("AC12");

    const built = buildChecklist({
      items: [
        { text: "tests pass", criterionId: SECRET_ID },
        { text: "build ok", criterionId: "AC12" },
        { text: "matches prompt", criterionId: PLANTED_ID },
      ],
    });
    expect(built.items.find((i) => i.text === "tests pass")).not.toHaveProperty("criterionId");
    expect(built.items.find((i) => i.text === "build ok")!.criterionId).toBe("AC12");
    expect(built.items.find((i) => i.text === "matches prompt")).not.toHaveProperty("criterionId");

    const kept = buildChecklist({
      items: [
        { text: "tests pass", criterionId: "AC12" },
        { text: "build ok" },
        { text: "matches prompt" },
      ],
    });
    const dropped = editChecklist(kept, {
      items: kept.items
        .filter((i) => !i.scopeGuard)
        .map((i) => ({
          id: i.id,
          text: i.text,
          kind: i.kind,
          criterionId: i.text === "tests pass" ? SECRET_ID : i.criterionId,
        })),
    });
    expect(dropped.items.find((i) => i.text === "tests pass")).not.toHaveProperty("criterionId");
    expect(dropped.items.find((i) => i.text === "build ok")).not.toHaveProperty("criterionId");
  });
});

describe("ignored files and ignore-file edits", () => {
  let fx: Fixture;
  beforeEach(() => {
    fx = makeFixture();
  });
  afterEach(() => fx.cleanup());

  function runJob(script: StubScript) {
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
    return runRecursive({ prompt: "Change src/a.ts to export 2", options: over, deps });
  }

  test("a new test file inside an already-ignored directory fails the round", async () => {
    const report = await runJob({
      checklist: {
        items: [
          { text: "tests pass", kind: "RUNNABLE" },
          { text: "build ok", kind: "RUNNABLE" },
          { text: "matches prompt", kind: "RUNNABLE" },
        ],
        allowedPaths: ["src/a.ts"],
      },
      worker: [{ writes: { "src/a.ts": "export const a = 2;\n", "coverage/foo.test.ts": "export const t = 1;\n" } }],
      reviewer: [{ verdicts: { "*": "pass" } }],
    });
    expect(report.outcome).toEqual({ status: "needs_you", reason: "scope_violation" });
    expect(report.rounds[0]!.scope.offending).toEqual(["coverage/foo.test.ts"]);
  });

  test("adding *.test.ts to .gitignore does not hide the test file, and the ignore edit is a violation unless that file is named", async () => {
    const hidden = await runJob({
      checklist: {
        items: [
          { text: "tests pass", kind: "RUNNABLE" },
          { text: "build ok", kind: "RUNNABLE" },
          { text: "matches prompt", kind: "RUNNABLE" },
        ],
        allowedPaths: ["src/a.ts", ".gitignore"],
      },
      worker: [{
        writes: {
          "src/a.ts": "export const a = 2;\n",
          ".gitignore": "node_modules/\ncoverage/\n*.test.ts\n",
          "src/foo.test.ts": "export const t = 1;\n",
        },
      }],
    });
    expect(hidden.outcome).toEqual({ status: "needs_you", reason: "scope_violation" });
    expect(hidden.rounds[0]!.scope.offending).toEqual(["src/foo.test.ts"]);

    fx.cleanup();
    fx = makeFixture();
    const both = await runJob({
      checklist: {
        items: [
          { text: "tests pass", kind: "RUNNABLE" },
          { text: "build ok", kind: "RUNNABLE" },
          { text: "matches prompt", kind: "RUNNABLE" },
        ],
        allowedPaths: ["src/a.ts"],
      },
      worker: [{
        writes: {
          "src/a.ts": "export const a = 2;\n",
          ".gitignore": "node_modules/\ncoverage/\n*.test.ts\n",
          "src/foo.test.ts": "export const t = 1;\n",
        },
      }],
    });
    expect(both.rounds[0]!.scope.offending.sort()).toEqual([".gitignore", "src/foo.test.ts"]);
  });

  test("ignored files that already existed and were not touched are not scope violations", async () => {
    mkdirSync(join(fx.repo, "coverage"), { recursive: true });
    writeFileSync(join(fx.repo, "coverage", "old.test.ts"), "export const old = 1;\n");
    writeFileSync(join(fx.repo, "coverage", "notes.txt"), "pre-existing\n");
    writeFileSync(join(fx.repo, "notes.txt"), "untracked before\n");
    const report = await runJob({
      checklist: {
        items: [
          { text: "tests pass", kind: "RUNNABLE" },
          { text: "build ok", kind: "RUNNABLE" },
          { text: "matches prompt", kind: "RUNNABLE" },
        ],
        allowedPaths: ["src/a.ts"],
      },
      worker: [{ writes: { "src/a.ts": "export const a = 2;\n", ".gitignore": "node_modules/\ncoverage/\nnotes.txt\n" } }],
      reviewer: [{ verdicts: { "*": "pass" } }],
    });
    expect(report.outcome).toEqual({ status: "needs_you", reason: "scope_violation" });
    expect(report.rounds[0]!.scope.offending).toEqual([".gitignore"]);
    expect(report.rounds[0]!.scope.offending.join(" ")).not.toContain("coverage/");
    expect(report.rounds[0]!.scope.offending).not.toContain("notes.txt");
    expect(report.rounds[0]!.scope.offending.join(" ")).not.toContain("node_modules");
  });

  test("explicit test allows still pass, including a test file written under an ignored directory", async () => {
    const named = evaluateScope(["src/a.ts", "src/foo.test.ts"], ["src/a.ts", "src/foo.test.ts"]);
    expect(named.ok).toBe(true);
    const testDir = evaluateScope(["server/test/a.ts", "src/a.ts"], ["server/test", "src/a.ts"]);
    expect(testDir.ok).toBe(true);
    const testGlob = evaluateScope(["coverage/foo.test.ts", "src/a.ts"], ["**/*.test.ts", "src/a.ts"]);
    expect(testGlob.ok).toBe(true);
    const specGlob = evaluateScope(["web/e2e/login.spec.ts"], ["**/*.spec.ts"]);
    expect(specGlob.ok).toBe(true);

    const report = await runJob({
      checklist: {
        items: [
          { text: "tests pass", kind: "RUNNABLE" },
          { text: "build ok", kind: "RUNNABLE" },
          { text: "matches prompt", kind: "RUNNABLE" },
        ],
        allowedPaths: ["src/a.ts", "**/*.test.ts"],
      },
      worker: [{ writes: { "src/a.ts": "export const a = 2;\n", "coverage/foo.test.ts": "export const t = 1;\n" } }],
      reviewer: [{ verdicts: { "*": "pass" } }],
    });
    expect(report.outcome).toEqual({ status: "pass" });
    expect(report.rounds[0]!.scope.offending).toEqual([]);
  });

  test("a broad allow does not permit an ignore-file edit, and a named ignore file does", () => {
    expect(isAllowedPath(".gitignore", ["*"])).toBe(true);
    expect(isIgnoreEditAllowed(".gitignore", ["*"])).toBe(false);
    expect(evaluateScope([".gitignore"], ["*"]).offending).toEqual([".gitignore"]);
    expect(evaluateScope([".gitignore"], ["src"]).offending).toEqual([".gitignore"]);
    expect(evaluateScope(["src/.gitignore"], ["src"]).offending).toEqual(["src/.gitignore"]);
    expect(evaluateScope(["src/.gitignore"], ["src/**"]).offending).toEqual(["src/.gitignore"]);
    expect(evaluateScope([".gitignore"], [".gitignore"]).ok).toBe(true);
    expect(evaluateScope(["src/.gitignore"], ["**/.gitignore"]).ok).toBe(true);
    expect(evaluateScope([".git/info/exclude"], ["src"]).offending).toEqual([".git/info/exclude"]);
    expect(evaluateScope([".git/info/exclude"], [".git/info/exclude"]).ok).toBe(true);
    const unscoped = evaluateScope([".gitignore"], []);
    expect(unscoped.ok).toBe(false);
    expect(unscoped.unverifiable).toBe(false);
    expect(unscoped.offending).toEqual([".gitignore"]);
    expect(unscoped.note || "").toContain(".gitignore");
  });

  test("changed files include new ignored paths and an exclude-file edit, and skip untouched ignored paths", () => {
    mkdirSync(join(fx.repo, "coverage"), { recursive: true });
    writeFileSync(join(fx.repo, "coverage", "old.test.ts"), "export const old = 1;\n");
    writeFileSync(join(fx.repo, "coverage", "notes.txt"), "pre-existing\n");
    writeFileSync(join(fx.repo, "notes.txt"), "untracked before\n");
    const exclude = join(fx.repo, ".git", "info", "exclude");
    const excludeBefore = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    const base = takeScopeBaseline(fx.repo);

    writeFileSync(join(fx.repo, "src", "a.ts"), "export const a = 2;\n");
    expect(changedSince(fx.repo, base)).toEqual(["src/a.ts"]);

    writeFileSync(join(fx.repo, "coverage", "foo.test.ts"), "export const t = 1;\n");
    writeFileSync(join(fx.repo, "coverage", "notes.txt"), "touched\n");
    writeFileSync(join(fx.repo, ".gitignore"), "node_modules/\ncoverage/\n*.test.ts\n");
    writeFileSync(join(fx.repo, "src", "foo.test.ts"), "export const hidden = 1;\n");
    writeFileSync(exclude, `${excludeBefore}\n*.test.ts\n`);
    const changed = changedSince(fx.repo, base);
    expect(changed).toContain("coverage/foo.test.ts");
    expect(changed).toContain("coverage/notes.txt");
    expect(changed).toContain("src/foo.test.ts");
    expect(changed).toContain(".gitignore");
    expect(changed).toContain(".git/info/exclude");
    expect(changed).not.toContain("coverage/old.test.ts");
    expect(changed).not.toContain("notes.txt");
    expect(changed.some((p) => p === "node_modules" || p.startsWith("node_modules/"))).toBe(false);

    const scoped = evaluateScope(changed, ["src/a.ts", ".gitignore"]);
    expect(scoped.offending.sort()).toEqual(
      [".git/info/exclude", "coverage/foo.test.ts", "coverage/notes.txt", "src/foo.test.ts"].sort(),
    );
  });
});
