/**
 * Home Base keeps the user's commit.gpgsign setting. A signer that does not
 * finish is killed after about 10s and the error says so. A signer that
 * succeeds leaves a gpgsig on the commit. core.fsmonitor stays off.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runOperatorCmd } from "../../src/operator_git_env";

function withSigningConfig(signerBody: string, run: (repo: string, setup: (cwd: string, args: string[]) => void) => void): void {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-sign-"));
  const signer = join(root, "sign");
  writeFileSync(signer, signerBody, { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`);
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  const setup = (cwd: string, args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(root, ["init", "--bare", "-b", "main", remote]);
    setup(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(repo, ["add", "README"]);
    setup(repo, ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-m", "init"]);
    setup(repo, ["remote", "add", "origin", remote]);
    run(repo, setup);
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}

test("a hanging signer is killed and the error says commit signing timed out", () => {
  withSigningConfig("#!/bin/sh\nsleep 30\nexit 1\n", (repo, setup) => {
    writeFileSync(join(repo, "more.txt"), "x\n");
    setup(repo, ["add", "more.txt"]);
    const started = Date.now();
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-m", "homebase"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(14_000);
    expect(`${committed.stderr}\n${committed.stdout}`).toContain("commit signing timed out");
    expect(committed.code).not.toBe(0);

    const hook = join(repo, ".git", "hooks", "pre-push");
    writeFileSync(
      hook,
      "#!/bin/sh\ngit -c user.email=t@example.invalid -c user.name=t commit -m from-hook\n",
      { mode: 0o755 },
    );
    chmodSync(hook, 0o755);
    const pushedAt = Date.now();
    const pushed = runOperatorCmd("git", ["push", "-u", "origin", "HEAD"], { cwd: repo, timeoutMs: 60_000 });
    expect(Date.now() - pushedAt).toBeLessThan(14_000);
    expect(`${pushed.stderr}\n${pushed.stdout}`).toContain("commit signing timed out");
    expect(pushed.code).not.toBe(0);
  });
}, 30_000);

test("a signer that succeeds produces a commit with gpgsig", () => {
  const signer = `#!/bin/sh
cat >/dev/null
echo "[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000" >&2
printf '%s\\n' "-----BEGIN PGP SIGNATURE-----" "Version: test" "" "aG9tZWJhc2U=" "-----END PGP SIGNATURE-----"
`;
  withSigningConfig(signer, (repo, setup) => {
    writeFileSync(join(repo, "signed.txt"), "y\n");
    setup(repo, ["add", "signed.txt"]);
    const started = Date.now();
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-m", "signed"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(committed.code).toBe(0);
    const cat = runOperatorCmd("git", ["cat-file", "commit", "HEAD"], { cwd: repo, timeoutMs: 10_000 });
    expect(cat.code).toBe(0);
    expect(cat.stdout).toContain("gpgsig");
    expect(cat.stdout).toContain("BEGIN PGP SIGNATURE");
  });
});
