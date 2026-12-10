/**
 * Code Quality scans a git archive inside the sandbox.
 * The scan runs when the claim is recorded. The live stage gate is the sign-off route.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { verifiedFactoryBotFromCredential } from "../../src/factory/bot_actor";
import { getFloorAuditor, runFloorManagerStub } from "../../src/factory/bots";
import {
  _setCodeQualityRepoForTests,
  _setCodeQualityToolsForTests,
  changedLinesInDiff,
  readCodeQualityReview,
  runQualityCommand,
} from "../../src/factory/code_quality";
import { createFloor, getFloor, _replaceFloorRecord, type FloorStage } from "../../src/factory/floors";
import { readEntries } from "../../src/factory/ledger";
import { getProgress } from "../../src/factory/progress";
import { recordAuditorClaim } from "../../src/factory/auditor";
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

function signoff(token: string, floorId: string, stage: string) {
  const csrf = "csrf-code-quality-signoff";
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
      _setCodeQualityRepoForTests(floor.id, repo.dir);
      stage(floor.id, "build");

      const missing = runFloorManagerStub(floor.id, "status").gate;
      expect(missing.allowed).toBe(false);
      expect(missing.reason).toContain("no code quality review");
      expect(missing.missing).toContain("code_quality");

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

      for (const name of ["build", "qa", "release"] as const) {
        stage(floor.id, name);
        const blocked = runFloorManagerStub(floor.id, "status").gate;
        expect(blocked.allowed).toBe(false);
        expect(blocked.reason).toContain("High");
      }

      const clean = JSON.stringify({ verdict: "CLEAN", findings: [] });
      await claim(floor.id, repo.head, clean, repo.diff);
      stage(floor.id, "build");
      expect(runFloorManagerStub(floor.id, "status").gate.allowed).toBe(true);

      writeFileSync(join(repo.dir, "src", "note.ts"), "export const note = 1;\n");
      git(repo.dir, ["add", "src/note.ts"]);
      git(repo.dir, ["commit", "-q", "-m", "move the head"]);
      const moved = runFloorManagerStub(floor.id, "status").gate;
      expect(moved.allowed).toBe(false);
      expect(moved.reason).toContain("different head");
    } finally {
      if (hooked) _setCodeQualityRepoForTests(hooked, null);
      _setCodeQualityToolsForTests(null);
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

  test("a missing tool and a timeout fail closed through the claim path", async () => {
    const prevRuntime = process.env.HB_BOT_RUNTIME;
    const prevAllow = process.env.HB_ALLOW_STUB_RUNTIME;
    process.env.HB_BOT_RUNTIME = "stub";
    process.env.HB_ALLOW_STUB_RUNTIME = "1";
    const repo = fixture();
    let hooked = "";
    try {
      const floor = createFloor({
        name: "Fail closed quality",
        idea: "missing and timeout",
        createdBy: human,
        isDevcon1: false,
      });
      applySettingsPatch(floor.id, { auditorEnabled: true, codeQualityModel: "composer-2" }, { actor: human });
      hooked = floor.id;
      _setCodeQualityRepoForTests(floor.id, repo.dir);
      stage(floor.id, "build");
      _setCodeQualityToolsForTests({ binRoot: "/no/such/cq-bins" });
      const clean = JSON.stringify({ verdict: "CLEAN", findings: [] });
      await claim(floor.id, repo.head, clean, repo.diff);
      const missing = readCodeQualityReview(floor.id);
      expect(missing?.model).toBe("composer-2");
      expect(missing?.blockedReason).toContain("not installed");
      expect(readEntries(floor.id).some((row) => String(row.evidenceNote || "").includes("running on Auto"))).toBe(false);
      expect(runFloorManagerStub(floor.id, "status").gate.allowed).toBe(false);
      expect(runFloorManagerStub(floor.id, "status").gate.reason).toContain("not installed");

      _setCodeQualityToolsForTests({ timeoutMs: 400, argv: { tsc: ["/bin/sleep", "30"] } });
      await claim(floor.id, repo.head, clean, repo.diff);
      const timed = readCodeQualityReview(floor.id);
      expect(timed?.blockedReason).toContain("timed out");
      expect(timed?.tools[0]?.timedOut).toBe(true);
      expect(runFloorManagerStub(floor.id, "status").gate.allowed).toBe(false);
    } finally {
      if (hooked) _setCodeQualityRepoForTests(hooked, null);
      _setCodeQualityToolsForTests(null);
      rmSync(repo.dir, { recursive: true, force: true });
      if (prevRuntime === undefined) delete process.env.HB_BOT_RUNTIME;
      else process.env.HB_BOT_RUNTIME = prevRuntime;
      if (prevAllow === undefined) delete process.env.HB_ALLOW_STUB_RUNTIME;
      else process.env.HB_ALLOW_STUB_RUNTIME = prevAllow;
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
    const node = existsSync("/exec-daemon/node") ? "/exec-daemon/node" : "node";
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
      _setCodeQualityRepoForTests(floor.id, repo.dir);

      const blocked = await signoff(session.token, floor.id, "build");
      expect(blocked.status).toBe(409);
      expect(await blocked.text()).toMatch(/code quality review/);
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
        const ok = await signoff(session.token, floor.id, stage);
        expect(ok.status).toBe(200);
      }
      const progress = getProgress(floor.id);
      expect(progress.stages.find((row) => row.stage === "build")?.status).toBe("done");
      expect(progress.stages.find((row) => row.stage === "qa")?.status).toBe("done");
      expect(progress.stages.find((row) => row.stage === "release")?.status).toBe("done");
    } finally {
      if (hooked) _setCodeQualityRepoForTests(hooked, null);
      rmSync(repo.dir, { recursive: true, force: true });
    }
  }, 60_000);
});
