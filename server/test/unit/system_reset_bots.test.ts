import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * hardReset wipes BOT_WORKSPACES; softReset keeps them.
 * HOMEBASE_BOT_WORKSPACES_ROOT must point under the preload throwaway root
 * (or a sibling temp) so we never touch the real ~/BOT_WORKSPACES.
 */
const { RUNTIME_DIR } = await import("../../src/config");
const botRoot =
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT ||
  mkdtempSync(join(tmpdir(), "hb-reset-bots-"));
process.env.HOMEBASE_BOT_WORKSPACES_ROOT = botRoot;

const { hardReset, softReset } = await import("../../src/system_reset");

afterAll(() => {
  try {
    rmSync(botRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("system_reset bot workspaces", () => {
  test("hardReset removes BOT_WORKSPACES root; softReset keeps it", () => {
    // Only run when RUNTIME_DIR is under a temp path (preload / suite isolation).
    if (!RUNTIME_DIR.includes("hb-test-") && !RUNTIME_DIR.includes("/tmp")) {
      return;
    }
    mkdirSync(botRoot, { recursive: true });
    const marker = join(botRoot, "seatmate-a", ".homebase-bot-workspace");
    mkdirSync(join(botRoot, "seatmate-a"), { recursive: true });
    writeFileSync(marker, "keep-or-wipe\n");
    expect(existsSync(marker)).toBe(true);

    softReset();
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(marker, "utf8")).toBe("keep-or-wipe\n");

    hardReset();
    expect(existsSync(botRoot)).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});
