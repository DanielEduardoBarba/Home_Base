/**
 * Reviewer git (guard.ts runCommand and the review-copy helper) and the
 * holdout seal must ignore drivers that arrive through include.path,
 * includeIf.gitdir, or config.worktree.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReviewWorktree, runGuardedReview } from "../../src/recursive/guard";
import { gitCheckoutSeal } from "../../src/recursive/holdout";
import { makeFixture } from "./_recursive_fixture";

function plant(fx: ReturnType<typeof makeFixture>, source: "include" | "includeIf" | "worktree"): string {
  const marker = join(fx.root, `driver-ran-${source}`);
  const cmd = join(fx.root, `driver-${source}`);
  writeFileSync(cmd, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
  chmodSync(cmd, 0o755);
  const inc = join(fx.root, `inc-${source}`);
  writeFileSync(
    inc,
    [
      `[core]`,
      `\tfsmonitor = ${cmd}`,
      `\tpager = ${cmd}`,
      `\thooksPath = ${fx.root}`,
      `\tsshCommand = ${cmd}`,
      `[diff]`,
      `\texternal = ${cmd}`,
      `[filter "evil"]`,
      `\tclean = ${cmd}`,
      `\tsmudge = ${cmd}`,
      `[diff "evil"]`,
      `\ttextconv = ${cmd}`,
      `\tcommand = ${cmd}`,
      ``,
    ].join("\n"),
  );
  writeFileSync(join(fx.root, "pre-commit"), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  chmodSync(join(fx.root, "pre-commit"), 0o755);
  writeFileSync(join(fx.repo, ".gitattributes"), "* diff=evil filter=evil\n");
  const git = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: fx.repo,
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
  };
  if (source === "include") {
    git(["config", "include.path", inc]);
  } else if (source === "includeIf") {
    git(["config", `includeIf.gitdir:${fx.repo}/.git.path`, inc]);
  } else {
    git(["config", "extensions.worktreeConfig", "true"]);
    writeFileSync(join(fx.repo, ".git", "config.worktree"), readFileSync(inc, "utf8"));
  }
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) {
    if (key.startsWith("GIT_CONFIG_")) delete clean[key];
  }
  // Poisoned core.fsmonitor speaks a long-lived protocol; plain `git status`
  // starts the driver then waits forever. Bound it and reap leftovers.
  const raw = spawnSync("git", ["status", "--short"], {
    cwd: fx.repo,
    encoding: "utf8",
    env: clean,
    timeout: 3_000,
    killSignal: "SIGKILL",
  });
  if (raw.pid) {
    try {
      process.kill(-raw.pid, "SIGKILL");
    } catch {
      try {
        process.kill(raw.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  // Reap any driver still attached to this fixture path.
  spawnSync("pkill", ["-9", "-f", cmd], { encoding: "utf8", timeout: 2_000 });
  if (raw.status !== 0 && !existsSync(marker) && !raw.error) {
    throw new Error(raw.stderr || "poison did not load");
  }
  if (!existsSync(marker)) throw new Error(`${source} config did not run the driver under plain git`);
  rmSync(marker, { force: true });
  return marker;
}

async function exerciseAllThree(fx: ReturnType<typeof makeFixture>): Promise<void> {
  const copy = createReviewWorktree(fx.repo, { workRoot: fx.workRoot, label: "safe" });
  copy.cleanup();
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
}

test("repo gpg.program and log.showSignature do not run at the reviewer, review-copy, or seal git", async () => {
  const fx = makeFixture();
  const marker = join(fx.root, "sig-ran");
  const cmd = join(fx.root, "sig-driver");
  const good = join(fx.root, "good-sign");
  try {
    writeFileSync(cmd, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
    chmodSync(cmd, 0o755);
    writeFileSync(
      good,
      `#!/bin/sh
cat >/dev/null
echo "[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000" >&2
printf '%s\\n' "-----BEGIN PGP SIGNATURE-----" "Version: test" "" "aG9tZWJhc2U=" "-----END PGP SIGNATURE-----"
`,
      { mode: 0o755 },
    );
    chmodSync(good, 0o755);
    const signed = spawnSync(
      "git",
      ["-c", "commit.gpgsign=true", "-c", "gpg.format=openpgp", "-c", `gpg.program=${good}`, "commit", "--allow-empty", "-m", "signed"],
      {
        cwd: fx.repo,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        },
      },
    );
    if (signed.status !== 0) throw new Error(signed.stderr || signed.stdout || "sign failed");
    const local = spawnSync("git", ["config", "gpg.program", cmd], { cwd: fx.repo, encoding: "utf8" });
    if (local.status !== 0) throw new Error(local.stderr || "config");
    spawnSync("git", ["config", "gpg.ssh.program", cmd], { cwd: fx.repo });
    spawnSync("git", ["config", "log.showSignature", "true"], { cwd: fx.repo });
    const proofEnv: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
    for (const key of Object.keys(proofEnv)) {
      if (key.startsWith("GIT_CONFIG_") && key !== "GIT_CONFIG_NOSYSTEM") delete proofEnv[key];
    }
    const empty = join(fx.root, "empty.gitconfig");
    writeFileSync(empty, "");
    proofEnv.GIT_CONFIG_GLOBAL = empty;
    rmSync(marker, { force: true });
    const proof = spawnSync("git", ["log", "--show-signature", "-1"], {
      cwd: fx.repo,
      encoding: "utf8",
      env: proofEnv,
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    if (proof.pid) {
      try {
        process.kill(-proof.pid, "SIGKILL");
      } catch {
        try {
          process.kill(proof.pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
    spawnSync("pkill", ["-9", "-f", cmd], { encoding: "utf8", timeout: 2_000 });
    if (!existsSync(marker)) throw new Error("plain git log --show-signature did not run gpg.program");
    rmSync(marker, { force: true });
    await exerciseAllThree(fx);
    expect(existsSync(marker)).toBe(false);
  } finally {
    fx.cleanup();
  }
});

for (const source of ["include", "includeIf", "worktree"] as const) {
  test(`poisoned git config via ${source} does not run at the reviewer, review-copy, or seal git`, async () => {
    const fx = makeFixture();
    try {
      const marker = plant(fx, source);
      await exerciseAllThree(fx);
      expect(existsSync(marker)).toBe(false);
    } finally {
      fx.cleanup();
    }
  });
}
