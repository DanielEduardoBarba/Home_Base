/** 1.29.87 — review reads keep a stored SHA; pin failures log once and notify. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import * as consoleLog from "../../src/console_log";
import { ROOT, deleteProject, upsertProjectFromInput } from "../../src/config";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor, hasDanSignoff } from "../../src/factory/lifecycle";
import { submitStageEvidence, _resetOperatorForTests } from "../../src/factory/operator";
import {
  currentOwnerApproval,
  ensureOwnerApprovalRequest,
  _forgetOwnerApprovalShaForTests,
  _resetOwnerApprovalsForTests,
} from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import * as specReview from "../../src/factory/spec_review";
import * as notifications from "../../src/notifications";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const dan = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const projects: string[] = [];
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
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-1-29-87-1!");
});

afterEach(() => {
  for (const id of projects.splice(0)) deleteProject(id);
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
  const dir = mkdtempSync(join(parent, "hb-1-29-87-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "owner@example.test"]);
  git(dir, ["config", "user.name", "Owner"]);
  mkdirSync(join(dir, "docs", "factory"), { recursive: true });
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_GATE);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec gate"]);
  const gateSha = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  const projectId = `s87${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  projects.push(projectId);
  upsertProjectFromInput({ path: dir, id: projectId, name: "Spec 87" });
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
  return { dir, floor: getFloor(floor.id)!, request, gateSha, projectId };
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
  const csrf = "csrf-spec-87";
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

describe("1.29.87 approval SHA and pin logging", () => {
  test("opening review keeps a pending workspace_head SHA after a later spec-gate commit", async () => {
    const { dir, floor, request, gateSha } = specFloor();
    expect(request.status).toBe("pending");
    expect(request.commitSha).toBe(gateSha);
    expect(request.shaSource).toBe("workspace_head");

    const head = moveHead(dir);
    expect(head).not.toBe(gateSha);
    submitStageEvidence({
      floorId: floor.id,
      actor: dan,
      repo: dir,
      branch: "main",
      commitSha: head,
      testResults: "pass 2",
    });

    const token = await ownerCookie();
    const review = await call(`/api/factory/owner-approvals/${request.id}`, "GET", {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1",
    });
    expect(review.status).toBe(200);
    const body = (await review.json()) as {
      sha: string;
      shaSource: string;
      spec: string;
      request: { commitSha?: string; shaSource?: string };
    };
    expect(body.sha).toBe(gateSha);
    expect(body.sha).not.toBe(head);
    expect(body.shaSource).toBe("workspace_head");
    expect(body.spec).toBe(SPEC_GATE);
    expect(body.request.commitSha).toBe(gateSha);
    expect(currentOwnerApproval(floor.id)?.commitSha).toBe(gateSha);
    expect(currentOwnerApproval(floor.id)?.shaSource).toBe("workspace_head");

    const mismatch = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha: head,
    });
    expect(mismatch.status).toBe(409);
    expect(codeOf((await mismatch.json()) as { detail?: { code?: string } })).toBe("spec_changed");
    expect(hasDanSignoff(floor.id, "spec")).toBe(false);
    expect(currentOwnerApproval(floor.id)?.status).toBe("pending");

    const ok = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha: gateSha,
    });
    expect(ok.status).toBe(200);
    expect(hasDanSignoff(floor.id, "spec")).toBe(true);
  });

  test("a failed captureSpecCommit logs once when pinSpecCommit runs", () => {
    const { floor, request, projectId } = specFloor();
    _forgetOwnerApprovalShaForTests(request.id);
    deleteProject(projectId);
    const logged: string[] = [];
    const log = spyOn(consoleLog, "logError").mockImplementation((msg: string) => {
      logged.push(String(msg));
    });
    try {
      const again = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
      expect(again.commitSha).toBeUndefined();
    } finally {
      log.mockRestore();
    }
    const hits = logged.filter(
      (msg) => msg.includes(floor.id) && msg.includes(request.id) && /capture spec commit failed|pin spec commit failed/.test(msg),
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/capture spec commit failed/);
  });

  test("pin notify failure is logged and does not block the request", () => {
    const { floor, request } = specFloor();
    _forgetOwnerApprovalShaForTests(request.id);
    const logged: string[] = [];
    const log = spyOn(consoleLog, "logError").mockImplementation((msg: string) => {
      logged.push(String(msg));
    });
    const capture = spyOn(specReview, "captureSpecCommit").mockImplementation(() => {
      throw new Error("capture exploded");
    });
    const notify = spyOn(notifications, "pushNotification").mockImplementation(() => {
      throw new Error("notify down");
    });
    try {
      const again = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
      expect(again.id).toBe(request.id);
      expect(again.status).toBe("pending");
    } finally {
      notify.mockRestore();
      capture.mockRestore();
      log.mockRestore();
    }
    expect(logged.some((msg) => msg.includes(floor.id) && msg.includes(request.id) && /notify failed/.test(msg))).toBe(
      true,
    );
  });
});
