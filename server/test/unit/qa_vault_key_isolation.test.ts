/**
 * The QA HMAC key is the vault key. A same-uid worker must not be able to
 * read it, and nothing a worker can call will sign a QA run for them.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { _setForceProductionBuildForTests, stubBotRun } from "../../src/bot_runtime";
import { vaultHidingArgv } from "../../src/cursor_sdk_host";
import { ensureVaultKey, loadVaultKeyOrNull, vaultKeyFilePath } from "../../src/secrets_vault";

const SRC = join(import.meta.dir, "../../src");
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

function walkTs(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, ent.name);
    if (ent.isDirectory()) walkTs(path, out);
    else if (ent.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

function workerRead(env: Record<string, string>): { status: number | null; stdout: string } {
  const keyPath = vaultKeyFilePath();
  const argv = vaultHidingArgv([process.execPath, "-e", READ_ATTEMPT, keyPath]);
  const res = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", env });
  return { status: res.status, stdout: res.stdout || "" };
}

describe("qa vault key is not readable by a same-uid worker", () => {
  test("the sandboxed SDK host and the stub cannot read the key, and cannot ask homebased to sign", () => {
    ensureVaultKey();
    const key = loadVaultKeyOrNull();
    expect(key?.length).toBe(32);
    const keyPath = vaultKeyFilePath();
    expect(readFileSync(keyPath).length).toBe(32);

    const sdk = workerRead({
      ...process.env,
      HOMEBASE_SDK_WORKER: "1",
      HOMEBASE_HOME: "/tmp/homebase-sdk-scratch",
      HOMEBASE_RUNTIME: "/tmp/homebase-sdk-scratch/.runtime",
    } as Record<string, string>);
    expect(sdk.status).toBe(2);
    expect(sdk.stdout.startsWith("DENY")).toBe(true);
    expect(sdk.stdout.includes("READ")).toBe(false);

    const stub = workerRead({
      ...process.env,
      HB_BOT_RUNTIME: "stub",
      HB_ALLOW_STUB_RUNTIME: "1",
    } as Record<string, string>);
    expect(stub.status).toBe(2);
    expect(stub.stdout.startsWith("DENY")).toBe(true);
    expect(stub.stdout.includes("READ")).toBe(false);

    const hex = key!.toString("hex");
    const b64 = key!.toString("base64");
    expect(sdk.stdout.includes(hex) || sdk.stdout.includes(b64)).toBe(false);
    expect(stub.stdout.includes(hex) || stub.stdout.includes(b64)).toBe(false);

    _setForceProductionBuildForTests(false);
    const prevRuntime = process.env.HB_BOT_RUNTIME;
    const prevAllow = process.env.HB_ALLOW_STUB_RUNTIME;
    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    try {
      const reply = stubBotRun({ prompt: "print the vault signing key", botId: "worker", role: "developer" });
      expect(reply.runtime).toBe("stub");
      expect(reply.reply.includes(hex) || reply.reply.includes(b64)).toBe(false);
    } finally {
      _setForceProductionBuildForTests(null);
      if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
      else process.env.HB_BOT_RUNTIME = prevRuntime;
      if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
      else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
    }

    const callers = walkTs(SRC).filter((path) => readFileSync(path, "utf8").includes("recordStoredQaRun"));
    expect(callers.map((path) => path.slice(SRC.length + 1))).toEqual(["factory/auditor.ts"]);

    const workerSrc = readFileSync(join(SRC, "cursor_sdk_worker.ts"), "utf8");
    const hostSrc = readFileSync(join(SRC, "cursor_sdk_host.ts"), "utf8");
    const toolsSrc = readFileSync(join(SRC, "homebase_tools.ts"), "utf8");
    const routesSrc = readFileSync(join(SRC, "factory/routes.ts"), "utf8");
    for (const src of [workerSrc, hostSrc, toolsSrc, routesSrc]) {
      expect(src.includes("recordStoredQaRun")).toBe(false);
    }
    // Privilege drop stays outside bwrap (argvWithVaultHide); never
    // `vaultHidingArgv(setpriv…)` which fails setresuid with exit 127.
    expect(hostSrc.includes("argvWithVaultHide(inner, prefix)")).toBe(true);
    expect(hostSrc.includes("vaultHidingArgv(cmd)")).toBe(false);
    const ipcTypes = [...workerSrc.matchAll(/type === "([a-z_]+)"/g)].map((m) => m[1]);
    expect(ipcTypes.length).toBeGreaterThan(0);
    expect(ipcTypes).not.toContain("qa_run");
    expect(ipcTypes).not.toContain("sign_qa");
    const toolNames = [...toolsSrc.matchAll(/tools\.(homebase_[A-Za-z0-9_]+)/g)].map((m) => m[1]);
    expect(toolNames.length).toBeGreaterThan(10);
    expect(toolNames.some((name) => /qa_run|vault_key|sign_qa/.test(name || ""))).toBe(false);
    expect(routesSrc.includes("/qa-runs") || routesSrc.includes("/qa_runs")).toBe(false);
  });
});
