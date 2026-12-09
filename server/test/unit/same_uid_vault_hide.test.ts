/**
 * Every same-uid child hides the runtime. The parent can still read the vault key.
 * Children get ENOENT on .runtime/secrets_vault.key and never print the key.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { runStubWorkerSync } from "../../src/bot_runtime";
import { vaultHidingArgv } from "../../src/cursor_sdk_host";
import { buildSandboxArgv, writeShims } from "../../src/recursive/guard";
import { ensureVaultKey, loadVaultKeyOrNull, vaultKeyFilePath } from "../../src/secrets_vault";
import { runProjectCommandSync, runWorkerProcessSync } from "../../src/vault_hide";

const READ_ATTEMPT = `
const fs = require("fs");
const path = process.argv[1];
try {
  fs.readFileSync(path);
  process.stdout.write("READ");
  process.exit(0);
} catch (err) {
  process.stdout.write("DENY " + (err && err.code ? err.code : "ERR"));
  process.exit(2);
}
`;

function expectEnoent(status: number | null, stdout: string, stderr: string): void {
  const key = loadVaultKeyOrNull();
  expect(key?.length).toBe(32);
  const leaked = Boolean(key && (stdout.includes(key.toString("hex")) || stdout.includes(key.toString("base64")) || stderr.includes(key.toString("hex"))));
  expect(leaked).toBe(false);
  expect(stdout.includes("READ")).toBe(false);
  const denied = stdout.startsWith("DENY ENOENT") || /No such file|ENOENT/.test(stderr);
  expect(status === 2 || denied).toBe(true);
  if (stdout.startsWith("DENY")) expect(stdout.startsWith("DENY ENOENT")).toBe(true);
}

describe("same-uid children cannot read the vault key", () => {
  test("SDK host, stub worker, holdout runner, and both sync shells get ENOENT", () => {
    ensureVaultKey();
    const keyPath = vaultKeyFilePath();
    expect(readFileSync(keyPath).length).toBe(32);
    const cmd = [process.execPath, "-e", READ_ATTEMPT, keyPath];

    const sdkArgv = vaultHidingArgv(cmd);
    expect(sdkArgv[0]).toContain("bwrap");
    const sdk = spawnSync(sdkArgv[0]!, sdkArgv.slice(1), { encoding: "utf8" });
    expectEnoent(sdk.status, sdk.stdout || "", sdk.stderr || "");

    const stub = runStubWorkerSync(cmd);
    expectEnoent(stub.status, stub.stdout, stub.stderr);

    const project = runProjectCommandSync(cmd);
    expectEnoent(project.status, project.stdout, project.stderr);

    const worker = runWorkerProcessSync(cmd);
    expectEnoent(worker.status, worker.stdout, worker.stderr);

    const root = mkdtempSync(join(tmpdir(), "hb-holdout-"));
    const shim = join(root, "shims");
    writeShims(shim);
    const holdout = buildSandboxArgv({
      bwrap: "/usr/bin/bwrap",
      root,
      tree: root,
      shimDir: shim,
      linkedRoots: [],
      env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root },
      argv: ["cat", keyPath],
    });
    expect(holdout.includes("--tmpfs")).toBe(true);
    expect(holdout.includes(keyPath.slice(0, keyPath.lastIndexOf("/")))).toBe(true);
    const held = spawnSync(holdout[0]!, holdout.slice(1), {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root },
    });
    expectEnoent(held.status, held.stdout || "", held.stderr || "");
  });

  test("same-uid chat SDK child (no runtime isolate) gets ENOENT on the vault key and cannot read the parent", () => {
    ensureVaultKey();
    const keyPath = vaultKeyFilePath();
    const marker = `HB_PARENT_MARKER_${process.pid}`;
    const prev = process.env.HB_CHAT_PARENT_MARKER;
    process.env.HB_CHAT_PARENT_MARKER = marker;
    const script = [
      `msg=$(cat ${JSON.stringify(keyPath)} 2>&1 1>/dev/null || true)`,
      `case "$msg" in *"No such file"*) echo VAULT:enoent ;; "") echo VAULT:readable ;; *) echo VAULT:other ;; esac`,
      `if cat /proc/${process.pid}/environ >/dev/null 2>&1; then echo ENV:readable; else echo ENV:hidden; fi`,
      `if head -c 1 /proc/${process.pid}/mem >/dev/null 2>&1; then echo MEM:readable; else echo MEM:hidden; fi`,
    ].join("; ");
    try {
      const argv = vaultHidingArgv(["/bin/sh", "-c", script]);
      expect(argv.slice(0, 8).join(" ")).toContain("--unshare-pid");
      const started = Date.now();
      const ran = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", env: process.env, timeout: 15_000 });
      expect(Date.now() - started).toBeLessThan(15_000);
      const out = `${ran.stdout || ""}\n${ran.stderr || ""}`;
      expect(out).toContain("VAULT:enoent");
      expect(out).toContain("ENV:hidden");
      expect(out).toContain("MEM:hidden");
      expect(out).not.toContain(marker);
    } finally {
      if (prev === undefined) delete process.env.HB_CHAT_PARENT_MARKER;
      else process.env.HB_CHAT_PARENT_MARKER = prev;
    }
  });
});
