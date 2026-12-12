import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const runtime = mkdtempSync(join(tmpdir(), "hb-sudo-rt-"));
process.env.HOMEBASE_RUNTIME = runtime;
process.env.HOMEBASE_PORT = "18080";

import { afterAll, describe, expect, test } from "bun:test";
import { ensureHookSecret, verifySecret } from "../../src/approvals";
import { currentRuntimeDir } from "../../src/config";
import {
  ensureAskpass,
  releaseSudoPassword,
  requestSudoPrompt,
  setSudo,
} from "../../src/sudo";

afterAll(() => {
  try {
    rmSync(runtime, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("sudo askpass vault feed", () => {
  test("ensureAskpass writes helper that points at RUNTIME_DIR hook_secret", () => {
    const secret = ensureHookSecret();
    expect(secret.length).toBeGreaterThan(8);
    expect(verifySecret(secret)).toBe(true);

    const askpass = ensureAskpass();
    const body = readFileSync(askpass, "utf8");
    const secretPath = join(currentRuntimeDir(), "hook_secret");
    expect(body.includes(secretPath)).toBe(true);
    expect(body.includes("/api/internal/sudo-release")).toBe(true);
    expect(readFileSync(secretPath, "utf8").trim()).toBe(secret);
  });

  test("setSudo arms askpass release for pending prompt (fedAskpass path)", async () => {
    ensureAskpass();
    const pending = await requestSudoPrompt({
      id: "test-sudo-1",
      command: "homebased detached deploy",
      prompt: "[sudo] password required",
    });
    expect(pending.id).toBe("test-sudo-1");

    const status = setSudo("unit-test-password-not-real", 120);
    expect(status.askpassArmed).toBe(true);
    expect(status.sessionCached || status.cached).toBeTruthy();

    const released = releaseSudoPassword({ id: "test-sudo-1" });
    expect(released.password).toBe("unit-test-password-not-real");
  });

  test("empty secret fails verifySecret", () => {
    expect(verifySecret("")).toBe(false);
    expect(verifySecret("wrong")).toBe(false);
  });
});
