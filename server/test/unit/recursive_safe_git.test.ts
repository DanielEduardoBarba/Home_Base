/**
 * Reviewer git/cat/ls outside bwrap, and the holdout seal reads, must not
 * run a repo-local fsmonitor, pager, hook, filter, textconv, or external diff.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitCheckoutSeal } from "../../src/recursive/holdout";
import { runGuardedReview } from "../../src/recursive/guard";
import { makeFixture } from "./_recursive_fixture";

test("poisoned git config does not run during reviewer reads or the seal", async () => {
  const fx = makeFixture();
  try {
    const marker = join(fx.root, "driver-ran");
    const cmd = join(fx.root, "driver");
    writeFileSync(cmd, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
    chmodSync(cmd, 0o755);
    const git = (args: string[]) => {
      const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
        cwd: fx.repo,
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
    };
    git(["config", "core.fsmonitor", cmd]);
    git(["config", "core.pager", cmd]);
    git(["config", "core.hooksPath", fx.root]);
    writeFileSync(join(fx.root, "pre-commit"), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
    chmodSync(join(fx.root, "pre-commit"), 0o755);
    git(["config", "filter.evil.clean", cmd]);
    git(["config", "filter.evil.smudge", cmd]);
    git(["config", "diff.evil.textconv", cmd]);
    git(["config", "diff.evil.command", cmd]);
    git(["config", "diff.external", cmd]);
    writeFileSync(join(fx.repo, ".gitattributes"), "* diff=evil filter=evil\n");
    const res = await runGuardedReview({
      repoCwd: fx.repo,
      prompt: "p",
      model: "m",
      workRoot: fx.workRoot,
      reviewerAgent: async (rc) => {
        for (const line of ["git status --short", "git diff", "git log -1 --oneline", "cat src/a.ts", "ls src"]) {
          await rc.tools.runCommand(line);
        }
        return { text: "" };
      },
    });
    expect(res.ok).toBe(true);
    gitCheckoutSeal(fx.repo);
    expect(existsSync(marker)).toBe(false);
  } finally {
    fx.cleanup();
  }
});
