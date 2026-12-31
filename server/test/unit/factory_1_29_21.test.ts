/**
 * 1.29.21 factory efficiency QA: duplicate filter, fail-closed diff,
 * finish-time git drift, timeout helper, and DEFAULT_BRANCH / allowGitWrites.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetBotsStoreForTests } from "../../src/bots";
import {
  _setAgentFactoryForTests,
  botFirstTokenTimeoutMessage,
  createChat,
  getLastCursorRunError,
  getWorkspace,
  startCursorRun,
} from "../../src/cursor";
import {
  _forgetInMemoryJobsForTests,
  _resetCursorJobsForTests,
  _setCursorJobDepsForTests,
  getCursorJob,
  recoverInterruptedCallbacks,
  startCursorJob,
  type CursorJobRunOpts,
} from "../../src/cursor_jobs";
import { checkFactoryCodeQuality, formatCodeQualityNote } from "../../src/factory/code_quality";
import { addFactoryBot } from "../../src/factory/bots";
import { createFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import {
  _setOperatorCmdRunnerForTests,
  type OperatorCmdResult,
} from "../../src/operator_git_env";

const actor = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const savedPath = process.env.PATH;
const savedFirst = process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
const savedOpGit = process.env.HOMEBASE_OPERATOR_GIT_ENV;
const FIXTURE_DIFF = join(import.meta.dir, "../fixtures/cursor_jobs_4f664f5.diff");
const FIXTURE_OLD = join(import.meta.dir, "../fixtures/cursor_jobs_3b46255.ts.txt");

beforeEach(() => {
  _resetCursorJobsForTests();
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetBotsStoreForTests();
  _setFactoryInstanceForTests(false);
  process.env.CURSOR_API_KEY = "test-key-not-sent";
  process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "0";
  process.env.HOMEBASE_OPERATOR_GIT_ENV = "0";
});

afterEach(() => {
  _resetCursorJobsForTests();
  _setCursorJobDepsForTests(null);
  _setOperatorCmdRunnerForTests(null);
  _setAgentFactoryForTests(null);
  _setFactoryInstanceForTests(null);
  process.env.PATH = savedPath;
  if (savedFirst === undefined) delete process.env.HOMEBASE_BOT_FIRST_TOKEN_MS;
  else process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = savedFirst;
  if (savedOpGit === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
  else process.env.HOMEBASE_OPERATOR_GIT_ENV = savedOpGit;
  delete process.env.CURSOR_API_KEY;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Put a failing `git` first on PATH. Call only after real-git repo setup. */
function installFakeGitOnPath(): void {
  const dir = mkdtempSync(join(tmpdir(), "hb-fake-git-"));
  dirs.push(dir);
  writeFileSync(
    join(dir, "git"),
    "#!/bin/sh\necho 'fake git refused' >&2\nexit 1\n",
    { mode: 0o755 },
  );
  chmodSync(join(dir, "git"), 0o755);
  process.env.PATH = `${dir}:${process.env.PATH || ""}`;
}

function realGit(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, env: { ...process.env, PATH: savedPath } });
}

function resolveGitBin(): string {
  const which = spawnSync("which", ["git"], {
    encoding: "utf8",
    env: { ...process.env, PATH: savedPath },
  });
  const path = String(which.stdout || "").trim();
  if (which.status === 0 && path) return path;
  throw new Error("git not found on PATH");
}

async function waitJobStatus(
  id: string,
  pred: (status: string) => boolean,
  label = "job status",
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const status = getCursorJob(id)?.status;
    if (status && pred(status)) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${label} (last=${getCursorJob(id)?.status})`);
}

function initRepo(branch = "main"): string {
  const dir = mkdtempSync(join(tmpdir(), "hb-121-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-b", branch], { cwd: dir });
  execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "QA"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: dir });
  return dir;
}

function head(cwd: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
}

function branchName(cwd: string): string {
  return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function writeGitleaks(mode: "clean" | "bad_json"): void {
  const dir = mkdtempSync(join(tmpdir(), "hb-gl-121-"));
  dirs.push(dir);
  const script =
    mode === "bad_json"
      ? `#!/bin/sh
report=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--report-path" ]; then report="$a"; fi
  prev="$a"
done
if [ -n "$report" ]; then printf '%s' '{not-json' > "$report"; fi
exit 0
`
      : `#!/bin/sh
report=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--report-path" ]; then report="$a"; fi
  prev="$a"
done
if [ -n "$report" ]; then printf '%s' '[]' > "$report"; fi
exit 0
`;
  writeFileSync(join(dir, "gitleaks"), script, { mode: 0o755 });
  chmodSync(join(dir, "gitleaks"), 0o755);
  process.env.PATH = `${dir}:${savedPath || ""}`;
}

function blockLines(n: number, prefix = "alphaBlock"): string {
  return Array.from({ length: n }, (_, i) => `function ${prefix}${i}() { return ${i}; }`).join(
    "\n",
  );
}

/** Real temp repo with the 3b46255→4f664f5 cursor_jobs.ts patch applied (uncommitted). */
function repoWithFixtureDiff(): { repo: string; startingSha: string } {
  const repo = mkdtempSync(join(tmpdir(), "hb-121-fx-"));
  dirs.push(repo);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "qa@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "QA"], { cwd: repo });
  mkdirSync(join(repo, "server/src"), { recursive: true });
  copyFileSync(FIXTURE_OLD, join(repo, "server/src/cursor_jobs.ts"));
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-m", "base"], { cwd: repo });
  const startingSha = head(repo);
  execFileSync("git", ["apply", FIXTURE_DIFF], { cwd: repo });
  expect(readFileSync(FIXTURE_DIFF, "utf8").length).toBeGreaterThan(100);
  return { repo, startingSha };
}

type Tab = { id: string; running: boolean; messages: Array<{ role: string; text: string }> };

function stubRunnerHarness(repo: string, projectId = "demo") {
  const tabs = new Map<string, Tab>();
  const releases = new Map<string, () => void>();
  let lastPrompt = "";
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === projectId ? { path: repo } : undefined),
    createChat: () => {
      const tab: Tab = { id: `chat-${tabs.size + 1}`, running: false, messages: [] };
      tabs.set(tab.id, tab);
      return tab as never;
    },
    workspace: () => ({ tabs: [...tabs.values()] }) as never,
    runner: async (_pid, opts: CursorJobRunOpts) => {
      lastPrompt = opts.prompt;
      const tab = tabs.get(opts.chatId);
      if (!tab) throw new Error("missing chat");
      tab.running = true;
      opts.onStarted?.();
      await new Promise<void>((resolve) => {
        releases.set(opts.chatId, () => {
          tab.messages.push({ role: "assistant", text: "Job finished.\nTests: pass" });
          tab.running = false;
          resolve();
        });
      });
    },
    validateModel: async () => {},
    lastRunError: () => undefined,
    modelIds: async () => [],
  });
  return {
    prompt: () => lastPrompt,
    async finish(chatId: string) {
      const fn = releases.get(chatId);
      if (!fn) throw new Error("no release");
      fn();
      await Bun.sleep(50);
    },
  };
}

async function runFloorJob(repo: string, mutate?: (cwd: string) => void) {
  writeGitleaks("clean");
  const floor = createFloor({ name: "121 floor", idea: "qa", createdBy: actor });
  const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
  if (mutate) mutate(repo);
  _setAgentFactoryForTests(async () => ({
    agent: {
      agentId: "agent-121",
      send: async () => ({
        id: "run-121",
        stream: async function* () {},
        wait: async () => ({ status: "finished", result: "Job finished.\nTests: pass" }),
        cancel: async () => undefined,
      }),
    },
  }));
  _setCursorJobDepsForTests({
    configured: () => true,
    getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
    createChat: createChat as never,
    workspace: getWorkspace as never,
    runner: startCursorRun,
    validateModel: async () => {},
    lastRunError: getLastCursorRunError,
    modelIds: async () => [],
  });
  return startCursorJob({
    projectId: bot.projectId,
    prompt: "Say the job is done",
    cwd: repo,
    waitMs: 20_000,
    source: "mcp",
  });
}

describe("1.29.21 duplicate check via checkFactoryCodeQuality", () => {
  test("4f664f5 cursor_jobs diff fixture gives 0 duplicate findings", async () => {
    const { repo, startingSha } = repoWithFixtureDiff();
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha });
    expect(report.slop.filter((f) => f.rule.startsWith("duplicate")).length).toBe(0);
    expect(report.ok).toBe(true);
  });

  test("punctuation-only or short lines repeated 20x give 0 duplicate findings", async () => {
    const repo = initRepo();
    const sha = head(repo);
    const body = Array.from({ length: 20 }, () => "}\n);\n\nelse {\n").join("");
    writeFileSync(join(repo, "noise.ts"), body);
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha: sha });
    expect(report.slop.filter((f) => f.rule.startsWith("duplicate")).length).toBe(0);
    expect(report.ok).toBe(true);
  });

  test("one real copy-pasted block of >=6 lines appearing twice is flagged once with file:line", async () => {
    const repo = initRepo();
    const sha = head(repo);
    const block = blockLines(6, "copied");
    writeFileSync(join(repo, "dup.ts"), `${block}\n\n${block}\n`);
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha: sha });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("slop");
    const dups = report.slop.filter((f) => f.rule === "duplicate-block");
    expect(dups.length).toBe(1);
    expect(dups[0]!.path).toContain("dup.ts");
    expect(dups[0]!.line).toBeGreaterThan(0);
  });

  test("a 5-line repeat is not flagged", async () => {
    const repo = initRepo();
    const sha = head(repo);
    const block = blockLines(5, "short");
    writeFileSync(join(repo, "five.ts"), `${block}\n\n${block}\n`);
    writeFileSync(
      join(repo, "braces.ts"),
      Array.from({ length: 20 }, () => "}\n);\n").join(""),
    );
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha: sha });
    expect(report.slop.filter((f) => f.rule.startsWith("duplicate")).length).toBe(0);
    expect(report.ok).toBe(true);
    // New fail-closed reason must exist so this control case still fails on 4f664f5.
    const missing = await checkFactoryCodeQuality({ cwd: repo, startingSha: "" });
    expect(missing.reason).toBe("diff_failed");
  });

  test("Floor job with the 4f664f5 diff ends ok, not needs_you", async () => {
    const { repo } = repoWithFixtureDiff();
    const job = await runFloorJob(repo);
    expect(job.status).toBe("done");
    expect(job.codeQuality?.ok).toBe(true);
    expect(job.status).not.toBe("needs_you");
  });
});

describe("1.29.21 fail-closed diff", () => {
  test("bad startingSha -> ok:false", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({
      cwd: repo,
      startingSha: "not-a-real-sha",
    });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("diff_failed");
    expect(report.reason).not.toBe("empty");
  });

  test("missing startingSha -> ok:false, never diffed vs HEAD", async () => {
    const repo = initRepo();
    writeFileSync(join(repo, "dirty.ts"), `${blockLines(6, "wouldFlag")}\n\n${blockLines(6, "wouldFlag")}\n`);
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha: "" });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("diff_failed");
    expect(report.reason).not.toBe("empty");
    expect(report.reason).not.toBe("slop");
    expect(report.slop.some((f) => f.rule === "duplicate-block")).toBe(false);
  });

  test("git non-zero exit -> ok:false, never empty", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({
      cwd: repo,
      startingSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("diff_failed");
    expect(report.reason).not.toBe("empty");
  });

  test("git missing from PATH -> ok:false, never empty", async () => {
    const repo = initRepo();
    const startingSha = head(repo);
    const bin = mkdtempSync(join(tmpdir(), "hb-nogit-"));
    dirs.push(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\necho missing >&2\nexit 127\n", { mode: 0o755 });
    chmodSync(join(bin, "git"), 0o755);
    const gl = mkdtempSync(join(tmpdir(), "hb-gl-miss-"));
    dirs.push(gl);
    writeFileSync(
      join(gl, "gitleaks"),
      "#!/bin/sh\nreport=\"\"\nprev=\"\"\nfor a in \"$@\"; do\n  if [ \"$prev\" = \"--report-path\" ]; then report=\"$a\"; fi\n  prev=\"$a\"\ndone\nif [ -n \"$report\" ]; then printf '%s' '[]' > \"$report\"; fi\nexit 0\n",
      { mode: 0o755 },
    );
    chmodSync(join(gl, "gitleaks"), 0o755);
    process.env.PATH = `${bin}:${gl}`;
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("diff_failed");
    expect(report.reason).not.toBe("empty");
  });

  test("committed duplicate block is caught via startingSha..HEAD plus working tree", async () => {
    const repo = initRepo();
    const sha = head(repo);
    const block = blockLines(6, "planted");
    writeFileSync(join(repo, "planted.ts"), `${block}\n\n${block}\n`);
    execFileSync("git", ["add", "planted.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "plant duplicate"], { cwd: repo });
    writeGitleaks("clean");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha: sha });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("slop");
    expect(report.slop.some((f) => f.rule === "duplicate-block")).toBe(true);
  }, 20_000);

  test("gitleaks JSON parse error is gitleaks_report, not gitleaks_missing", async () => {
    const repo = initRepo();
    const sha = head(repo);
    writeFileSync(join(repo, "ok.ts"), "export const n = 1;\n");
    writeGitleaks("bad_json");
    const report = await checkFactoryCodeQuality({ cwd: repo, startingSha: sha });
    expect(report.ok).toBe(false);
    expect(report.reason).toBe("gitleaks_report");
    expect(report.reason).not.toBe("gitleaks_missing");
    const cq = await import("../../src/factory/code_quality");
    expect(typeof (cq as { isCodeQualityReason?: unknown }).isCodeQualityReason).toBe("function");
    expect(cq.isCodeQualityReason!("gitleaks_report")).toBe(true);
    expect(cq.isCodeQualityReason!("diff_failed")).toBe(true);
    expect(cq.isCodeQualityReason!("nope")).toBe(false);
    expect(formatCodeQualityNote(report)).toContain("gitleaks_report");
  }, 20_000);

  test("assert-true and empty catch are slop; empty diff is empty", async () => {
    const cq = await import("../../src/factory/code_quality");
    expect(typeof (cq as { isCodeQualityReason?: unknown }).isCodeQualityReason).toBe("function");
    expect(cq.isCodeQualityReason!("diff_failed")).toBe(true);
    expect(cq.isCodeQualityReason!("gitleaks_report")).toBe(true);
    const repo = initRepo();
    const sha = head(repo);
    writeFileSync(
      join(repo, "assert.ts"),
      "expect(true).toBe(true);\ntry { work() } catch (e) {}\n",
    );
    writeGitleaks("clean");
    const slop = await checkFactoryCodeQuality({ cwd: repo, startingSha: sha });
    expect(slop.ok).toBe(false);
    expect(slop.slop.some((f) => f.rule === "assert-true")).toBe(true);
    expect(slop.slop.some((f) => f.rule === "swallowed-error")).toBe(true);
    const clean = initRepo();
    writeGitleaks("clean");
    const empty = await checkFactoryCodeQuality({ cwd: clean, startingSha: head(clean) });
    expect(empty.ok).toBe(true);
    expect(empty.reason).toBe("empty");
  }, 20_000);
});

describe("1.29.21 finish-time git check", () => {
  async function noWriteJob(
    repo: string,
    act: (cwd: string) => void,
  ): Promise<{ status: string; error?: string }> {
    writeGitleaks("clean");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Do not commit or push",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.gitStart).toBeTruthy();
    expect(job.gitStart!.head).toBe(head(repo));
    expect(job.gitStart!.branches).toBeTruthy();
    expect(typeof job.gitStart!.stashes).toBe("string");
    expect(typeof job.gitStart!.upstream).toBe("string");
    act(repo);
    await h.finish(job.chatId);
    await Bun.sleep(80);
    const done = getCursorJob(job.id)!;
    return { status: done.status, error: done.error };
  }

  test("no-git-writes job that commits ends needs_you naming HEAD", async () => {
    const repo = initRepo();
    const out = await noWriteJob(repo, (cwd) => {
      writeFileSync(join(cwd, "x.txt"), "x\n");
      execFileSync("git", ["add", "x.txt"], { cwd });
      execFileSync("git", ["commit", "-m", "sneaky"], { cwd });
    });
    expect(out.status).toBe("needs_you");
    expect(out.error || "").toContain("HEAD changed");
  }, 20_000);

  test("no-git-writes job that creates a branch ends needs_you naming branch list", async () => {
    const repo = initRepo();
    const out = await noWriteJob(repo, (cwd) => {
      execFileSync("git", ["checkout", "-b", "x"], { cwd });
    });
    expect(out.status).toBe("needs_you");
    expect(out.error || "").toContain("branch list changed");
  }, 20_000);

  test("no-git-writes job that stashes ends needs_you naming stash", async () => {
    const repo = initRepo();
    const out = await noWriteJob(repo, (cwd) => {
      writeFileSync(join(cwd, "wip.txt"), "wip\n");
      execFileSync("git", ["add", "wip.txt"], { cwd });
      execFileSync("git", ["stash", "push", "-m", "park"], { cwd });
    });
    expect(out.status).toBe("needs_you");
    expect(out.error || "").toContain("stash list changed");
  });

  test("no-git-writes job that pushes ends needs_you naming upstream", async () => {
    const bare = mkdtempSync(join(tmpdir(), "hb-bare-"));
    dirs.push(bare);
    execFileSync("git", ["init", "--bare"], { cwd: bare });
    const repo = initRepo("feature/push-me");
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo });
    const out = await noWriteJob(repo, (cwd) => {
      execFileSync("git", ["push", "-u", "origin", "feature/push-me"], { cwd });
    });
    expect(out.status).toBe("needs_you");
    expect(out.error || "").toContain("upstream ref changed");
  }, 20_000);

  test("job leaving git untouched passes", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Leave git alone",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(typeof job.gitStart?.upstream).toBe("string");
    await h.finish(job.chatId);
    await Bun.sleep(80);
    expect(getCursorJob(job.id)?.status).toBe("done");
  });

  test("git-write job committing only on its named feature branch passes", async () => {
    const repo = initRepo("feature/allowed");
    writeGitleaks("clean");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Commit on feature/allowed",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      allowGitWrites: true,
      branch: "feature/allowed",
    });
    expect(typeof job.gitStart?.upstream).toBe("string");
    writeFileSync(join(repo, "ok.txt"), "ok\n");
    execFileSync("git", ["add", "ok.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "allowed"], { cwd: repo });
    await h.finish(job.chatId);
    await Bun.sleep(80);
    expect(getCursorJob(job.id)?.status).toBe("done");
  });

  test("git-write job that moves another branch fails", async () => {
    const repo = initRepo("feature/allowed");
    execFileSync("git", ["branch", "other-branch"], { cwd: repo });
    writeGitleaks("clean");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Only touch feature/allowed",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      allowGitWrites: true,
      branch: "feature/allowed",
    });
    execFileSync("git", ["checkout", "other-branch"], { cwd: repo });
    writeFileSync(join(repo, "bad.txt"), "bad\n");
    execFileSync("git", ["add", "bad.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "moved other"], { cwd: repo });
    execFileSync("git", ["checkout", "feature/allowed"], { cwd: repo });
    await h.finish(job.chatId);
    await waitJobStatus(job.id, (s) => s !== "running", "finish drift");
    const done = getCursorJob(job.id)!;
    expect(done.status).toBe("needs_you");
    expect(done.error || "").toContain("other-branch");
  });
});

describe("1.29.21 timeout helper", () => {
  test("isTimeoutRunError table: timeout, abort-style, normal, nullish", async () => {
    const mod = await import("../../src/cursor_jobs");
    const isTimeoutRunError = (
      mod as { isTimeoutRunError?: (message: string) => boolean }
    ).isTimeoutRunError;
    expect(typeof isTimeoutRunError).toBe("function");
    expect(isTimeoutRunError!("Timed out waiting for the Cursor chat run to start")).toBe(true);
    expect(isTimeoutRunError!(botFirstTokenTimeoutMessage(200))).toBe(true);
    expect(isTimeoutRunError!("The agent stream produced no tokens")).toBe(true);
    expect(isTimeoutRunError!("cursor-agent exited 1")).toBe(false);
    expect(isTimeoutRunError!("")).toBe(false);
    expect(isTimeoutRunError!("abort")).toBe(false);
  });

  test("stubbed hang past timeout ends timeout, webhook once, git unchanged", async () => {
    const repo = initRepo();
    const beforeHead = head(repo);
    const beforeBranches = execFileSync("git", ["branch", "-a"], { cwd: repo, encoding: "utf8" });
    const beforeStash = execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" });
    const payloads: unknown[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        payloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    const callbackUrl = `http://127.0.0.1:${addr.port}/hook`;

    const floor = createFloor({ name: "timeout floor", idea: "hang", createdBy: actor });
    const bot = await addFactoryBot(floor, "developer", { name: "Dev" });
    process.env.HOMEBASE_BOT_FIRST_TOKEN_MS = "200";
    writeGitleaks("clean");
    _setAgentFactoryForTests(async () => ({
      agent: {
        agentId: "agent-hang",
        send: async () => ({
          id: "run-hang",
          stream: async function* () {
            await new Promise(() => {});
          },
          wait: async () => new Promise(() => {}),
          cancel: async () => undefined,
        }),
      },
    }));
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: (id) => (id === bot.projectId ? { path: repo } : undefined),
      createChat: createChat as never,
      workspace: getWorkspace as never,
      runner: startCursorRun,
      validateModel: async () => {},
      lastRunError: getLastCursorRunError,
      modelIds: async () => [],
    });
    const job = await startCursorJob({
      projectId: bot.projectId,
      prompt: "Hang forever",
      cwd: repo,
      waitMs: 20_000,
      source: "mcp",
      callbackUrl,
    });
    expect(job.status).toBe("timeout");
    const mod = await import("../../src/cursor_jobs");
    expect(typeof (mod as { isTimeoutRunError?: unknown }).isTimeoutRunError).toBe("function");
    await Bun.sleep(100);
    expect(payloads.length).toBe(1);
    expect((payloads[0] as { job: { status: string } }).job.status).toBe("timeout");
    expect(head(repo)).toBe(beforeHead);
    expect(execFileSync("git", ["branch", "-a"], { cwd: repo, encoding: "utf8" })).toBe(
      beforeBranches,
    );
    expect(execFileSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" })).toBe(
      beforeStash,
    );
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }, 20_000);

  test("restart mid-job via recovery leaves interrupted/failed, not running", async () => {
    const repo = initRepo();
    const gate: { stop: (() => void) | null } = { stop: null };
    const tabs = new Map<string, Tab>();
    _setCursorJobDepsForTests({
      configured: () => true,
      getProject: () => ({ path: repo }),
      createChat: () => {
        const tab: Tab = { id: "chat-restart-121", running: false, messages: [] };
        tabs.set(tab.id, tab);
        return tab as never;
      },
      workspace: () => ({ tabs: [...tabs.values()] }) as never,
      runner: async (_pid, opts) => {
        const tab = tabs.get(opts.chatId);
        if (!tab) throw new Error("missing chat");
        tab.running = true;
        opts.onStarted?.();
        await new Promise<void>((resolve) => {
          gate.stop = () => {
            tab.running = false;
            resolve();
          };
        });
      },
      validateModel: async () => {},
      lastRunError: () => undefined,
      modelIds: async () => [],
    });
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Still running",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      callbackUrl: "http://127.0.0.1:9/nope",
    });
    expect(job.status).toBe("running");
    expect(typeof job.gitStart?.upstream).toBe("string");
    _forgetInMemoryJobsForTests();
    const stats = await recoverInterruptedCallbacks();
    expect(stats.interrupted + stats.recovered).toBeGreaterThan(0);
    const recovered = getCursorJob(job.id);
    expect(recovered).toBeTruthy();
    expect(["interrupted", "error", "failed"]).toContain(recovered!.status);
    expect(recovered!.status).not.toBe("running");
    gate.stop?.();
  });
});

describe("1.29.21 DEFAULT_BRANCH / allowGitWrites", () => {
  test("allowGitWrites refuses missing and protected branches even on development_grok", async () => {
    const repo = initRepo("development_grok");
    writeGitleaks("clean");
    stubRunnerHarness(repo);
    for (const branch of [undefined, "development_grok", "main", "development"] as const) {
      let threw = "";
      try {
        await startCursorJob({
          projectId: "demo",
          prompt: "write",
          cwd: repo,
          waitMs: 0,
          source: "mcp",
          allowGitWrites: true,
          ...(branch ? { branch } : {}),
        });
      } catch (e) {
        threw = e instanceof Error ? e.message : String(e);
      }
      expect(threw).toContain("allowGitWrites requires an explicit branch");
      _resetCursorJobsForTests();
      stubRunnerHarness(repo);
    }
  });

  test("allowGitWrites accepts a named feature branch", async () => {
    const repo = initRepo("feature/ok-branch");
    writeGitleaks("clean");
    stubRunnerHarness(repo);
    let refused = "";
    try {
      await startCursorJob({
        projectId: "demo",
        prompt: "write",
        cwd: repo,
        waitMs: 0,
        source: "mcp",
        allowGitWrites: true,
        branch: "main",
      });
    } catch (e) {
      refused = e instanceof Error ? e.message : String(e);
    }
    expect(refused).toContain("allowGitWrites requires an explicit branch");
    _resetCursorJobsForTests();
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "write",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      allowGitWrites: true,
      branch: "feature/ok-branch",
    });
    expect(job.branch).toBe("feature/ok-branch");
    expect(job.namedBranch).toBe("feature/ok-branch");
    expect(typeof job.gitStart?.upstream).toBe("string");
    await h.finish(job.chatId);
  }, 20_000);

  test("git writes off and no branch: job.branch equals checkout, not development_grok default", async () => {
    const repo = initRepo("feature/actual-checkout");
    writeGitleaks("clean");
    const payloads: Array<{ job: { branch: string; status: string } }> = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        payloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "no writes",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
      callbackUrl: `http://127.0.0.1:${addr.port}/hook`,
    });
    expect(branchName(repo)).toBe("feature/actual-checkout");
    expect(job.branch).toBe("feature/actual-checkout");
    expect(job.branch).not.toBe("development_grok");
    await h.finish(job.chatId);
    await Bun.sleep(120);
    expect(payloads.length).toBe(1);
    expect(payloads[0]!.job.branch).toBe("feature/actual-checkout");
    expect(payloads[0]!.job.branch).not.toBe("development_grok");
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }, 20_000);

  test("git writes off and git cannot name branch: job.branch is empty, not development_grok", async () => {
    const repo = initRepo("feature/orphan-name");
    writeGitleaks("clean");
    // Detached HEAD so rev-parse --abbrev-ref returns "HEAD" → unknown/empty.
    execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: repo });
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "no branch name",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.branch).toBe("");
    expect(job.branch).not.toBe("development_grok");
    await h.finish(job.chatId);
    await waitJobStatus(job.id, (s) => s !== "running", "orphan branch finish");
    expect(getCursorJob(job.id)?.branch).toBe("");
  }, 20_000);
});

describe("1.29.21 fail-closed git snapshot", () => {
  test("removing .git mid-job ends needs_you naming git snapshot failure", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Do not break git",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("running");
    expect(job.gitStart?.head).toBeTruthy();
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    await h.finish(job.chatId);
    await waitJobStatus(job.id, (s) => s === "needs_you", "git removed mid-job");
    const done = getCursorJob(job.id)!;
    expect(done.status).toBe("needs_you");
    expect(done.error || "").toMatch(/Git snapshot failed/i);
  }, 20_000);

  test("corrupt .git at start ends needs_you naming git snapshot failure", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    stubRunnerHarness(repo);
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/broken\n");
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Broken git",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("needs_you");
    expect(job.error || "").toMatch(/Git snapshot failed/i);
  }, 20_000);

  test("fake git on PATH at job start ends needs_you, not done", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    stubRunnerHarness(repo);
    installFakeGitOnPath();
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Start with broken git",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("needs_you");
    expect(job.error || "").toMatch(/Git snapshot failed/i);
  }, 20_000);

  test("fake git on PATH at finish ends needs_you, not done", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    const h = stubRunnerHarness(repo);
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "Finish with broken git",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("running");
    expect(job.gitStart?.head).toBeTruthy();
    installFakeGitOnPath();
    await h.finish(job.chatId);
    await waitJobStatus(job.id, (s) => s === "needs_you", "fake git at finish");
    const done = getCursorJob(job.id)!;
    expect(done.status).toBe("needs_you");
    expect(done.error || "").toMatch(/Git snapshot failed/i);
  }, 20_000);

  test("gitList for-each-ref failure fails closed at start (not empty snapshot)", async () => {
    const repo = initRepo();
    writeGitleaks("clean");
    stubRunnerHarness(repo);
    const gitBin = resolveGitBin();
    _setOperatorCmdRunnerForTests((cmd, args, opts): OperatorCmdResult => {
      if (cmd === "git" && args[0] === "for-each-ref") {
        return {
          code: 1,
          stdout: "",
          stderr: "for-each-ref boom",
          argv: [cmd, ...args],
        };
      }
      const bin = cmd === "git" ? gitBin : cmd;
      const r = spawnSync(bin, args, {
        cwd: opts?.cwd,
        encoding: "utf8",
        timeout: opts?.timeoutMs || 8_000,
        env: { ...process.env, PATH: savedPath },
      });
      return {
        code: r.status,
        stdout: r.stdout || "",
        stderr: r.stderr || "",
        argv: [cmd, ...args],
      };
    });
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "gitList must not swallow",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.status).toBe("needs_you");
    expect(job.gitStart).toBeUndefined();
    expect(job.error || "").toMatch(/Git snapshot failed/i);
    expect(job.error || "").toMatch(/for-each-ref|failed/i);
  });

  test("currentBranchName git error yields empty branch, not development_grok", async () => {
    const repo = initRepo("feature/name-fail");
    writeGitleaks("clean");
    stubRunnerHarness(repo);
    // Force abbrev-ref to fail (not merely detached HEAD).
    _setOperatorCmdRunnerForTests((cmd, args, opts): OperatorCmdResult => {
      if (cmd === "git" && args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
        return {
          code: 128,
          stdout: "",
          stderr: "fatal: ambiguous argument 'HEAD': unknown revision",
          argv: [cmd, ...args],
        };
      }
      const bin = cmd === "git" ? resolveGitBin() : cmd;
      const r = spawnSync(bin, args, {
        cwd: opts?.cwd,
        encoding: "utf8",
        timeout: opts?.timeoutMs || 8_000,
        env: { ...process.env, PATH: savedPath },
      });
      return {
        code: r.status,
        stdout: r.stdout || "",
        stderr: r.stderr || "",
        argv: [cmd, ...args],
      };
    });
    const job = await startCursorJob({
      projectId: "demo",
      prompt: "branch name fail-closed",
      cwd: repo,
      waitMs: 0,
      source: "mcp",
    });
    expect(job.branch).toBe("");
    expect(job.branch).not.toBe("development_grok");
  }, 20_000);
});
