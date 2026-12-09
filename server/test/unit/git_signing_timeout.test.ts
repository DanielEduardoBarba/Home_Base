/**
 * Signing stays the user's choice. A signer that hangs is killed after about
 * 10s. Commit and push themselves are not capped at 10s: a pre-push hook that
 * sleeps 15s still finishes. A signer that succeeds leaves a gpgsig.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runOperatorCmd } from "../../src/operator_git_env";
import { PROJECTS_PATH } from "../../src/config";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";

function signingEnv(cfg: string | undefined): void {
  if (cfg) {
    process.env.GIT_CONFIG_GLOBAL = cfg;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  }
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
}

test("a pre-push hook that sleeps 15s still lets the push succeed", () => {
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-hook-"));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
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
    setup(repo, ["config", "user.email", "t@example.invalid"]);
    setup(repo, ["config", "user.name", "t"]);
    setup(repo, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(repo, ["add", "README"]);
    setup(repo, ["commit", "-m", "init"]);
    setup(repo, ["remote", "add", "origin", remote]);
    const hook = join(repo, ".git", "hooks", "pre-push");
    writeFileSync(hook, "#!/bin/sh\nsleep 15\n", { mode: 0o755 });
    chmodSync(hook, 0o755);
    const started = Date.now();
    const pushed = runOperatorCmd("git", ["push", "-u", "origin", "HEAD"], { cwd: repo, timeoutMs: 60_000 });
    const elapsed = Date.now() - started;
    expect(pushed.code).toBe(0);
    expect(elapsed).toBeGreaterThan(14_000);
    expect(elapsed).toBeLessThan(40_000);
    expect(`${pushed.stderr}\n${pushed.stdout}`).not.toContain("commit signing timed out");
  } finally {
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}, 45_000);

test("a hanging signer fails the commit in about 10s with commit signing timed out", () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-hang-"));
  const signer = join(root, "sign");
  writeFileSync(signer, "#!/bin/sh\nsleep 30\nexit 1\n", { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`);
  const repo = join(root, "repo");
  mkdirSync(repo);
  signingEnv(cfg);
  const setup = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(["init", "-b", "main"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(["add", "README"]);
    const started = Date.now();
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-m", "homebase"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(8_000);
    expect(elapsed).toBeLessThan(14_000);
    expect(committed.code).not.toBe(0);
    expect(`${committed.stderr}\n${committed.stdout}`).toContain("commit signing timed out");
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}, 20_000);

test("a signer that succeeds produces a commit with gpgsig", () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-oksign-"));
  const signer = join(root, "sign");
  writeFileSync(
    signer,
    `#!/bin/sh
cat >/dev/null
echo "[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000" >&2
printf '%s\\n' "-----BEGIN PGP SIGNATURE-----" "Version: test" "" "aG9tZWJhc2U=" "-----END PGP SIGNATURE-----"
`,
    { mode: 0o755 },
  );
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`);
  const repo = join(root, "repo");
  mkdirSync(repo);
  signingEnv(cfg);
  const setup = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(["init", "-b", "main"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(["add", "README"]);
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-m", "signed"],
      { cwd: repo, timeoutMs: 30_000 },
    );
    expect(committed.code).toBe(0);
    const cat = runOperatorCmd("git", ["cat-file", "commit", "HEAD"], { cwd: repo, timeoutMs: 10_000 });
    expect(cat.code).toBe(0);
    expect(cat.stdout).toContain("gpgsig");
    expect(cat.stdout).toContain("BEGIN PGP SIGNATURE");
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
});

test("a hanging x509 signer fails the commit in about 10s with commit signing timed out", () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-x509-"));
  const signer = join(root, "gpgsm");
  writeFileSync(signer, "#!/bin/sh\nsleep 30\nexit 1\n", { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(
    cfg,
    `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = x509\n[gpg "x509"]\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`,
  );
  const repo = join(root, "repo");
  mkdirSync(repo);
  signingEnv(cfg);
  const setup = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(["init", "-b", "main"]);
    const started = Date.now();
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "--allow-empty", "-m", "x509"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(8_000);
    expect(elapsed).toBeLessThan(14_000);
    expect(committed.code).not.toBe(0);
    expect(`${committed.stderr}\n${committed.stdout}`).toContain("commit signing timed out");
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}, 20_000);

test("a hanging push.gpgSign signer fails the push in about 10s with commit signing timed out", () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-pushsign-"));
  const signer = join(root, "sign");
  writeFileSync(signer, "#!/bin/sh\nsleep 30\nexit 1\n", { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(
    cfg,
    `[commit]\n\tgpgsign = false\n[push]\n\tgpgSign = true\n[gpg]\n\tformat = openpgp\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`,
  );
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  mkdirSync(repo);
  signingEnv(cfg);
  const setup = (cwd: string, args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", "-c", "push.gpgSign=false", ...args], {
      cwd,
      encoding: "utf8",
      env: process.env,
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(root, ["init", "--bare", "-b", "main", remote]);
    setup(remote, ["config", "receive.certNonceSeed", "homebase-test-nonce"]);
    setup(repo, ["init", "-b", "main"]);
    setup(repo, ["config", "user.email", "t@example.invalid"]);
    setup(repo, ["config", "user.name", "t"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(repo, ["add", "README"]);
    setup(repo, ["commit", "-m", "init"]);
    setup(repo, ["remote", "add", "origin", remote]);
    const started = Date.now();
    const pushed = runOperatorCmd("git", ["push", "-u", "origin", "HEAD"], { cwd: repo, timeoutMs: 60_000 });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(8_000);
    expect(elapsed).toBeLessThan(14_000);
    expect(pushed.code).not.toBe(0);
    expect(`${pushed.stderr}\n${pushed.stdout}`).toContain("commit signing timed out");
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}, 20_000);

test("git tag -s with a hanging signer fails and leaves no tag", () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-tag-"));
  const signer = join(root, "sign");
  writeFileSync(signer, "#!/bin/sh\nsleep 30\nexit 1\n", { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(
    cfg,
    `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = openpgp\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`,
  );
  const repo = join(root, "repo");
  mkdirSync(repo);
  signingEnv(cfg);
  const setup = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(["init", "-b", "main"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(["add", "README"]);
    setup(["commit", "-m", "init"]);
    const started = Date.now();
    const tagged = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "tag", "-s", "-m", "signed", "v1"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(8_000);
    expect(elapsed).toBeLessThan(14_000);
    expect(tagged.code).not.toBe(0);
    expect(`${tagged.stderr}\n${tagged.stdout}`).toContain("commit signing timed out");
    const ref = spawnSync("git", ["rev-parse", "refs/tags/v1"], { cwd: repo, encoding: "utf8" });
    expect(ref.status).not.toBe(0);
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}, 20_000);

test("GUI commit with a hanging x509 signer returns 400 commit signing timed out", async () => {
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNo = process.env.GIT_CONFIG_NOSYSTEM;
  const prevOp = process.env.HOMEBASE_OPERATOR_GIT_ENV;
  const root = mkdtempSync(join(tmpdir(), "hb-gui-x509-"));
  const signer = join(root, "gpgsm");
  writeFileSync(signer, "#!/bin/sh\nsleep 30\nexit 1\n", { mode: 0o755 });
  chmodSync(signer, 0o755);
  const cfg = join(root, "gitconfig");
  writeFileSync(
    cfg,
    `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = x509\n[gpg "x509"]\n\tprogram = ${signer}\n[user]\n\temail = t@example.invalid\n\tname = t\n`,
  );
  const repo = join(root, "repo");
  mkdirSync(repo);
  signingEnv(cfg);
  const setup = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: process.env,
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || "git failed");
  };
  try {
    setup(["init", "-b", "main"]);
    writeFileSync(join(repo, "README"), "hi\n");
    setup(["add", "README"]);
    setup(["commit", "-m", "init"]);
    writeFileSync(join(repo, "more.txt"), "x\n");
    writeFileSync(
      PROJECTS_PATH,
      JSON.stringify({ projects: [{ id: "gui-x509", name: "gui", path: repo, ports: [], actions: [] }] }) + "\n",
    );
    if (!passwordIsSet()) bootstrapPassword("GuiX509-test-pass-1!");
    const session = await issueJwt({ kind: "session" });
    const started = Date.now();
    const res = await app.request("http://127.0.0.1/api/projects/gui-x509/git", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ action: "commit", message: "signed", stageAll: true }),
    });
    const elapsed = Date.now() - started;
    const body = (await res.json()) as { detail?: string };
    expect(res.status).toBe(400);
    expect(body.detail).toBe("commit signing timed out");
    expect(elapsed).toBeGreaterThan(8_000);
    expect(elapsed).toBeLessThan(14_000);
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNo === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNo;
    if (prevOp === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
    else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevOp;
  }
}, 20_000);
