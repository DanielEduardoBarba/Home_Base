/**
 * Privilege-dropped jobs do not use bwrap. Root-owned 0600 vault files
 * must still be unreadable to the dropped user.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { RUNTIME_DIR } from "../../src/config";
import { ensureVaultKey, setCursorApiKey, vaultKeyFilePath } from "../../src/secrets_vault";
import { argvWithVaultHide } from "../../src/vault_hide";

function readAsDropped(path: string): { status: number | null; stdout: string; stderr: string } {
  const argv = argvWithVaultHide(
    ["cat", path],
    ["setpriv", "--reuid=nobody", "--regid=65534", "--init-groups", "--"],
  );
  expect(argv.some((part) => part.includes("bwrap"))).toBe(false);
  const res = spawnSync("sudo", ["-n", ...argv], { encoding: "utf8" });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

describe("a privilege drop cannot read the vault", () => {
  test("nobody cannot read the vault key or the cursor key file", () => {
    const key = ensureVaultKey();
    expect(key.length).toBe(32);
    setCursorApiKey("crsr_test_not_a_real_key_0000");
    const keyPath = vaultKeyFilePath();
    const cursorPath = join(RUNTIME_DIR, "cursor_api_key.enc");
    for (const path of [keyPath, cursorPath]) {
      expect(statSync(path).mode & 0o077).toBe(0);
      const dropped = readAsDropped(path);
      expect(dropped.status).not.toBe(0);
      expect(dropped.stdout).toBe("");
      expect(dropped.stderr).toMatch(/Permission denied/);
    }
  });
});
