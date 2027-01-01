/** 1.29.88 — factory git reads work when the workspace repo has a different owner (safe.directory). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { ROOT, deleteProject, upsertProjectFromInput } from "../../src/config";
import { gitSpawnEnv } from "../../src/git";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor, hasDanSignoff } from "../../src/factory/lifecycle";
import {
  floorRefWarnings,
  submitStageEvidence,
  _resetOperatorForTests,
} from "../../src/factory/operator";
import {
  currentOwnerApproval,
  ensureOwnerApprovalRequest,
  _resetOwnerApprovalsForTests,
} from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import { readSpecMdAtSha, resolveSpecSha } from "../../src/factory/spec_review";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const SPEC = "# MonoFone spec\n\nfixture\n";
const SPEC_HEAD = "# Spec after HEAD moved\n\nBuild a different lamp.\n";
const dan = { type: "human" as const, id: "dan" };

function sh(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "0", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

describe("1.29.88 factory git safe.directory", () => {
  let repo = "";
  let head = "";
  const prior = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "hb-1-29-88-"));
    sh(repo, ["init", "-q"]);
    mkdirSync(join(repo, "docs", "factory"), { recursive: true });
    writeFileSync(join(repo, "docs", "factory", "spec.md"), SPEC);
    sh(repo, ["add", "docs/factory/spec.md"]);
    sh(repo, ["-c", "user.email=qa@test", "-c", "user.name=qa", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "spec"]);
    head = sh(repo, ["rev-parse", "HEAD"]);
    // Git treats the repo as owned by another user, like homebased (root) reading a seat user's workspace.
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  });

  afterEach(() => {
    if (prior === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
    else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = prior;
    rmSync(repo, { recursive: true, force: true });
  });

  test("the simulated foreign owner really fails plain git", () => {
    const r = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", env: { ...process.env } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("dubious ownership");
  });

  test("gitSpawnEnv carries safe.directory=*", () => {
    const env = gitSpawnEnv({ PATH: process.env.PATH });
    const n = Number(env.GIT_CONFIG_COUNT);
    const pairs = Array.from({ length: n }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);
    expect(pairs).toContainEqual(["safe.directory", "*"]);
  });

  test("spec review resolves HEAD and reads spec.md in a foreign-owned repo", () => {
    expect(resolveSpecSha(repo, "")).toBe(head);
    expect(resolveSpecSha(repo, head.slice(0, 7))).toBe(head);
    expect(readSpecMdAtSha(repo, head)).toBe(SPEC);
  });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "0", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

const dirs: string[] = [];
const projects: string[] = [];
const priorOwner = process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;

function restoreOwnerEnv() {
  if (priorOwner === undefined) delete process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER;
  else process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = priorOwner;
}

function specFloor() {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-1-29-88-floor-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "owner@example.test"]);
  git(dir, ["config", "user.name", "Owner"]);
  mkdirSync(join(dir, "docs", "factory"), { recursive: true });
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec gate"]);
  const gateSha = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const projectId = `s88${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  projects.push(projectId);
  upsertProjectFromInput({ path: dir, id: projectId, name: "Spec 88" });
  const floor = createFactoryFloor({
    projectId,
    title: "SHA floor",
    brief: "Need a spec",
    actor: dan,
    executionMode: "external",
  });
  approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
  advanceFactoryFloor({ floorId: floor.id, actor: dan });
  const request = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
  return { dir, floor: getFloor(floor.id)!, request, gateSha, projectId, branch };
}

function moveHead(dir: string): string {
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_HEAD);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "head moved"]);
  return git(dir, ["rev-parse", "HEAD"]).toLowerCase();
}

async function ownerCookie() {
  return (await auth.issueJwt({ kind: "session", subject: "homebase" })).token;
}

function ownerHeaders(token: string) {
  const csrf = "csrf-spec-88";
  return {
    "content-type": "application/json",
    cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
    origin: "http://127.0.0.1",
    [CSRF_HEADER]: csrf,
  };
}

function call(path: string, method: string, headers: Record<string, string>, body?: unknown) {
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

function codeOf(body: { detail?: { code?: string } | string }): string {
  return typeof body.detail === "object" ? String(body.detail?.code || "") : "";
}

describe("1.29.88 owner review and operator git on a foreign-owned floor repo", () => {
  beforeEach(() => {
    _resetFloorsForTests();
    _resetLedgerForTests();
    _resetClaimsForTests();
    _resetProgressForTests();
    _resetOperatorForTests();
    _resetBotsStoreForTests();
    _resetOwnerApprovalsForTests();
    _setFactoryInstanceForTests(false);
    if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-1-29-88-1!");
  });

  afterEach(() => {
    restoreOwnerEnv();
    for (const id of projects.splice(0)) deleteProject(id);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("opening owner spec review returns 200 with the exact spec.md bytes and pinned SHA", async () => {
    const { request, gateSha } = specFloor();
    expect(request.commitSha).toBe(gateSha);
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";

    const token = await ownerCookie();
    const review = await call(`/api/factory/owner-approvals/${request.id}`, "GET", {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1",
    });
    expect(review.status).toBe(200);
    const body = (await review.json()) as { sha: string; spec: string; specPath: string };
    expect(body.sha).toBe(gateSha);
    expect(body.spec).toBe(SPEC);
    expect(body.specPath).toBe("docs/factory/spec.md");
  });

  test("approve with the shown SHA signs the gate; a different valid SHA returns 409 spec_changed", async () => {
    const { dir, floor, request, gateSha } = specFloor();
    const otherSha = moveHead(dir);
    expect(otherSha).not.toBe(gateSha);
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";

    const token = await ownerCookie();
    const review = await call(`/api/factory/owner-approvals/${request.id}`, "GET", {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1",
    });
    expect(review.status).toBe(200);
    const shown = ((await review.json()) as { sha: string }).sha;
    expect(shown).toBe(gateSha);

    const mismatch = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha: otherSha,
    });
    expect(mismatch.status).toBe(409);
    expect(codeOf((await mismatch.json()) as { detail?: { code?: string } })).toBe("spec_changed");
    expect(hasDanSignoff(floor.id, "spec")).toBe(false);
    expect(currentOwnerApproval(floor.id)?.status).toBe("pending");

    const ok = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha: shown,
    });
    expect(ok.status).toBe(200);
    expect(hasDanSignoff(floor.id, "spec")).toBe(true);
  });

  test("operator commit check and branch listing succeed on a foreign-owned repo", () => {
    const { dir, floor, gateSha, branch, projectId } = specFloor();
    process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";

    const submitted = submitStageEvidence({
      floorId: floor.id,
      actor: dan,
      repo: dir,
      branch,
      commitSha: gateSha,
      testResults: "pass 1",
    });
    expect(submitted.evidence.commitSha).toBe(gateSha);

    const missing = floorRefWarnings(getFloor(floor.id)!, { branch: "feature/missing-88", repo: projectId });
    expect(missing.some((w) => /feature\/missing-88/.test(w) && /not in the workspace/.test(w))).toBe(true);

    const known = floorRefWarnings(getFloor(floor.id)!, { branch, repo: projectId });
    expect(known.some((w) => w.includes(branch) && /not in the workspace/.test(w))).toBe(false);
  });
});
