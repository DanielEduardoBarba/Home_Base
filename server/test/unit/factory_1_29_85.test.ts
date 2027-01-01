/** 1.29.85 — spec pin logging, ledger-only SHA fallback, rejected SHA stays put. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import * as consoleLog from "../../src/console_log";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { appendEntry, _resetLedgerForTests } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor } from "../../src/factory/lifecycle";
import { submitStageEvidence, _resetOperatorForTests } from "../../src/factory/operator";
import {
  currentOwnerApproval,
  decideOwnerApproval,
  ensureOwnerApprovalRequest,
  pinOwnerApprovalSpecCommit,
  _forgetOwnerApprovalShaForTests,
  _resetOwnerApprovalsForTests,
} from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import * as specReview from "../../src/factory/spec_review";
import { listNotifications } from "../../src/notifications";
import { listTrace } from "../../src/trace";

const dan = { type: "human" as const, id: "dan" };
const owner = { type: "human" as const, id: "homebase" };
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
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-1-29-85-1!");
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
  const dir = mkdtempSync(join(parent, "hb-1-29-85-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "owner@example.test"]);
  git(dir, ["config", "user.name", "Owner"]);
  mkdirSync(join(dir, "docs", "factory"), { recursive: true });
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_GATE);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec gate"]);
  const gateSha = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  const projectId = `s85${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  upsertProjectFromInput({ path: dir, id: projectId, name: "Spec 85" });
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

function moveHead(dir: string): string {
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_HEAD);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "head moved"]);
  return git(dir, ["rev-parse", "HEAD"]).toLowerCase();
}

async function ownerCookie() {
  return (await auth.issueJwt({ kind: "session", subject: "homebase" })).token;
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

describe("1.29.85 spec pin and SHA history", () => {
  test("pinSpecCommit logs floorId and requestId when capture fails", () => {
    const { floor, request } = specFloor();
    _forgetOwnerApprovalShaForTests(request.id);
    const logged: string[] = [];
    const log = spyOn(consoleLog, "logError").mockImplementation((msg: string) => {
      logged.push(msg);
    });
    const capture = spyOn(specReview, "captureSpecCommit").mockImplementation(() => {
      throw new Error("capture exploded");
    });
    try {
      const again = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
      expect(again.id).toBe(request.id);
      expect(again.commitSha).toBeUndefined();
    } finally {
      capture.mockRestore();
      log.mockRestore();
    }
    const joined = logged.join("\n");
    expect(joined).toContain(floor.id);
    expect(joined).toContain(request.id);
    expect(joined).toMatch(/pin spec commit failed/);
    expect(listTrace(50).items.some((line) => line.message.includes(floor.id) && line.message.includes(request.id))).toBe(
      true,
    );
    const note = listNotifications({ limit: 50 }).items.find(
      (row) =>
        String(row.body || "").includes(floor.id) &&
        String(row.body || "").includes(request.id) &&
        String(row.title || "").toLowerCase().includes("spec pin"),
    );
    expect(note).toBeDefined();
    expect(note!.level).toBe("warn");
    expect(note!.category).toBe("factory");
    expect(note!.meta).toMatchObject({ floorId: floor.id, requestId: request.id });
  });

  test("captureSpecCommit logs floorId and requestId when the workspace repo is missing", () => {
    const { floor, request } = specFloor();
    const logged: string[] = [];
    const log = spyOn(consoleLog, "logError").mockImplementation((msg: string) => {
      logged.push(msg);
    });
    const repo = spyOn(specReview, "floorRepoPath").mockImplementation(() => {
      throw new Error("floor has no workspace repo");
    });
    try {
      expect(specReview.captureSpecCommit(floor, request.id)).toBeNull();
    } finally {
      repo.mockRestore();
      log.mockRestore();
    }
    const joined = logged.join("\n");
    expect(joined).toContain(floor.id);
    expect(joined).toContain(request.id);
    expect(joined).toMatch(/capture spec commit failed/);
  });

  test("a legacy request with no stored SHA and no stage evidence resolves from the spec1 ledger commit", async () => {
    const { dir, floor, request, gateSha } = specFloor();
    appendEntry({
      floorId: floor.id,
      kind: "note",
      actor: dan,
      evidence: [{ type: "commit", ref: gateSha }],
      evidenceNote: "spec1 ledger commit",
      stage: "spec1",
      data: { commitSha: gateSha, action: "spec_commit" },
      source: "human",
    });
    _forgetOwnerApprovalShaForTests(request.id);
    const head = moveHead(dir);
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

  test("a rejected spec1 record keeps the SHA it was rejected against after pin and backfill", async () => {
    const { dir, floor, request, gateSha } = specFloor();
    expect(request.commitSha).toBe(gateSha);
    await decideOwnerApproval({
      requestId: request.id,
      decision: "reject",
      sha: gateSha,
      actor: owner,
    });
    expect(currentOwnerApproval(floor.id)?.status).toBe("rejected");
    expect(currentOwnerApproval(floor.id)?.commitSha).toBe(gateSha);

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
    pinOwnerApprovalSpecCommit(floor.id, head);
    ensureOwnerApprovalRequest(getFloor(floor.id)!);

    const kept = currentOwnerApproval(floor.id)!;
    expect(kept.id).toBe(request.id);
    expect(kept.status).toBe("rejected");
    expect(kept.commitSha).toBe(gateSha);
    expect(kept.commitSha).not.toBe(head);

    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}`, "GET", {
      authorization: `Bearer ${token}`,
      origin: "http://127.0.0.1",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sha: string; request: { commitSha?: string; status: string } };
    expect(body.request.status).toBe("rejected");
    expect(body.sha).toBe(gateSha);
    expect(body.sha).not.toBe(head);
    expect(body.request.commitSha).toBe(gateSha);
  });

  test("a pending request with no stored SHA still gets pinned", () => {
    const { floor, request, gateSha } = specFloor();
    _forgetOwnerApprovalShaForTests(request.id);
    expect(currentOwnerApproval(floor.id)?.commitSha).toBeUndefined();
    const pinned = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
    expect(pinned.status).toBe("pending");
    expect(pinned.commitSha).toBe(gateSha);
  });

  test("a pending request with a stored SHA keeps it when new spec-gate evidence arrives", () => {
    const { dir, floor, request, gateSha } = specFloor();
    expect(request.status).toBe("pending");
    expect(request.commitSha).toBe(gateSha);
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
    pinOwnerApprovalSpecCommit(floor.id, head);
    const kept = currentOwnerApproval(floor.id)!;
    expect(kept.id).toBe(request.id);
    expect(kept.status).toBe("pending");
    expect(kept.commitSha).toBe(gateSha);
    expect(kept.commitSha).not.toBe(head);
  });
});
