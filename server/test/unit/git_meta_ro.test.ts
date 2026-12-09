/**
 * Worker sandboxes may commit, but they cannot rewrite git config, worktree
 * config, or hooks. .runtime/hook_secret is not mounted (tight sandboxes) or
 * is covered by the runtime tmpfs (chat child).
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { ensureAdminSecret } from "../../src/internal_secrets";
import {
  probeSandbox,
  runIsolatedBash,
  runProjectCommandSync,
  runWorkerCommandSync,
  runWorkerProcessSync,
} from "../../src/recursive/guard";
import { vaultHidingArgv } from "../../src/vault_hide";
import { makeFixture } from "./_recursive_fixture";

const live = probeSandbox().ok ? test : test.skip;

live("git metadata writes are EROFS and hook_secret is unreadable", async () => {
  ensureAdminSecret();
  const secret = join(RUNTIME_DIR, "hook_secret");
  const fx = makeFixture();
  try {
    const wt = join(fx.repo, ".git", "worktrees", "wt");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "config"), "[core]\n");
    const cmd = [
      `mark() { if printf x >> "$1" 2>/dev/null; then echo "$2:WROTE"; else echo "$2:EROFS"; fi; }`,
      `mark .git/config config`,
      `mark .git/config.worktree worktree-config`,
      `mark .git/worktrees/wt/config worktree`,
      `mark .git/hooks/pwn hooks`,
      `mark .git/info/attributes info-attributes`,
      `mark .git/modules/evil/config modules-config`,
      `mark .git/modules/evil/hooks/pwn modules-hooks`,
      `if [ -r ${JSON.stringify(secret)} ]; then echo SECRET:READABLE; else echo SECRET:UNREADABLE; fi`,
    ].join("\n");
    const runs = [
      runWorkerProcessSync(["/bin/sh", "-c", cmd], { cwd: fx.repo, timeoutMs: 20_000 }),
      runProjectCommandSync({ cwd: fx.repo, command: cmd, network: true, readOnlyGit: false, timeoutMs: 20_000 }),
      runWorkerCommandSync(["/bin/sh", "-c", cmd], { cwd: fx.repo, timeoutMs: 20_000 }),
      await runIsolatedBash({ command: cmd, cwd: fx.repo, timeoutMs: 15_000 }),
    ];
    for (const ran of runs) {
      expect(ran.sandboxUnavailable).toBeUndefined();
      expect(ran.output).toContain("Read-only file system");
      expect(ran.output).toContain("config:EROFS");
      expect(ran.output).toContain("worktree-config:EROFS");
      expect(ran.output).toContain("worktree:EROFS");
      expect(ran.output).toContain("hooks:EROFS");
      expect(ran.output).toContain("info-attributes:EROFS");
      expect(ran.output).toContain("modules-config:EROFS");
      expect(ran.output).toContain("modules-hooks:EROFS");
      expect(ran.output).toContain("SECRET:UNREADABLE");
      expect(ran.output).not.toContain("SECRET:READABLE");
    }
    const chatCmd = `if [ -r ${JSON.stringify(secret)} ]; then echo SECRET:READABLE; else echo SECRET:UNREADABLE; fi`;
    const argv = vaultHidingArgv(["/bin/sh", "-c", chatCmd]);
    const chat = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
    expect(`${chat.stdout}\n${chat.stderr}`).toContain("SECRET:UNREADABLE");
  } finally {
    fx.cleanup();
  }
});
