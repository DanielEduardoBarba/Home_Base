/** 1.29.84 — owner spec approval is pinned to the spec-gate commit. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor } from "../../src/factory/lifecycle";
import { submitStageEvidence, _resetOperatorForTests } from "../../src/factory/operator";
import {
  currentOwnerApproval,
  ensureOwnerApprovalRequest,
  _forgetOwnerApprovalShaForTests,
  _resetOwnerApprovalsForTests,
} from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const dan = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const SPEC_GATE = "# Spec at the gate commit\n\nBuild the pinned lamp.\n";
const SPEC_HEAD = "# Spec after HEAD moved\n\nBuild a different lamp.\n";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetOwnerApprovalsForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-1-29-84-sha-1!");
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
  }).trim();
}

function specFloor() {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-sha-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "owner@example.test"]);
  git(dir, ["config", "user.name", "Owner"]);
  mkdirSync(join(dir, "docs", "factory"), { recursive: true });
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_GATE);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec gate"]);
  const gateSha = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  const projectId = `sha${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  upsertProjectFromInput({ path: dir, id: projectId, name: "Spec SHA" });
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
  return { dir, floor: getFloor(floor.id)!, request, gateSha };
}

async function ownerCookie() {
  return (await auth.issueJwt({ kind: "session", subject: "homebase" })).token;
}

function ownerHeaders(token: string) {
  const csrf = "csrf-spec-sha";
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

describe("1.29.84 pinned spec SHA", () => {
  test("a new request records the spec commit SHA", async () => {
    const { request, gateSha } = specFloor();
    expect(request.commitSha).toBe(gateSha);
    expect(request.specPath).toBe("docs/factory/spec.md");
    expect(String(request.commitSha || "")).toMatch(/^[0-9a-f]{40}$/);
  });

  test("a legacy record without SHA resolves to the floor spec-gate commit, not HEAD", async () => {
    const { dir, floor, request, gateSha } = specFloor();
    submitStageEvidence({
      floorId: floor.id,
      actor: dan,
      repo: dir,
      branch: "main",
      commitSha: gateSha,
      testResults: "pass 1",
    });
    _forgetOwnerApprovalShaForTests(request.id);
    writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_HEAD);
    git(dir, ["add", "docs/factory/spec.md"]);
    git(dir, ["commit", "-m", "head moved"]);
    const head = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
    expect(head).not.toBe(gateSha);

    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}`, "GET", {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { spec: string; sha: string; shaSource: string };
    expect(body.sha).toBe(gateSha);
    expect(body.sha).not.toBe(head);
    expect(body.spec).toBe(SPEC_GATE);
    expect(body.shaSource).toBe("spec_gate");
  });

  test("a legacy record with nothing recorded falls back to HEAD with shaSource workspace_head", async () => {
    const { request, gateSha } = specFloor();
    _forgetOwnerApprovalShaForTests(request.id);
    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}`, "GET", {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { spec: string; sha: string; shaSource: string };
    expect(body.sha).toBe(gateSha);
    expect(body.shaSource).toBe("workspace_head");
    expect(body.spec).toBe(SPEC_GATE);
  });

  test("decide with a mismatched sha returns 409 and leaves the spec gate unsigned", async () => {
    const { floor, request, gateSha } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { detail?: { code?: string } | string };
    const code = typeof body.detail === "object" ? body.detail?.code : "";
    expect(code).toBe("spec_changed");
    expect(currentOwnerApproval(floor.id)?.status).toBe("pending");
    expect(
      readEntries(floor.id).some((e) => e.kind === "signoff" && (e.data as { role?: string }).role === "spec"),
    ).toBe(false);
    expect(gateSha).toMatch(/^[0-9a-f]{40}$/);
  });

  test("decide with the matching sha signs the gate and the ledger row includes the sha", async () => {
    const { floor, request, gateSha } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha: gateSha,
    });
    expect(res.status).toBe(200);
    expect(
      readEntries(floor.id).some((e) => e.kind === "signoff" && (e.data as { role?: string }).role === "spec"),
    ).toBe(true);
    const entry = readEntries(floor.id).filter((e) => e.kind === "owner_approval").at(-1)!;
    expect(entry.data).toMatchObject({ decision: "approve", sha: gateSha });
  });
});
