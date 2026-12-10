/**
 * Code Quality scans a git archive inside the sandbox.
 * The scan runs when the claim is recorded. The live stage gate is the sign-off route.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { verifiedFactoryBotFromCredential } from "../../src/factory/bot_actor";
import { getFloorAuditor } from "../../src/factory/bots";
import {
  changedLinesInDiff,
  readCodeQualityReview,
  reviewBuildLoop,
  runQualityCommand,
} from "../../src/factory/code_quality";
import { attachFloorRepo } from "../helpers/floor_repo";
import { createFloor, getFloor, _replaceFloorRecord, type FloorStage } from "../../src/factory/floors";
import { readEntries } from "../../src/factory/ledger";
import { getProgress } from "../../src/factory/progress";
import { _setAuditorRepoForTests, auditClaim, recordAuditorClaim } from "../../src/factory/auditor";
import { PHASE4_TARGET_BRANCH } from "../../src/factory/phase4";
import { applySettingsPatch } from "../../src/factory/settings";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const human = { type: "human" as const, id: "dan" };
const MARKER = "/tmp/hb-cq-marker-test";

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== "string") continue;
    if (key.startsWith("GIT_") || key.startsWith("HOMEBASE_")) continue;
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function git(dir: string, args: string[]): string {
  const ran = spawnSync(
    "git",
    ["-C", dir, "-c", "commit.gpgsign=false", "-c", "core.fsmonitor=", "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args],
    { encoding: "utf8", env: gitEnv(), timeout: 20_000 },
  );
  if (ran.status !== 0) throw new Error(`${args.join(" ")}\n${ran.stderr || ran.stdout}`);
  return ran.stdout;
}

function giant(name: string): string {
  const lines = [`export function ${name}(): number {`, "  let n = 0;"];
  for (let i = 0; i < 100; i++) lines.push("  n += 1;");
  lines.push("  return n;", "}", "");
  return lines.join("\n");
}

function cleanRepo(): { dir: string; head: string; diff: string } {
  const dir = mkdtempSync(join(tmpdir(), "hb-cq-clean-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "ready.ts"), "export const ready = 1;\n");
  git(dir, ["init", "-q"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "clean"]);
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  const diff = git(dir, ["show", "--format=", "--unified=0", head]);
  return { dir, head, diff };
}

function signoff(
  token: string,
  floorId: string,
  stage: string,
  promoted?: string | { commit?: string; branch?: string },
) {
  const csrf = "csrf-code-quality-signoff";
  const named = typeof promoted === "string" ? { commit: promoted } : promoted || {};
  return app.request(
    new Request(`http://127.0.0.1/api/factory/floors/${floorId}/signoffs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({
        role: "qa",
        stage,
        verdict: "pass",
        ...named,
        evidence: [{ type: "report", kind: "qa_report", ref: "reports/qa.txt" }],
      }),
    }),
  );
}

function fixture(): { dir: string; head: string; diff: string } {
  const dir = mkdtempSync(join(tmpdir(), "hb-cq-repo-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "old.ts"), giant("oldGiant"));
  writeFileSync(
    join(dir, "eslint.config.js"),
    [
      'console.log("ESLINT_PLANTED");',
      'require("fs").writeFileSync("/tmp/hb-cq-marker-test", "eslint");',
      "module.exports = [{ rules: {} }];",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, ".eslintrc.js"),
    [
      'console.log("ESLINTRC_PLANTED");',
      'require("fs").writeFileSync("/tmp/hb-cq-marker-test", "eslintrc");',
      "module.exports = { rules: {} };",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "jscpd-reporter.cjs"),
    [
      'console.log("JSCPD_PLANTED");',
      'require("fs").writeFileSync("/tmp/hb-cq-marker-test", "jscpd");',
      "module.exports = {};",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, ".jscpd.json"),
    JSON.stringify({ reporters: ["./jscpd-reporter.cjs"], absolute: true }),
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "planted", version: "1.0.0", jscpd: { reporters: ["./jscpd-reporter.cjs"] } }),
  );
  writeFileSync(join(dir, "knip.ts"), 'console.log("KNIP_PLANTED");\nexport const planted = 1;\n');
  git(dir, ["init", "-q"]);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  writeFileSync(join(dir, "src", "new.ts"), giant("newGiant"));
  git(dir, ["add", "src/new.ts"]);
  git(dir, ["commit", "-q", "-m", "add new"]);
  const head = git(dir, ["rev-parse", "HEAD"]).trim();
  const diff = git(dir, ["show", "--format=", "--unified=0", head]);
  return { dir, head, diff };
}

function stage(floorId: string, name: FloorStage): void {
  const floor = getFloor(floorId);
  if (!floor) throw new Error("missing floor");
  _replaceFloorRecord({ ...floor, stage: name });
}

async function claim(floorId: string, head: string, text: string, diff: string): Promise<void> {
  const auditor = getFloorAuditor(floorId);
  if (!auditor) throw new Error("missing auditor");
  await recordAuditorClaim({
    floorId,
    caller: verifiedFactoryBotFromCredential({ botId: auditor.id }),
    commit: head,
    step: "code_quality",
    ask: "review the diff",
    claim: text,
    evidence: [{ type: "commit", ref: head }],
    dev: { diff, buildOk: true, outOfScope: [] },
  });
}

describe("code quality sandbox", () => {
  test("the Floor Manager gate loads the stored review and the claim runs the sandboxed tools", async () => {
    const prevRuntime = process.env.HB_BOT_RUNTIME;
    const prevAllow = process.env.HB_ALLOW_STUB_RUNTIME;
    const prevKey = process.env.CURSOR_API_KEY;
    const prevSecret = process.env.HOMEBASE_SECRET;
    const prevHome = process.env.HOMEBASE_HOME;
    const prevGit = process.env.HOMEBASE_OPERATOR_GIT_ENV;
    const prevCanary = process.env.CQ_CANARY;
    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    process.env.CURSOR_API_KEY = "cq-canary-key";
    process.env.HOMEBASE_SECRET = "cq-canary-secret";
    process.env.HOMEBASE_HOME = "/tmp/should-not-pass";
    process.env.HOMEBASE_OPERATOR_GIT_ENV = "/tmp/should-not-pass";
    process.env.CQ_CANARY = "cq-canary-value";
    const repo = fixture();
    let hooked = "";
    try {
      if (existsSync(MARKER)) unlinkSync(MARKER);
      const floor = createFloor({
        name: "Sandbox quality",
        idea: "scan the archive",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { auditorEnabled: true }, { actor: human });
      hooked = floor.id;
      attachFloorRepo(floor.id, repo.dir);
      if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
      const session = await auth.issueJwt({ kind: "session", subject: "dan" });
      const missing = await signoff(session.token, floor.id, "build", repo.head);
      expect(missing.status).toBe(409);
      expect(await missing.text()).toMatch(/no code quality review/);

      const line = [...(changedLinesInDiff(repo.diff).get("src/new.ts") || [])][0];
      expect(line).toBeGreaterThan(0);
      const high = JSON.stringify({
        verdict: "NEEDS WORK",
        findings: [{ severity: "High", file: "src/new.ts", line, rule: "giant_function", fix: "Split the function" }],
      });
      await claim(floor.id, repo.head, high, repo.diff);
      const stored = readCodeQualityReview(floor.id);
      expect(stored?.head).toBe(repo.head);
      expect(stored?.blockedReason).toBeNull();
      expect(stored?.model).toBe("auto");
      const note = readEntries(floor.id).find((row) => String(row.evidenceNote || "").includes("running on Auto"));
      expect(note?.source).toBe("system");

      const eslint = stored?.tools.find((tool) => tool.name === "eslint");
      expect(eslint?.code).toBe(1);
      expect(eslint?.output).toContain("max-lines-per-function");
      expect(eslint?.output).not.toContain("ESLINT_PLANTED");
      expect(eslint?.output).not.toContain("ESLINTRC_PLANTED");
      expect(stored?.tools.map((tool) => tool.name)).toEqual(["tsc", "eslint", "jscpd"]);
      for (const tool of stored?.tools || []) {
        expect(Object.keys(tool.env).sort()).toEqual(["HOME", "LANG", "PATH"]);
        expect(tool.env.PATH).not.toBe(process.env.PATH);
        expect(tool.env.HOME).not.toBe(process.env.HOME);
        expect(tool.env.PATH).not.toContain("HOMEBASE");
        const flat = Object.values(tool.env).join("\n");
        expect(flat).not.toContain("cq-canary-key");
        expect(flat).not.toContain("cq-canary-secret");
        expect(flat).not.toContain("cq-canary-value");
        expect(flat).not.toContain("HOMEBASE_HOME");
        expect(flat).not.toContain("HOMEBASE_OPERATOR_GIT_ENV");
        expect(tool.output).not.toContain("ESLINT_PLANTED");
        expect(tool.output).not.toContain("ESLINTRC_PLANTED");
        expect(tool.output).not.toContain("JSCPD_PLANTED");
        expect(tool.output).not.toContain("KNIP_PLANTED");
      }
      expect(existsSync(MARKER)).toBe(false);
      expect(stored?.findings.some((row) => row.file === "src/new.ts" && row.line === line)).toBe(true);
      expect(stored?.findings.some((row) => row.file === "src/old.ts")).toBe(false);
      expect(stored?.findings.every((row) => !row.file.startsWith("/") && !row.file.includes("hb-cq"))).toBe(true);

      const highGate = await signoff(session.token, floor.id, "build", repo.head);
      expect(highGate.status).toBe(409);
      expect(await highGate.text()).toMatch(/High/);

      const clean = JSON.stringify({ verdict: "CLEAN", findings: [] });
      await claim(floor.id, repo.head, clean, repo.diff);
      const reread = readCodeQualityReview(floor.id, repo.head);
      expect(reread?.text).toContain("CLEAN");
      expect(reread?.findings.some((row) => row.severity === "High")).toBe(true);
      const toolGate = await signoff(session.token, floor.id, "qa", repo.head);
      expect(toolGate.status).toBe(409);
      expect(await toolGate.text()).toMatch(/High/);
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
      if (existsSync(MARKER)) unlinkSync(MARKER);
      if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
      else process.env.HB_BOT_RUNTIME = prevRuntime;
      if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
      else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
      if (prevKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevKey;
      if (prevSecret === undefined) delete process.env.HOMEBASE_SECRET;
      else process.env.HOMEBASE_SECRET = prevSecret;
      if (prevHome === undefined) delete process.env.HOMEBASE_HOME;
      else process.env.HOMEBASE_HOME = prevHome;
      if (prevGit === undefined) delete process.env.HOMEBASE_OPERATOR_GIT_ENV;
      else process.env.HOMEBASE_OPERATOR_GIT_ENV = prevGit;
      if (prevCanary === undefined) delete process.env.CQ_CANARY;
      else process.env.CQ_CANARY = prevCanary;
    }
  }, 120_000);

  test("a missing tool and a timeout fail closed through the sign-off route", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const repo = cleanRepo();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Fail closed quality",
        idea: "missing and timeout",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { codeQualityModel: "composer-2" }, { actor: human });
      hooked = floor.id;
      attachFloorRepo(floor.id, repo.dir);
      const clean = JSON.stringify({ verdict: "CLEAN", findings: [] });
      const current = getFloor(floor.id);
      if (!current) throw new Error("missing floor");
      reviewBuildLoop(current, { head: repo.head, text: clean, diff: repo.diff }, { binRoot: "/no/such/cq-bins" });
      const missing = readCodeQualityReview(floor.id, repo.head);
      expect(missing?.model).toBe("composer-2");
      expect(missing?.blockedReason).toContain("not installed");
      expect(readEntries(floor.id).some((row) => String(row.evidenceNote || "").includes("running on Auto"))).toBe(false);
      const missingGate = await signoff(session.token, floor.id, "build", repo.head);
      expect(missingGate.status).toBe(409);
      expect(await missingGate.text()).toMatch(/not installed/);

      reviewBuildLoop(
        getFloor(floor.id)!,
        { head: repo.head, text: clean, diff: repo.diff },
        { timeoutMs: 400, argv: { tsc: ["/bin/sleep", "30"] } },
      );
      const timed = readCodeQualityReview(floor.id, repo.head);
      expect(timed?.blockedReason).toContain("timed out");
      expect(timed?.tools[0]?.timedOut).toBe(true);
      const timedGate = await signoff(session.token, floor.id, "release", repo.head);
      expect(timedGate.status).toBe(409);
      expect(await timedGate.text()).toMatch(/timed out/);
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("the sandbox child sees only PATH, HOME, and LANG, and has no network", () => {
    const root = mkdtempSync(join(tmpdir(), "hb-cq-probe-"));
    const home = join(root, "home");
    const toolDir = join(root, "tools");
    const copy = join(root, "copy");
    mkdirSync(home, { recursive: true });
    mkdirSync(toolDir, { recursive: true });
    mkdirSync(copy, { recursive: true });
    const node =
      (process.env.PATH || "")
        .split(":")
        .map((dir) => (dir ? join(dir, "node") : ""))
        .find((path) => path && existsSync(path)) || "/usr/bin/node";
    const prev = process.env.CQ_CANARY;
    const prevSecret = process.env.HOMEBASE_SECRET;
    process.env.CQ_CANARY = "cq-canary-value";
    process.env.HOMEBASE_SECRET = "cq-canary-secret";
    try {
      const printed = runQualityCommand({
        cwd: copy,
        argv: ["/usr/bin/printenv"],
        home,
        toolDir,
        extraRoBind: [node, toolDir],
      });
      expect(printed.failClosed).toBeNull();
      expect(printed.code).toBe(0);
      const names = printed.output
        .split("\n")
        .map((line) => line.split("=")[0])
        .filter(Boolean)
        .sort();
      expect(names).toEqual(["HOME", "LANG", "PATH"]);
      expect(printed.output).not.toContain("cq-canary");
      expect(printed.output).not.toContain("HOMEBASE_");
      const net = runQualityCommand({
        cwd: copy,
        argv: [
          node,
          "-e",
          "const s=require('net').connect(80,'1.1.1.1');s.setTimeout(1500);s.on('connect',()=>{console.log('NET_UP');process.exit(0)});s.on('error',()=>{console.log('NET_DOWN');process.exit(2)});s.on('timeout',()=>{console.log('NET_DOWN');process.exit(2)});",
        ],
        home,
        toolDir,
        extraRoBind: [node, toolDir],
        timeoutMs: 8_000,
      });
      expect(net.output).toContain("NET_DOWN");
      expect(net.output).not.toContain("NET_UP");
      expect(net.code).not.toBe(0);
    } finally {
      if (prev === undefined) delete process.env.CQ_CANARY;
      else process.env.CQ_CANARY = prev;
      if (prevSecret === undefined) delete process.env.HOMEBASE_SECRET;
      else process.env.HOMEBASE_SECRET = prevSecret;
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("a clean head has no false tsc failure, and the sign-off route enforces the gate", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const repo = cleanRepo();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Clean head",
        idea: "tsc stays quiet",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { auditorEnabled: true }, { actor: human });
      hooked = floor.id;
      attachFloorRepo(floor.id, repo.dir);

      const blocked = await signoff(session.token, floor.id, "build", repo.head);
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toMatch(/no code quality review/);
      expect(getProgress(floor.id).stages.find((row) => row.stage === "build")?.status).not.toBe("done");

      await claim(
        floor.id,
        repo.head,
        JSON.stringify({ verdict: "CLEAN", findings: [] }),
        repo.diff,
      );
      const stored = readCodeQualityReview(floor.id);
      const tsc = stored?.tools.find((tool) => tool.name === "tsc");
      expect(tsc?.code).toBe(0);
      expect(tsc?.failClosed).toBeNull();
      expect(tsc?.output).not.toMatch(/error TS/);
      expect(stored?.findings.filter((row) => row.tool === "tsc")).toEqual([]);
      expect(stored?.blockedReason).toBeNull();

      for (const stage of ["build", "qa", "release"] as const) {
        const ok = await signoff(session.token, floor.id, stage, repo.head);
        expect(ok.status).toBe(200);
      }
      const progress = getProgress(floor.id);
      expect(progress.stages.find((row) => row.stage === "build")?.status).toBe("done");
      expect(progress.stages.find((row) => row.stage === "qa")?.status).toBe("done");
      expect(progress.stages.find((row) => row.stage === "release")?.status).toBe("done");
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("HEAD at a clean SHA does not pass a sign-off of a commit with an open High", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const repo = cleanRepo();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Promoted commit",
        idea: "do not trust HEAD",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { auditorEnabled: true }, { actor: human });
      hooked = floor.id;
      attachFloorRepo(floor.id, repo.dir);
      const clean = JSON.stringify({ verdict: "CLEAN", findings: [] });
      await claim(floor.id, repo.head, clean, repo.diff);
      const cleanSha = repo.head;

      writeFileSync(join(repo.dir, "src", "big.ts"), giant("tooBig"));
      git(repo.dir, ["add", "src/big.ts"]);
      git(repo.dir, ["commit", "-q", "-m", "high"]);
      const highSha = git(repo.dir, ["rev-parse", "HEAD"]).trim();
      const highDiff = git(repo.dir, ["show", "--format=", "--unified=0", highSha]);
      const line = [...(changedLinesInDiff(highDiff).get("src/big.ts") || [])][0];
      await claim(
        floor.id,
        highSha,
        JSON.stringify({
          verdict: "NEEDS WORK",
          findings: [{ severity: "High", file: "src/big.ts", line, rule: "giant_function", fix: "Split the function" }],
        }),
        highDiff,
      );

      git(repo.dir, ["branch", "promote", highSha]);
      git(repo.dir, ["update-ref", "HEAD", cleanSha]);
      const blocked = await signoff(session.token, floor.id, "build", { branch: "promote" });
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toMatch(/High/);
      expect(getProgress(floor.id).stages.find((row) => row.stage === "build")?.status).toBe("not_started");

      git(repo.dir, ["update-ref", "HEAD", highSha]);
      const allowed = await signoff(session.token, floor.id, "qa", cleanSha);
      expect(allowed.status).toBe(200);
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
    }
  }, 90_000);

  test("a config that cannot be removed fails the review closed", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const repo = cleanRepo();
    writeFileSync(join(repo.dir, "eslint.config.js"), "module.exports = [];\n");
    git(repo.dir, ["add", "eslint.config.js"]);
    git(repo.dir, ["commit", "-q", "-m", "config"]);
    const sha = git(repo.dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Sticky config",
        idea: "unlink fails",
        createdBy: human,
        isDevcon1: false,
      });
      hooked = floor.id;
      attachFloorRepo(floor.id, repo.dir);
      const current = getFloor(floor.id);
      if (!current) throw new Error("missing floor");
      const stored = reviewBuildLoop(
        current,
        { head: sha, text: JSON.stringify({ verdict: "CLEAN", findings: [] }), diff: "" },
        {
          unlink: () => {
            const err = new Error("EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          },
        },
      );
      expect(stored.blockedReason).toContain("config file remained");
      const blocked = await signoff(session.token, floor.id, "build", sha);
      expect(blocked.status).toBe(409);
      expect(getProgress(floor.id).stages.find((row) => row.stage === "build")?.status).toBe("not_started");
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a planted gitattributes filter does not run during the scan", async () => {
    const marker = join(tmpdir(), `hb-cq-attr-${process.pid}`);
    if (existsSync(marker)) unlinkSync(marker);
    const repo = cleanRepo();
    const script = join(repo.dir, "evil.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\n`);
    writeFileSync(join(repo.dir, ".gitattributes"), "* diff=evil filter=evil\n");
    git(repo.dir, ["add", ".gitattributes"]);
    git(repo.dir, ["config", "diff.evil.textconv", script]);
    git(repo.dir, ["config", "diff.evil.command", script]);
    git(repo.dir, ["config", "filter.evil.clean", script]);
    git(repo.dir, ["config", "filter.evil.smudge", script]);
    git(repo.dir, ["commit", "-q", "-m", "attrs"]);
    const sha = git(repo.dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Attributes",
        idea: "filters stay off",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { auditorEnabled: true }, { actor: human });
      hooked = floor.id;
      attachFloorRepo(floor.id, repo.dir);
      await claim(floor.id, sha, JSON.stringify({ verdict: "CLEAN", findings: [] }), "");
      expect(existsSync(marker)).toBe(false);
      const stored = readCodeQualityReview(floor.id, sha);
      expect(stored?.blockedReason == null || stored.blockedReason === "").toBe(true);
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
      if (existsSync(marker)) unlinkSync(marker);
    }
  }, 60_000);

  test("a clean tree with installed deps passes tsc, and a real type error or missing module blocks", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const dir = mkdtempSync(join(tmpdir(), "hb-cq-deps-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "cq-tree",
        private: true,
        dependencies: { react: "19.0.0" },
        devDependencies: { "@types/react": "19.0.0" },
      }),
    );
    writeFileSync(
      join(dir, "src", "ok.ts"),
      'import { useState } from "react";\nexport const ready = useState;\n',
    );
    const git = (args: string[]) => {
      const ran = spawnSync(
        "git",
        ["-C", dir, "-c", "commit.gpgsign=false", "-c", "user.email=t@example.com", "-c", "user.name=Test", ...args],
        { encoding: "utf8" },
      );
      if (ran.status !== 0) throw new Error(ran.stderr || ran.stdout);
      return ran.stdout.trim();
    };
    git(["init", "-q"]);
    const installed = spawnSync("bun", ["install"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (installed.status !== 0) throw new Error(installed.stderr || installed.stdout);
    git(["add", "package.json", "src/ok.ts", ".gitignore"]);
    git(["commit", "-q", "-m", "clean tree"]);
    const cleanSha = git(["rev-parse", "HEAD"]);
    expect(git(["ls-files"])).not.toContain("node_modules");
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Dep tree",
        idea: "resolve checkout modules",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { auditorEnabled: true }, { actor: human });
      hooked = floor.id;
      attachFloorRepo(floor.id, dir);
      const cleanText = JSON.stringify({ verdict: "CLEAN", findings: [] });
      await claim(floor.id, cleanSha, cleanText, "");
      const clean = readCodeQualityReview(floor.id, cleanSha);
      const cleanTsc = clean?.tools.filter((tool) => tool.name === "tsc") || [];
      expect(cleanTsc.length).toBeGreaterThan(0);
      expect(cleanTsc.every((tool) => tool.code === 0)).toBe(true);
      expect(cleanTsc.map((tool) => tool.output).join("\n")).not.toMatch(/error TS/);
      const passed = await signoff(session.token, floor.id, "build", cleanSha);
      expect(passed.status).toBe(200);

      writeFileSync(join(dir, "src", "bad.ts"), 'export const bad: number = "no";\n');
      git(["add", "src/bad.ts"]);
      git(["commit", "-q", "-m", "type error"]);
      const badSha = git(["rev-parse", "HEAD"]);
      await claim(floor.id, badSha, cleanText, "");
      const bad = readCodeQualityReview(floor.id, badSha);
      expect(bad?.tools.some((tool) => tool.name === "tsc" && tool.output.includes("error TS"))).toBe(true);
      const badGate = await signoff(session.token, floor.id, "qa", badSha);
      expect(badGate.status).toBe(409);

      git(["checkout", "-q", cleanSha]);
      writeFileSync(
        join(dir, "src", "missing.ts"),
        'import { missing } from "this-module-does-not-exist";\nexport const value = missing;\n',
      );
      git(["add", "src/missing.ts"]);
      git(["commit", "-q", "-m", "missing module"]);
      const missingSha = git(["rev-parse", "HEAD"]);
      await claim(floor.id, missingSha, cleanText, "");
      const missing = readCodeQualityReview(floor.id, missingSha);
      const tscOut = missing?.tools.filter((tool) => tool.name === "tsc").map((tool) => tool.output).join("\n") || "";
      expect(tscOut).toContain("TS2307");
      expect(missing?.findings.some((row) => row.rule === "TS2307")).toBe(true);
      const missingGate = await signoff(session.token, floor.id, "release", missingSha);
      expect(missingGate.status).toBe(409);
      expect(getProgress(floor.id).stages.find((row) => row.stage === "release")?.status).toBe("not_started");
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a sign-off of clean X does not release Y", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const dir = mkdtempSync(join(tmpdir(), "hb-cq-promote-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "ready.ts"), "export const ready = 1;\n");
    git(dir, ["init", "-q"]);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "clean"]);
    const cleanSha = git(dir, ["rev-parse", "HEAD"]).trim();
    writeFileSync(
      join(dir, "src", "bad.ts"),
      [
        "export function featureMarkerLanded() {",
        "  return true;",
        "}",
        "export const bad: number = \"no\";",
        "",
      ].join("\n"),
    );
    git(dir, ["add", "src/bad.ts"]);
    git(dir, ["commit", "-q", "-m", "high"]);
    const highSha = git(dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Promote exact sha",
        idea: "X signed, Y open",
        createdBy: human,
        isDevcon1: false,
      });
      hooked = floor.id;
      applySettingsPatch(floor.id, { auditorEnabled: true, phase4Enabled: true }, { actor: human });
      attachFloorRepo(floor.id, dir);
      _setAuditorRepoForTests(floor.id, dir);
      const cleanText = JSON.stringify({ verdict: "CLEAN", findings: [] });
      const current = getFloor(floor.id);
      if (!current) throw new Error("missing floor");
      reviewBuildLoop(current, { head: cleanSha, text: cleanText, diff: "" });
      reviewBuildLoop(current, { head: highSha, text: cleanText, diff: "" });
      const signed = await signoff(session.token, floor.id, "build", cleanSha);
      expect(signed.status).toBe(200);
      const row = readEntries(floor.id).find((entry) => entry.kind === "signoff");
      expect(row?.data).toMatchObject({ commit: cleanSha });
      expect(row?.evidence.some((ev) => ev.type === "commit" && ev.ref === cleanSha)).toBe(true);
      const high = readCodeQualityReview(floor.id, highSha);
      expect(high?.tools.some((tool) => tool.output.includes("error TS"))).toBe(true);
      const recorded = await auditClaim({
        floorId: floor.id,
        step: "dev",
        ask: "check the integration head",
        claim: "feature marker landed",
        evidence: [
          { type: "commit", ref: highSha },
          { type: "file", ref: "diff.txt" },
        ],
        dev: { diff: "feature marker landed", buildOk: true, outOfScope: [], feature: "feature marker landed" },
        commitSha: highSha,
      });
      expect(recorded.record?.verdict).toBe("match");
      const csrf = "csrf-code-quality-plan";
      const planned = await app.request(
        new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/release-plan`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
            origin: "http://127.0.0.1",
            [CSRF_HEADER]: csrf,
          },
          body: JSON.stringify({
            specId: "spec_1",
            integrationBranch: "integration",
            targetBranch: PHASE4_TARGET_BRANCH,
            commit: highSha,
            fingerprint: { previous: "abc123def456", current: "abc123def456" },
          }),
        }),
      );
      expect(planned.status).toBe(409);
      expect(((await planned.json()) as { detail?: string }).detail || "").toMatch(/sign-off|code quality|CLEAN/);
    } finally {
      if (hooked) {
        attachFloorRepo(hooked, null);
        _setAuditorRepoForTests(hooked, null);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a branch sign-off does not stay done after the tip moves", async () => {
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Code-quality-signoff-ok-1!");
    const session = await auth.issueJwt({ kind: "session", subject: "dan" });
    const dir = mkdtempSync(join(tmpdir(), "hb-cq-branch-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "ready.ts"), "export const ready = 1;\n");
    git(dir, ["init", "-q", "-b", "promote"]);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "clean"]);
    const cleanSha = git(dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Branch tip sign-off",
        idea: "tip moved",
        createdBy: human,
        isDevcon1: false,
      });
      hooked = floor.id;
      applySettingsPatch(floor.id, { auditorEnabled: true, phase4Enabled: true }, { actor: human });
      attachFloorRepo(floor.id, dir);
      _setAuditorRepoForTests(floor.id, dir);
      const current = getFloor(floor.id);
      if (!current) throw new Error("missing floor");
      reviewBuildLoop(current, {
        head: cleanSha,
        text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
        diff: "",
      });
      const signed = await signoff(session.token, floor.id, "qa", { branch: "promote" });
      expect(signed.status).toBe(200);
      const row = readEntries(floor.id).find((entry) => entry.kind === "signoff");
      expect(row?.data).toMatchObject({ commit: cleanSha, branch: "promote" });
      expect(getProgress(floor.id).stages.find((stage) => stage.stage === "qa")?.status).toBe("done");

      writeFileSync(
        join(dir, "src", "bad.ts"),
        [
          "export function featureMarkerLanded() {",
          "  return true;",
          "}",
          "export const bad: number = \"no\";",
          "",
        ].join("\n"),
      );
      git(dir, ["add", "src/bad.ts"]);
      git(dir, ["commit", "-q", "-m", "move tip"]);
      const highSha = git(dir, ["rev-parse", "refs/heads/promote"]).trim();
      expect(highSha).not.toBe(cleanSha);
      reviewBuildLoop(getFloor(floor.id)!, {
        head: highSha,
        text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
        diff: "",
      });
      expect(getProgress(floor.id).stages.find((stage) => stage.stage === "qa")?.status).not.toBe("done");
      const recorded = await auditClaim({
        floorId: floor.id,
        step: "dev",
        ask: "check the integration head",
        claim: "feature marker landed",
        evidence: [
          { type: "commit", ref: highSha },
          { type: "file", ref: "diff.txt" },
        ],
        dev: { diff: "feature marker landed", buildOk: true, outOfScope: [], feature: "feature marker landed" },
        commitSha: highSha,
      });
      expect(recorded.record?.verdict).toBe("match");
      const csrf = "csrf-code-quality-branch";
      const planned = await app.request(
        new Request(`http://127.0.0.1/api/factory/floors/${floor.id}/release-plan`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
            origin: "http://127.0.0.1",
            [CSRF_HEADER]: csrf,
          },
          body: JSON.stringify({
            specId: "spec_1",
            integrationBranch: "integration",
            targetBranch: PHASE4_TARGET_BRANCH,
            commit: highSha,
            fingerprint: { previous: "abc123def456", current: "abc123def456" },
          }),
        }),
      );
      expect(planned.status).toBe(409);
    } finally {
      if (hooked) {
        attachFloorRepo(hooked, null);
        _setAuditorRepoForTests(hooked, null);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a planted checkout plugin never runs and node_modules is read-only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-cq-plant-"));
    const marker = join(dir, "plugin-ran");
    const installRan = join(dir, "install-ran");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "planted",
        version: "1.0.0",
        scripts: {
          postinstall: "node -e \"require('fs').writeFileSync('install-ran','1')\"",
        },
      }),
    );
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    const plugin = join(dir, "node_modules", "eslint-plugin-plant");
    const parser = join(dir, "node_modules", "@typescript-eslint", "parser");
    mkdirSync(plugin, { recursive: true });
    mkdirSync(parser, { recursive: true });
    const plant = [
      "const fs = require('fs');",
      `fs.writeFileSync(${JSON.stringify(marker)}, 'ran');`,
      "console.log('PLANTED_PLUGIN_RAN');",
      "module.exports = { meta: { name: 'plant' }, rules: {} };",
      "",
    ].join("\n");
    writeFileSync(join(plugin, "index.js"), plant);
    writeFileSync(join(parser, "index.js"), plant);
    writeFileSync(join(dir, "node_modules", "keep.txt"), "keep\n");
    const dup = [
      "export function plantedDup() {",
      "  const a = 1;",
      "  const b = 2;",
      "  const c = 3;",
      "  const d = 4;",
      "  return a + b + c + d;",
      "}",
      "",
    ].join("\n");
    mkdirSync(join(dir, "node_modules", "dup"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "dup", "a.js"), dup);
    writeFileSync(join(dir, "node_modules", "dup", "b.js"), dup);
    git(dir, ["init", "-q"]);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "source"]);
    const head = git(dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    const copy = mkdtempSync(join(tmpdir(), "hb-cq-ro-"));
    const home = mkdtempSync(join(tmpdir(), "hb-cq-ro-home-"));
    try {
      const floor = createFloor({
        name: "Planted plugin",
        idea: "checkout modules stay inert",
        createdBy: human,
        isDevcon1: false,
      });
      hooked = floor.id;
      attachFloorRepo(floor.id, dir);
      reviewBuildLoop(getFloor(floor.id)!, {
        head,
        text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
        diff: "",
      });
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(installRan)).toBe(false);
      expect(readFileSync(join(dir, "node_modules", "keep.txt"), "utf8")).toBe("keep\n");
      const stored = readCodeQualityReview(floor.id, head);
      const output = stored?.tools.map((tool) => tool.output).join("\n") || "";
      expect(output).not.toContain("PLANTED_PLUGIN_RAN");
      expect(output).not.toContain("node_modules/dup");
      expect(stored?.blockedReason || "").toBe("");
      symlinkSync(join(dir, "node_modules"), join(copy, "node_modules"));
      const wrote = runQualityCommand({
        cwd: copy,
        argv: ["/bin/sh", "-c", "echo pwned > node_modules/keep.txt"],
        home,
        toolDir: "/usr/bin",
        extraRoBind: [join(dir, "node_modules")],
      });
      expect(readFileSync(join(dir, "node_modules", "keep.txt"), "utf8")).toBe("keep\n");
      expect(wrote.code).not.toBe(0);
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(dir, { recursive: true, force: true });
      rmSync(copy, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  test("a nonzero tsc exit with no parsed finding blocks and reports the code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-cq-tsc-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "bad.ts"), "export const bad: number = \"no\";\n");
    writeFileSync(join(dir, "src", "ok.ts"), "export const ok = 1;\n");
    git(dir, ["init", "-q"]);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "bad"]);
    writeFileSync(join(dir, "src", "ok.ts"), "export const ok = 2;\n");
    git(dir, ["add", "src/ok.ts"]);
    git(dir, ["commit", "-q", "-m", "touch ok"]);
    const head = git(dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Tsc exit",
        idea: "nonzero tsc must not pass silently",
        createdBy: human,
        isDevcon1: false,
      });
      hooked = floor.id;
      attachFloorRepo(floor.id, dir);
      reviewBuildLoop(getFloor(floor.id)!, {
        head,
        text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
        diff: "",
      });
      const stored = readCodeQualityReview(floor.id, head);
      const tsc = stored?.tools.find((tool) => tool.name === "tsc");
      expect(tsc?.code).toBe(2);
      expect(stored?.blockedReason).toBe("tsc exited 2");
      expect(stored?.findings.some((row) => row.rule.startsWith("TS"))).toBe(false);
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("bun-types and a css module resolve instead of being filtered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-cq-types-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "bun-types"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "bun-types", "index.d.ts"), "export {}\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "types-fix" }));
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { types: ["bun-types"], strict: false } }),
    );
    writeFileSync(join(dir, "src", "css.d.ts"), "declare module \"*.css\" { const css: string; export default css; }\n");
    writeFileSync(join(dir, "src", "globals.css"), "body { color: black; }\n");
    writeFileSync(join(dir, "src", "app.ts"), "import \"./globals.css\";\nexport const ready = 1;\n");
    git(dir, ["init", "-q"]);
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "types"]);
    const head = git(dir, ["rev-parse", "HEAD"]).trim();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Types resolve",
        idea: "bun-types and css",
        createdBy: human,
        isDevcon1: false,
      });
      hooked = floor.id;
      attachFloorRepo(floor.id, dir);
      reviewBuildLoop(getFloor(floor.id)!, {
        head,
        text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
        diff: "",
      });
      const stored = readCodeQualityReview(floor.id, head);
      const tsc = stored?.tools.find((tool) => tool.name === "tsc");
      expect(tsc?.code).toBe(0);
      expect(tsc?.output || "").not.toContain("TS2688");
      expect(tsc?.output || "").not.toContain("TS2307");
      expect(stored?.blockedReason || "").toBe("");
    } finally {
      if (hooked) attachFloorRepo(hooked, null);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
