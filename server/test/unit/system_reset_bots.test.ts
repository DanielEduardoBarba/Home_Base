import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
  }, 20_000);

  test("hardReset refuses a symlinked HOMEBASE_BOT_WORKSPACES_ROOT and leaves the target", () => {
    if (!RUNTIME_DIR.includes("hb-test-") && !RUNTIME_DIR.includes("/tmp")) {
      return;
    }
    const victim = mkdtempSync(join(tmpdir(), "hb-reset-victim-"));
    const link = `${victim}-link`;
    const marker = join(victim, "do-not-delete");
    mkdirSync(victim, { recursive: true });
    writeFileSync(marker, "safe\n");
    symlinkSync(victim, link);
    const prev = process.env.HOMEBASE_BOT_WORKSPACES_ROOT;
    process.env.HOMEBASE_BOT_WORKSPACES_ROOT = link;
    try {
      hardReset();
      expect(existsSync(victim)).toBe(true);
      expect(existsSync(marker)).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("safe\n");
      expect(existsSync(link)).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.HOMEBASE_BOT_WORKSPACES_ROOT;
      else process.env.HOMEBASE_BOT_WORKSPACES_ROOT = prev;
      try {
        rmSync(link, { force: true });
      } catch {
        /* ignore */
      }
      try {
        rmSync(victim, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });
});
