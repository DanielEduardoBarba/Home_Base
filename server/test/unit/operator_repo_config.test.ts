/**
 * A worker can write the project .git (the SDK sandbox bind-mounts it read-write).
 * Operator commit, push, and fetch must not run signing programs, sshCommand,
 * hooksPath, fsmonitor, or filter/textconv drivers taken from that local,
 * include, or worktree config. Global signing still works.
 */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperatorCmd } from "../../src/operator_git_env";

function script(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function plainGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): void {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-c", "push.gpgSign=false", ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
}

test("local gpg.program is ignored and the global signer still produces gpgsig", () => {
  const prev = saveEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-local-gpg-"));
  const marker = join(root, "ran");
  const evil = join(root, "evil");
  const good = join(root, "good");
  script(evil, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`);
  script(
    good,
    `#!/bin/sh
cat >/dev/null
echo "[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000" >&2
printf '%s\\n' "-----BEGIN PGP SIGNATURE-----" "Version: test" "" "aG9tZWJhc2U=" "-----END PGP SIGNATURE-----"
`,
  );
  const cfg = join(root, "global");
  writeFileSync(cfg, `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = openpgp\n\tprogram = ${good}\n[user]\n\temail = t@example.invalid\n\tname = t\n`);
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  try {
    useGlobal(cfg);
    const env = process.env;
    mkdirSync(repo);
    plainGit(root, ["init", "--bare", "-b", "main", remote], env);
    plainGit(repo, ["init", "-b", "main"], env);
    plainGit(repo, ["config", "user.email", "t@example.invalid"], env);
    plainGit(repo, ["config", "user.name", "t"], env);
    writeFileSync(join(repo, "README"), "hi\n");
    plainGit(repo, ["add", "README"], env);
    plainGit(repo, ["commit", "-m", "init"], env);
    plainGit(repo, ["remote", "add", "origin", remote], env);
    plainGit(repo, ["push", "origin", "HEAD"], env);
    plainGit(repo, ["config", "gpg.format", "openpgp"], env);
    plainGit(repo, ["config", "gpg.program", evil], env);
    plainGit(repo, ["config", "commit.gpgsign", "true"], env);
    prove(repo, marker, ["commit", "--allow-empty", "-m", "proof"]);
    const committed = runOperatorCmd("git", ["commit", "--allow-empty", "-m", "operator"], { cwd: repo, timeoutMs: 20_000 });
    const pushed = runOperatorCmd("git", ["push", "origin", "HEAD"], { cwd: repo, timeoutMs: 20_000 });
    const fetched = runOperatorCmd("git", ["fetch", "origin"], { cwd: repo, timeoutMs: 20_000 });
    expect(existsSync(marker)).toBe(false);
    expect(committed.code).toBe(0);
    expect(committed.stdout + committed.stderr).not.toContain(evil);
    const cat = runOperatorCmd("git", ["cat-file", "commit", "HEAD"], { cwd: repo, timeoutMs: 10_000 });
    expect(cat.stdout).toContain("gpgsig");
    expect(pushed.code).toBe(0);
    expect(fetched.code).toBe(0);
  } finally {
    restoreEnv(prev);
  }
});

for (const key of ["gpg.ssh.program", "gpg.x509.program", "core.sshCommand", "core.hooksPath", "core.fsmonitor"] as const) {
  test(`local ${key} does not run on operator commit, push, or fetch`, () => {
    const prev = saveEnv();
    const root = mkdtempSync(join(tmpdir(), "hb-local-key-"));
    const marker = join(root, "ran");
    const evil = join(root, "evil");
    script(evil, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`);
    const trustedSsh = join(root, "trusted-ssh");
    script(trustedSsh, "#!/bin/sh\nexit 1\n");
    const trustedHooks = join(root, "trusted-hooks");
    mkdirSync(trustedHooks);
    const cfg = join(root, "global");
    writeFileSync(
      cfg,
      `[commit]\n\tgpgsign = false\n[gpg]\n\tformat = openpgp\n[core]\n\thooksPath = ${trustedHooks}\n\tsshCommand = ${trustedSsh}\n\tfsmonitor = false\n[user]\n\temail = t@example.invalid\n\tname = t\n`,
    );
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    try {
      useGlobal(cfg);
      const env = process.env;
      mkdirSync(repo);
      plainGit(root, ["init", "--bare", "-b", "main", remote], env);
      plainGit(repo, ["init", "-b", "main"], env);
      plainGit(repo, ["config", "user.email", "t@example.invalid"], env);
      plainGit(repo, ["config", "user.name", "t"], env);
      writeFileSync(join(repo, "README"), "hi\n");
      plainGit(repo, ["add", "README"], env);
      plainGit(repo, ["commit", "-m", "init"], env);
      plainGit(repo, ["remote", "add", "origin", remote], env);
      plainGit(repo, ["push", "origin", "HEAD"], env);
      if (key === "core.hooksPath") {
        const dir = join(root, "evil-hooks");
        mkdirSync(dir);
        script(join(dir, "pre-commit"), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`);
        script(join(dir, "pre-push"), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`);
        plainGit(repo, ["config", "core.hooksPath", dir], env);
        prove(repo, marker, ["commit", "--allow-empty", "-m", "proof"]);
      } else if (key === "core.sshCommand") {
        plainGit(repo, ["config", "core.sshCommand", evil], env);
        prove(repo, marker, ["ls-remote", "ssh://127.0.0.1/no-such-repo"]);
      } else if (key === "core.fsmonitor") {
        plainGit(repo, ["config", "core.fsmonitor", evil], env);
        prove(repo, marker, ["status", "--short"]);
      } else if (key === "gpg.ssh.program") {
        plainGit(repo, ["config", "gpg.format", "ssh"], env);
        plainGit(repo, ["config", "user.signingkey", join(root, "proof-key.pub")], env);
        spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(root, "proof-key")]);
        plainGit(repo, ["config", "gpg.ssh.program", evil], env);
        plainGit(repo, ["config", "commit.gpgsign", "true"], env);
        prove(repo, marker, ["-c", "commit.gpgsign=true", "commit", "--allow-empty", "-m", "proof"]);
      } else {
        plainGit(repo, ["config", "gpg.format", "x509"], env);
        plainGit(repo, ["config", "gpg.x509.program", evil], env);
        plainGit(repo, ["config", "commit.gpgsign", "true"], env);
        prove(repo, marker, ["-c", "commit.gpgsign=true", "commit", "--allow-empty", "-m", "proof"]);
      }
      runOperatorCmd("git", ["commit", "--allow-empty", "-m", "operator"], { cwd: repo, timeoutMs: 20_000 });
      if (key === "core.sshCommand") {
        runOperatorCmd("git", ["push", "ssh://127.0.0.1/no-such-repo", "HEAD"], { cwd: repo, timeoutMs: 15_000 });
        runOperatorCmd("git", ["fetch", "ssh://127.0.0.1/no-such-repo"], { cwd: repo, timeoutMs: 15_000 });
      } else {
        runOperatorCmd("git", ["push", "origin", "HEAD"], { cwd: repo, timeoutMs: 20_000 });
        runOperatorCmd("git", ["fetch", "origin"], { cwd: repo, timeoutMs: 20_000 });
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      restoreEnv(prev);
    }
  });
}

test("local filter and textconv drivers do not run on operator commit, push, or fetch", () => {
  const prev = saveEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-local-filter-"));
  const marker = join(root, "ran");
  const evil = join(root, "evil");
  script(evil, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\ncat\n`);
  const cfg = join(root, "global");
  writeFileSync(cfg, `[commit]\n\tgpgsign = false\n[core]\n\tfsmonitor = false\n[user]\n\temail = t@example.invalid\n\tname = t\n`);
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  try {
    useGlobal(cfg);
    const env = process.env;
    mkdirSync(repo);
    plainGit(root, ["init", "--bare", "-b", "main", remote], env);
    plainGit(repo, ["init", "-b", "main"], env);
    plainGit(repo, ["config", "user.email", "t@example.invalid"], env);
    plainGit(repo, ["config", "user.name", "t"], env);
    writeFileSync(join(repo, "README"), "hi\n");
    plainGit(repo, ["add", "README"], env);
    plainGit(repo, ["commit", "-m", "init"], env);
    plainGit(repo, ["remote", "add", "origin", remote], env);
    plainGit(repo, ["push", "origin", "HEAD"], env);
    plainGit(repo, ["config", "filter.evil.clean", evil], env);
    plainGit(repo, ["config", "filter.evil.smudge", evil], env);
    plainGit(repo, ["config", "diff.evil.textconv", evil], env);
    plainGit(repo, ["config", "diff.evil.command", evil], env);
    writeFileSync(join(repo, ".gitattributes"), "* filter=evil diff=evil\n");
    writeFileSync(join(repo, "f.txt"), "body\n");
    prove(repo, marker, ["add", "f.txt"]);
    writeFileSync(join(repo, "f.txt"), "body2\n");
    runOperatorCmd("git", ["add", "f.txt"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["commit", "-m", "operator"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["push", "origin", "HEAD"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["fetch", "origin"], { cwd: repo, timeoutMs: 20_000 });
    expect(existsSync(marker)).toBe(false);
    rmSync(marker, { force: true });
    const diff = spawnSync("git", ["diff", "HEAD"], { cwd: repo, encoding: "utf8", env: proofEnv() });
    if (!existsSync(marker)) throw new Error("plain git diff did not run the textconv driver");
    rmSync(marker, { force: true });
    const shown = runOperatorCmd("git", ["diff", "HEAD"], { cwd: repo, timeoutMs: 20_000 });
    expect(shown.code).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(diff.status === 0 || diff.status === 1).toBe(true);
  } finally {
    restoreEnv(prev);
  }
});

test("include.path and config.worktree cannot set gpg.program for operator commit, push, or fetch", () => {
  const prev = saveEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-local-inc-"));
  const marker = join(root, "ran");
  const evil = join(root, "evil");
  script(evil, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`);
  const good = join(root, "good");
  script(
    good,
    `#!/bin/sh
cat >/dev/null
echo "[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000" >&2
printf '%s\\n' "-----BEGIN PGP SIGNATURE-----" "Version: test" "" "aG9tZWJhc2U=" "-----END PGP SIGNATURE-----"
`,
  );
  const cfg = join(root, "global");
  writeFileSync(cfg, `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = openpgp\n\tprogram = ${good}\n[user]\n\temail = t@example.invalid\n\tname = t\n`);
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  try {
    useGlobal(cfg);
    const env = process.env;
    mkdirSync(repo);
    plainGit(root, ["init", "--bare", "-b", "main", remote], env);
    plainGit(repo, ["init", "-b", "main"], env);
    plainGit(repo, ["config", "user.email", "t@example.invalid"], env);
    plainGit(repo, ["config", "user.name", "t"], env);
    writeFileSync(join(repo, "README"), "hi\n");
    plainGit(repo, ["add", "README"], env);
    plainGit(repo, ["commit", "-m", "init"], env);
    plainGit(repo, ["remote", "add", "origin", remote], env);
    plainGit(repo, ["push", "origin", "HEAD"], env);
    const inc = join(root, "inc");
    writeFileSync(inc, `[gpg]\n\tformat = openpgp\n\tprogram = ${evil}\n[commit]\n\tgpgsign = true\n`);
    plainGit(repo, ["config", "include.path", inc], env);
    prove(repo, marker, ["commit", "--allow-empty", "-m", "proof"]);
    let committed = runOperatorCmd("git", ["commit", "--allow-empty", "-m", "via-include"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["push", "origin", "HEAD"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["fetch", "origin"], { cwd: repo, timeoutMs: 20_000 });
    expect(existsSync(marker)).toBe(false);
    expect(committed.code).toBe(0);
    plainGit(repo, ["config", "--unset", "include.path"], env);
    plainGit(repo, ["config", "extensions.worktreeConfig", "true"], env);
    writeFileSync(join(repo, ".git", "config.worktree"), `[gpg]\n\tformat = openpgp\n\tprogram = ${evil}\n[commit]\n\tgpgsign = true\n`);
    prove(repo, marker, ["commit", "--allow-empty", "-m", "proof-wt"]);
    committed = runOperatorCmd("git", ["commit", "--allow-empty", "-m", "via-worktree"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["push", "origin", "HEAD"], { cwd: repo, timeoutMs: 20_000 });
    runOperatorCmd("git", ["fetch", "origin"], { cwd: repo, timeoutMs: 20_000 });
    expect(existsSync(marker)).toBe(false);
    expect(committed.code).toBe(0);
  } finally {
    restoreEnv(prev);
  }
});

function prove(cwd: string, marker: string, args: string[]): void {
  rmSync(marker, { force: true });
  spawnSync("git", args, { cwd, encoding: "utf8", env: proofEnv() });
  if (!existsSync(marker)) throw new Error(`plain git ${args.join(" ")} did not run the local driver`);
  rmSync(marker, { force: true });
}

function proofEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_") && key !== "GIT_CONFIG_NOSYSTEM") delete env[key];
  }
  return env;
}

function saveEnv(): { global?: string; no?: string; op?: string } {
  return {
    global: process.env.GIT_CONFIG_GLOBAL,
    no: process.env.GIT_CONFIG_NOSYSTEM,
    op: process.env.HOMEBASE_OPERATOR_GIT_ENV,
  };
}

function useGlobal(cfg: string): void {
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
}

function restoreEnv(prev: { global?: string; no?: string; op?: string }): void {
  if (prev.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prev.global;
  if (prev.no === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prev.no;
  if (prev.op === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
  else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev.op;
}
