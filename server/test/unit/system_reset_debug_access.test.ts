/** 1.29.81 — hardReset surfaces a failed MCP debug-access directory removal. */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { mcpDebugAccessDir } from "../../src/mcp_debug_guard";
import { hardReset } from "../../src/system_reset";

const isolated = () =>
  RUNTIME_DIR.includes("hb-test-") ||
  RUNTIME_DIR.includes("homebase-sdk-") ||
  (RUNTIME_DIR.startsWith("/tmp/") && !RUNTIME_DIR.includes("MCP_WORKSPACES") && !RUNTIME_DIR.includes("APP_PROJECTS"));

function restoreDir(dir: string) {
  try {
    if (existsSync(dir)) chmodSync(dir, 0o700);
  } catch {
    /* ignore */
  }
}

describe("hardReset debug-access directory removal", () => {
  afterEach(() => {
    restoreDir(mcpDebugAccessDir());
  });

  test("a failed debug-access directory removal is warned and listed without aborting reset", () => {
    if (!isolated()) {
      throw new Error(`refusing to chmod debug-access dir outside isolated test runtime: ${RUNTIME_DIR}`);
    }
    const dir = mcpDebugAccessDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "mcp_debug_access.json"), "{}\n", { mode: 0o600 });
    chmodSync(dir, 0o000);

    const result = hardReset();
    expect(result.ok).toBe(true);
    expect(Array.isArray(result.warnings)).toBe(true);
    expect(result.warnings.some((w) => w.includes(dir))).toBe(true);
    expect(result.warnings.some((w) => /permission|EACCES|denied|failed/i.test(w))).toBe(true);
  }, 20_000);
});
