/** 1.29.80 — spec warning follows the file on disk, not only the brief text. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test } from "bun:test";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import { _resetBotsStoreForTests } from "../../src/bots";
import { _resetCursorJobsForTests } from "../../src/cursor_jobs";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _resetOperatorForTests } from "../../src/factory/operator";
import { _resetProgressForTests } from "../../src/factory/progress";
import { MCP_FEATURE_DEFAULTS, buildMcpTools } from "../../src/homebase_tools";
import { mcpRequestContext } from "../../src/mcp_context";

const features = { ...MCP_FEATURE_DEFAULTS, factory: true as const };
const SPEC_WARN = /spec file path is missing/;

function asAdmin<T>(fn: () => T | Promise<T>): Promise<T> {
  return mcpRequestContext.run({ actorId: "tok_admin", actorLabel: "test-admin" }, fn) as Promise<T>;
}

function initRepo(): string {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-spec-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
  return dir;
}

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  _setFactoryInstanceForTests(false);
});

async function createWarnings(repo: string, projectId: string, brief: string): Promise<string[]> {
  upsertProjectFromInput({ path: repo, id: projectId, name: projectId });
  const tools = buildMcpTools(features);
  const created = JSON.parse(
    String(
      await asAdmin(() =>
        tools.homebase_factory_floor_create!.execute({
          projectId,
          title: projectId,
          brief,
          executionMode: "external",
        }),
      ),
    ),
  ) as { warnings: string[] };
  return created.warnings;
}

describe("spec file path warning", () => {
  test("absent when docs/factory/spec.md exists even if the brief omits the path", async () => {
    const repo = initRepo();
    mkdirSync(join(repo, "docs", "factory"), { recursive: true });
    writeFileSync(join(repo, "docs", "factory", "spec.md"), "# spec\n");
    const warnings = await createWarnings(
      repo,
      "specexists",
      "Ship the app after the spec is approved.",
    );
    expect(warnings.some((w) => SPEC_WARN.test(w))).toBe(false);
  });

  test("absent when a spec path named in the brief exists in the workspace", async () => {
    const repo = initRepo();
    mkdirSync(join(repo, "docs", "factory"), { recursive: true });
    writeFileSync(join(repo, "docs", "factory", "product-spec.md"), "# spec\n");
    const warnings = await createWarnings(
      repo,
      "specnamed",
      "Spec lives at docs/factory/product-spec.md.",
    );
    expect(warnings.some((w) => SPEC_WARN.test(w))).toBe(false);
    const missing = initRepo();
    const missingWarnings = await createWarnings(
      missing,
      "specnamedmiss",
      "Spec lives at docs/factory/product-spec.md after the spec is approved.",
    );
    expect(missingWarnings.some((w) => SPEC_WARN.test(w))).toBe(true);
  });

  test("present when the spec file does not exist in the workspace", async () => {
    const repo = initRepo();
    const warnings = await createWarnings(
      repo,
      "specmissing",
      "Ship the app after the spec is approved. Spec lives at docs/factory/spec.md.",
    );
    expect(warnings.some((w) => SPEC_WARN.test(w))).toBe(true);
  });
});
