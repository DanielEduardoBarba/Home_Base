/**
 * setpriv/runuser must not run under vault-hide bwrap. Bubblewrap drops
 * CAP_SETUID, so `bwrap … -- setpriv --reuid …` fails with exit 127 and
 * breaks chat when homebased runs as root.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { argvWithVaultHide, vaultHidingArgv } from "../../src/vault_hide";

describe("vault hide keeps privilege drop outside bwrap", () => {
  test("argvWithVaultHide with setpriv is prefix+cmd only (no bwrap)", () => {
    const prefix = [
      "/usr/bin/setpriv",
      "--reuid",
      "1000",
      "--regid",
      "1000",
      "--init-groups",
      "--",
    ];
    const inner = ["/usr/share/homebased/homebase", "--cursor-sdk-worker"];
    const argv = argvWithVaultHide(inner, prefix);
    expect(argv).toEqual([...prefix, ...inner]);
    expect(argv.some((a) => a.includes("bwrap"))).toBe(false);
  });

  test("same-uid path (no prefix) still vault-hides", () => {
    const inner = ["/bin/true"];
    const argv = argvWithVaultHide(inner, null);
    const direct = vaultHidingArgv(inner);
    expect(argv).toEqual(direct);
  });

  test("SDK host and PTY use argvWithVaultHide, not vaultHidingArgv(setpriv…)", () => {
    const host = readFileSync(join(import.meta.dir, "../../src/cursor_sdk_host.ts"), "utf8");
    const pty = readFileSync(join(import.meta.dir, "../../src/pty.ts"), "utf8");
    expect(host.includes("argvWithVaultHide(inner, prefix)")).toBe(true);
    expect(host.includes("vaultHidingArgv(cmd)")).toBe(false);
    expect(pty.includes("argvWithVaultHide(opts.command, setprivPrefix(seat))")).toBe(true);
    expect(pty.includes("vaultHidingArgv(wrapArgvForUser")).toBe(false);
  });
});
