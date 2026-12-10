/**
 * git 2.43 sign_buffer_ssh returns a positive status. build_tag_object only
 * treats a negative do_sign as failure, so `git tag -s` with gpg.format=ssh
 * exits 0 and leaves an unsigned annotated tag. The openpgp hanging test
 * used -m and format=openpgp, where sign_buffer_gpg returns -1, so git
 * exited 128 and wrote nothing. QA's host config is gpg.format=ssh.
 */
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runOperatorCmd } from "../../src/operator_git_env";
import { safeGitArgv, safeGitEnv } from "../../src/recursive/safe_git";
import { PROJECTS_PATH } from "../../src/config";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";

type Format = "openpgp" | "x509" | "ssh";

function signingEnv(cfg: string): void {
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
}

function restoreEnv(prev: { global: string | undefined; no: string | undefined; op: string | undefined; editor: string | undefined }): void {
  if (prev.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = prev.global;
  if (prev.no === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = prev.no;
  if (prev.op === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
  else process.env.HOMEBASE_OPERATOR_GIT_ENV = prev.op;
  if (prev.editor === undefined) delete process.env.GIT_EDITOR;
  else process.env.GIT_EDITOR = prev.editor;
}

function captureEnv() {
  return {
    global: process.env.GIT_CONFIG_GLOBAL,
    no: process.env.GIT_CONFIG_NOSYSTEM,
    op: process.env.HOMEBASE_OPERATOR_GIT_ENV,
    editor: process.env.GIT_EDITOR,
  };
}

function writeSigner(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
}

function configText(format: Format, signer: string, mode: "tag" | "commit" | "push", keyPath: string): string {
  const gpg =
    format === "openpgp"
      ? `[gpg]\n\tformat = openpgp\n\tprogram = ${signer}\n`
      : format === "x509"
        ? `[gpg]\n\tformat = x509\n[gpg "x509"]\n\tprogram = ${signer}\n`
        : `[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tprogram = ${signer}\n`;
  const sign =
    mode === "commit"
      ? `[commit]\n\tgpgsign = true\n`
      : mode === "push"
        ? `[commit]\n\tgpgsign = false\n[push]\n\tgpgSign = true\n`
        : `[commit]\n\tgpgsign = false\n`;
  return `${sign}${gpg}[user]\n\temail = t@example.invalid\n\tname = t\n\tsigningkey = ${keyPath}\n`;
}

function initRepo(repo: string): void {
  mkdirSync(repo);
  const git = (args: string[]) => {
    const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
      cwd: repo,
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout || args.join(" "));
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "t@example.invalid"]);
  git(["config", "user.name", "t"]);
  writeFileSync(join(repo, "README"), "hi\n");
  git(["add", "README"]);
  git(["commit", "-m", "init"]);
  git(["tag", "-a", "-m", "keep", "keep-me"]);
}

function refExists(repo: string, ref: string): boolean {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: repo, encoding: "utf8" });
  return r.status === 0;
}

function editor(root: string): string {
  const path = join(root, "editor.sh");
  writeFileSync(path, "#!/bin/sh\nprintf '\\nqa message\\n' >> \"$1\"\n", { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

for (const format of ["openpgp", "x509", "ssh"] as const) {
  test(`operator git tag -s qa-tag hanging ${format} is non-zero and leaves no tag`, () => {
    const prev = captureEnv();
    const root = mkdtempSync(join(tmpdir(), "hb-qatag-"));
    const signer = join(root, "sign");
    writeSigner(signer, "#!/bin/sh\nsleep 30\nexit 1\n");
    const cfg = join(root, "gitconfig");
    writeFileSync(cfg, configText(format, signer, "tag", join(root, "missing-key")));
    const repo = join(root, "repo");
    signingEnv(cfg);
    process.env.GIT_EDITOR = editor(root);
    try {
      initRepo(repo);
      const started = Date.now();
      const tagged = runOperatorCmd(
        "git",
        ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "tag", "-s", "qa-tag"],
        { cwd: repo, timeoutMs: 60_000 },
      );
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThan(8_000);
      expect(elapsed).toBeLessThan(16_000);
      expect(tagged.code).not.toBe(0);
      const blob = `${tagged.stderr}\n${tagged.stdout}`;
      expect(blob.includes("commit signing timed out") || blob.includes("tag signing failed")).toBe(true);
      expect(refExists(repo, "refs/tags/qa-tag")).toBe(false);
      expect(refExists(repo, "refs/tags/keep-me")).toBe(true);
    } finally {
      restoreEnv(prev);
    }
  }, 20_000);
}

test("ssh signer exit 1 on git tag -s qa-tag is non-zero and leaves no tag", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-sshfast-"));
  const signer = join(root, "sign");
  writeSigner(signer, "#!/bin/sh\necho 'commit signing timed out' >&2\nexit 1\n");
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, configText("ssh", signer, "tag", join(root, "missing-key")));
  const repo = join(root, "repo");
  signingEnv(cfg);
  process.env.GIT_EDITOR = editor(root);
  try {
    initRepo(repo);
    const tagged = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "tag", "-s", "qa-tag"],
      { cwd: repo, timeoutMs: 20_000 },
    );
    expect(tagged.code).not.toBe(0);
    expect(`${tagged.stderr}\n${tagged.stdout}`).toContain("tag signing failed");
    expect(refExists(repo, "refs/tags/qa-tag")).toBe(false);
    expect(refExists(repo, "refs/tags/keep-me")).toBe(true);
  } finally {
    restoreEnv(prev);
  }
});

test("openpgp SIG_CREATED with an empty signature is rolled back for the tag and the commit", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-empty-sig-"));
  const signer = join(root, "sign");
  writeSigner(
    signer,
    "#!/bin/sh\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000' >&2\nexit 0\n",
  );
  const repo = join(root, "repo");
  try {
    initRepo(repo);
    const headBefore = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    const cfg = join(root, "gitconfig");
    writeFileSync(cfg, configText("openpgp", signer, "tag", join(root, "missing-key")));
    signingEnv(cfg);
    const tagged = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "tag", "-s", "-m", "signed", "qa-tag"],
      { cwd: repo, timeoutMs: 20_000 },
    );
    expect(tagged.code).not.toBe(0);
    expect(refExists(repo, "refs/tags/qa-tag")).toBe(false);
    writeFileSync(cfg, configText("openpgp", signer, "commit", join(root, "missing-key")));
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "--allow-empty", "-m", "empty-sig"],
      { cwd: repo, timeoutMs: 20_000 },
    );
    expect(committed.code).not.toBe(0);
    const headAfter = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    expect(headAfter).toBe(headBefore);
    expect(refExists(repo, "refs/tags/keep-me")).toBe(true);
  } finally {
    restoreEnv(prev);
  }
});

test("operator commit hanging ssh is non-zero and does not move HEAD", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-cmt-ssh-"));
  const signer = join(root, "sign");
  writeSigner(signer, "#!/bin/sh\nsleep 30\nexit 1\n");
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, configText("ssh", signer, "commit", join(root, "missing-key")));
  const repo = join(root, "repo");
  signingEnv(cfg);
  try {
    initRepo(repo);
    const headBefore = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    const started = Date.now();
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "--allow-empty", "-m", "ssh"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    expect(Date.now() - started).toBeGreaterThan(8_000);
    expect(committed.code).not.toBe(0);
    expect(`${committed.stderr}\n${committed.stdout}`).toContain("commit signing timed out");
    const headAfter = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    expect(headAfter).toBe(headBefore);
  } finally {
    restoreEnv(prev);
  }
}, 20_000);

for (const format of ["x509", "ssh"] as const) {
  test(`operator push hanging ${format} is non-zero and does not update the remote`, () => {
    const prev = captureEnv();
    const root = mkdtempSync(join(tmpdir(), "hb-push-hang-"));
    const signer = join(root, "sign");
    writeSigner(signer, "#!/bin/sh\nsleep 30\nexit 1\n");
    const key = join(root, "id_ed25519");
    spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", key]);
    const cfg = join(root, "gitconfig");
    writeFileSync(cfg, configText(format, signer, "push", key));
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    signingEnv(cfg);
    try {
      initRepo(repo);
      spawnSync("git", ["init", "--bare", "-b", "main", remote], { encoding: "utf8" });
      spawnSync("git", ["-C", remote, "config", "receive.certNonceSeed", "homebase-test-nonce"]);
      spawnSync("git", ["-C", repo, "remote", "add", "origin", remote]);
      const started = Date.now();
      const pushed = runOperatorCmd(
        "git",
        ["push", "origin", "refs/heads/main:refs/heads/main"],
        { cwd: repo, timeoutMs: 60_000 },
      );
      expect(Date.now() - started).toBeGreaterThan(8_000);
      expect(pushed.code).not.toBe(0);
      expect(`${pushed.stderr}\n${pushed.stdout}`).toContain("commit signing timed out");
      expect(refExists(remote, "refs/heads/main")).toBe(false);
    } finally {
      restoreEnv(prev);
    }
  }, 20_000);
}

for (const format of ["openpgp", "ssh"] as const) {
  test(`GUI commit hanging ${format} returns 400 commit signing timed out`, async () => {
    const prev = captureEnv();
    const root = mkdtempSync(join(tmpdir(), "hb-gui-hang-"));
    const signer = join(root, "sign");
    writeSigner(signer, "#!/bin/sh\nsleep 30\nexit 1\n");
    const cfg = join(root, "gitconfig");
    writeFileSync(cfg, configText(format, signer, "commit", join(root, "missing-key")));
    const repo = join(root, "repo");
    const id = `gui-sign-${format}`;
    signingEnv(cfg);
    try {
      initRepo(repo);
      writeFileSync(join(repo, "more.txt"), "x\n");
      writeFileSync(
        PROJECTS_PATH,
        JSON.stringify({ projects: [{ id, name: id, path: repo, ports: [], actions: [] }] }) + "\n",
      );
      if (!passwordIsSet()) bootstrapPassword(`GuiSign-${format}-pass-1!`);
      const session = await issueJwt({ kind: "session" });
      const started = Date.now();
      const res = await app.request(`http://127.0.0.1/api/projects/${id}/git`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ action: "commit", message: "signed", stageAll: true }),
      });
      const body = (await res.json()) as { detail?: string };
      expect(res.status).toBe(400);
      expect(body.detail).toBe("commit signing timed out");
      expect(Date.now() - started).toBeGreaterThan(8_000);
    } finally {
      restoreEnv(prev);
    }
  }, 20_000);
}

for (const format of ["openpgp", "x509", "ssh"] as const) {
  test(`safe git tag -s ${format} does not run the repo signer or leave a tag`, () => {
    const prev = captureEnv();
    const root = mkdtempSync(join(tmpdir(), "hb-safe-tag-"));
    const signer = join(root, "sign");
    writeSigner(signer, "#!/bin/sh\necho RAN > " + join(root, "ran") + "\nsleep 30\n");
    const repo = join(root, "repo");
    signingEnv(join(root, "empty"));
    writeFileSync(join(root, "empty"), "");
    try {
      initRepo(repo);
      const git = (args: string[]) =>
        spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.fsmonitor=false", ...args], {
          cwd: repo,
          encoding: "utf8",
        });
      if (format === "openpgp") git(["config", "gpg.program", signer]);
      if (format === "x509") {
        git(["config", "gpg.format", "x509"]);
        git(["config", "gpg.x509.program", signer]);
      }
      if (format === "ssh") {
        git(["config", "gpg.format", "ssh"]);
        git(["config", "gpg.ssh.program", signer]);
        git(["config", "user.signingkey", join(root, "missing-key")]);
      }
      const argv = safeGitArgv(["git", "tag", "-s", "-m", "m", "qa-tag"], repo);
      const started = Date.now();
      const tagged = runOperatorCmd("git", argv.slice(1), {
        cwd: repo,
        timeoutMs: 20_000,
        extraEnv: safeGitEnv(),
      });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(tagged.code).not.toBe(0);
      expect(refExists(repo, "refs/tags/qa-tag")).toBe(false);
      expect(refExists(repo, "refs/tags/keep-me")).toBe(true);
    } finally {
      restoreEnv(prev);
    }
  });
}

function lsRemoteText(remote: string): string {
  const r = spawnSync("git", ["ls-remote", remote], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || "ls-remote");
  return r.stdout;
}

test("failing signed commit restores the local branch and leaves upstream and the remote alone", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-up-cmt-"));
  const signer = join(root, "sign");
  writeSigner(
    signer,
    "#!/bin/sh\ncat >/dev/null\necho '[GNUPG:] SIG_CREATED D 1 1 00 0000000000000000' >&2\nexit 0\n",
  );
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, configText("openpgp", signer, "commit", join(root, "missing-key")));
  signingEnv(cfg);
  try {
    initRepo(repo);
    spawnSync("git", ["init", "--bare", "-b", "main", remote], { encoding: "utf8" });
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "remote", "add", "origin", remote]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "push", "origin", "refs/heads/main:refs/heads/main"]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "branch", "feature"]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "checkout", "feature"]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "config", "branch.feature.remote", "origin"]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "config", "branch.feature.merge", "refs/heads/other"]);
    const headBefore = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const before = lsRemoteText(remote);
    const committed = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "--allow-empty", "-m", "unsigned"],
      { cwd: repo, timeoutMs: 20_000 },
    );
    expect(committed.code).not.toBe(0);
    const headAfter = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    expect(headAfter).toBe(headBefore);
    const merge = spawnSync("git", ["-C", repo, "config", "--get", "branch.feature.merge"], { encoding: "utf8" });
    const upstream = spawnSync("git", ["-C", repo, "config", "--get", "branch.feature.remote"], { encoding: "utf8" });
    expect(merge.stdout.trim()).toBe("refs/heads/other");
    expect(upstream.stdout.trim()).toBe("origin");
    expect(lsRemoteText(remote)).toBe(before);
  } finally {
    restoreEnv(prev);
  }
});

test("failing signed tag leaves the branch, its upstream, and the remote untouched", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-up-tag-"));
  const signer = join(root, "sign");
  writeSigner(signer, "#!/bin/sh\necho 'commit signing timed out' >&2\nexit 1\n");
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, configText("ssh", signer, "tag", join(root, "missing-key")));
  signingEnv(cfg);
  try {
    initRepo(repo);
    spawnSync("git", ["init", "--bare", "-b", "main", remote], { encoding: "utf8" });
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "remote", "add", "origin", remote]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "push", "origin", "refs/heads/main:refs/heads/main"]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "config", "branch.main.remote", "origin"]);
    spawnSync("git", ["-C", repo, "-c", "commit.gpgsign=false", "config", "branch.main.merge", "refs/heads/other"]);
    const headBefore = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const before = lsRemoteText(remote);
    const tagged = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "tag", "-s", "-m", "signed", "qa-tag"],
      { cwd: repo, timeoutMs: 20_000 },
    );
    expect(tagged.code).not.toBe(0);
    expect(refExists(repo, "refs/tags/qa-tag")).toBe(false);
    expect(spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim()).toBe(headBefore);
    expect(spawnSync("git", ["-C", repo, "config", "--get", "branch.main.merge"], { encoding: "utf8" }).stdout.trim()).toBe("refs/heads/other");
    expect(spawnSync("git", ["-C", repo, "config", "--get", "branch.main.remote"], { encoding: "utf8" }).stdout.trim()).toBe("origin");
    expect(lsRemoteText(remote)).toBe(before);
  } finally {
    restoreEnv(prev);
  }
});

test("hanging signer push leaves ls-remote byte-identical and deletes nothing", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-push-bytes-"));
  const signer = join(root, "sign");
  writeSigner(signer, "#!/bin/sh\nsleep 30\nexit 1\n");
  const key = join(root, "id_ed25519");
  spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-f", key]);
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, configText("ssh", signer, "push", key));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  signingEnv(cfg);
  try {
    initRepo(repo);
    spawnSync("git", ["init", "--bare", "-b", "main", remote], { encoding: "utf8" });
    spawnSync("git", ["-C", remote, "config", "receive.certNonceSeed", "homebase-test-nonce"]);
    spawnSync("git", ["-C", repo, "-c", "push.gpgSign=false", "remote", "add", "origin", remote]);
    spawnSync("git", ["-C", repo, "-c", "push.gpgSign=false", "push", "origin", "refs/heads/main:refs/heads/kept"]);
    const before = lsRemoteText(remote);
    expect(before).toContain("refs/heads/kept");
    const started = Date.now();
    const pushed = runOperatorCmd(
      "git",
      ["push", "origin", "refs/heads/main:refs/heads/main"],
      { cwd: repo, timeoutMs: 60_000 },
    );
    expect(Date.now() - started).toBeGreaterThan(8_000);
    expect(pushed.code).not.toBe(0);
    expect(lsRemoteText(remote)).toBe(before);
    expect(lsRemoteText(remote)).toContain("refs/heads/kept");
  } finally {
    restoreEnv(prev);
  }
}, 20_000);

test("a failed ssh re-sign of an existing tag does not print Updated tag", () => {
  const prev = captureEnv();
  const root = mkdtempSync(join(tmpdir(), "hb-retag-"));
  const signer = join(root, "sign");
  writeSigner(signer, "#!/bin/sh\necho 'commit signing timed out' >&2\nexit 1\n");
  const cfg = join(root, "gitconfig");
  writeFileSync(cfg, configText("ssh", signer, "tag", join(root, "missing-key")));
  const repo = join(root, "repo");
  signingEnv(cfg);
  try {
    initRepo(repo);
    const before = spawnSync("git", ["-C", repo, "rev-parse", "refs/tags/keep-me"], { encoding: "utf8" }).stdout.trim();
    const tagged = runOperatorCmd(
      "git",
      ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "tag", "-f", "-s", "-m", "again", "keep-me"],
      { cwd: repo, timeoutMs: 20_000 },
    );
    expect(tagged.code).not.toBe(0);
    expect(`${tagged.stdout}\n${tagged.stderr}`).not.toContain("Updated tag");
    const after = spawnSync("git", ["-C", repo, "rev-parse", "refs/tags/keep-me"], { encoding: "utf8" }).stdout.trim();
    expect(after).toBe(before);
  } finally {
    restoreEnv(prev);
  }
});
