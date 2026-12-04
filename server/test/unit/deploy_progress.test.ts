import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const runtime = join(import.meta.dir, "..", "..", "..", ".runtime-test-deploy");
process.env.HOMEBASE_RUNTIME = runtime;

const {
  clearDeployProgress,
  deployProgressPath,
  deployProgressVisible,
  readDeployProgress,
  writeDeployProgress,
} = await import("../../src/deploy_progress");

beforeEach(() => {
  mkdirSync(runtime, { recursive: true });
  clearDeployProgress();
});
afterEach(() => {
  clearDeployProgress();
});

describe("deploy progress", () => {
  test("write + read round-trip", () => {
    const w = writeDeployProgress({
      percent: 42,
      step: "Building",
      phase: "building",
    });
    expect(w.active).toBe(true);
    expect(w.percent).toBe(42);
    const r = readDeployProgress();
    expect(r.active).toBe(true);
    expect(r.percent).toBe(42);
    expect(r.step).toBe("Building");
    expect(r.phase).toBe("building");
  });

  test("restarting phase is visible", () => {
    const p = writeDeployProgress({
      percent: 90,
      step: "Server restarting — please wait",
      phase: "restarting",
    });
    expect(deployProgressVisible(p)).toBe(true);
  });

  test("done expires after TTL", () => {
    writeDeployProgress({ percent: 100, step: "Done", phase: "done", active: false });
    const path = deployProgressPath();
    expect(existsSync(path)).toBe(true);
    const stale = {
      active: false,
      percent: 100,
      step: "Done",
      phase: "done",
      updatedAt: Date.now() - 60_000,
    };
    writeFileSync(path, `${JSON.stringify(stale)}\n`);
    const r = readDeployProgress();
    expect(r.phase).toBe("idle");
    expect(r.active).toBe(false);
  });
});
