/**
 * roles_real in-process Agent.create must refuse with BOT_HOOK_REFUSED when the
 * trusted git is unavailable — the same refusal as the worker/bot path. It must
 * not start the SDK agent.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setSystemGitForTests } from "../../src/trusted_git";
import { runOneShotAgent } from "../../src/recursive/roles_real";

afterEach(() => {
  _setSystemGitForTests(null);
});

describe("roles_real refuses without trusted git", () => {
  test("runOneShotAgent throws BOT_HOOK_REFUSED and never starts Agent.create", async () => {
    _setSystemGitForTests("");
    const cwd = mkdtempSync(join(tmpdir(), "hb-roles-"));
    let err: unknown;
    try {
      await runOneShotAgent({ cwd, model: "m", mode: "plan", prompt: "hi" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("BotHookError");
    expect((err as Error).message).toMatch(/^BOT_HOOK_REFUSED:/);
    expect((err as Error).message).toMatch(/trusted git is not available/);
  });

  test("the in-process path throws BotHookError before Agent.create when harden reports a problem", () => {
    const src = readFileSync(new URL("../../src/recursive/roles_real.ts", import.meta.url).pathname, "utf8");
    const create = src.indexOf("agent = await Agent.create(");
    const throwAt = src.indexOf("throw new BotHookError");
    const harden = src.indexOf("hardenProcessEnvForSdk()");
    expect(harden).toBeGreaterThan(-1);
    expect(throwAt).toBeGreaterThan(harden);
    expect(create).toBeGreaterThan(throwAt);
    expect(src).toContain("if (hardened.problem)");
  });
});
