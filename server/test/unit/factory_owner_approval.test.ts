/** 1.29.82 — owner spec approval requests in the Home Base app. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { _resetOperatorForTests } from "../../src/factory/operator";
import {
  currentOwnerApproval,
  ensureOwnerApprovalRequest,
  _resetOwnerApprovalsForTests,
} from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import { MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { mintMcpToken, revokeMcpToken, saveMcpServer } from "../../src/mcp_server";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";
import { mcpCall } from "../helpers/mcp_debug_fixture";

const dan = { type: "human" as const, id: "dan" };
const owner = { type: "human" as const, id: "homebase" };
const dirs: string[] = [];
const tokens: string[] = [];

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetOwnerApprovalsForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-owner-approval-1!");
  saveMcpServer({ enabled: true, features: { ...MCP_FEATURE_DEFAULTS, factory: true } });
});

afterEach(() => {
  for (const id of tokens.splice(0)) revokeMcpToken(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project() {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-oa-"));
  dirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "owner@example.test"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Owner"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "owner approval\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], { cwd: dir });
  const id = `oa${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  upsertProjectFromInput({ path: dir, id, name: "Owner approval" });
  return id;
}

function headSha(floorId: string): string {
  const floor = getFloor(floorId)!;
  const { floorRepoPath, resolveSpecSha } = require("../../src/factory/spec_review") as typeof import("../../src/factory/spec_review");
  return resolveSpecSha(floorRepoPath(floor), "");
}

function specFloor() {
  const projectId = project();
  const floor = createFactoryFloor({
    projectId,
    title: "Spec floor",
    brief: "Need a spec",
    actor: dan,
    executionMode: "external",
  });
  approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
  const moved = advanceFactoryFloor({ floorId: floor.id, actor: dan });
  expect(moved.status).toBe("advanced");
  expect(getFloor(floor.id)?.stage).toBe("spec1");
  return { floor: getFloor(floor.id)!, projectId };
}

async function ownerCookie(subject = "homebase") {
  return (await auth.issueJwt({ kind: "session", subject })).token;
}

function ownerHeaders(token: string) {
  const csrf = "csrf-owner-approval";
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

describe("owner spec approval requests", () => {
  test("entering spec1 creates a pending owner-approval request the Floor page can show", async () => {
    const { floor, projectId } = specFloor();
    const request = ensureOwnerApprovalRequest(floor);
    expect(request?.status).toBe("pending");
    expect(request?.stage).toBe("spec1");
    expect(request?.projectId).toBe(projectId);
    expect(request?.floorId).toBe(floor.id);

    const token = await ownerCookie();
    const view = await call(`/api/factory/floors/${floor.id}`, "GET", {
      authorization: `Bearer ${token}`,
    });
    expect(view.status).toBe(200);
    const body = (await view.json()) as { ownerApproval?: { id: string; status: string } };
    expect(body.ownerApproval?.id).toBe(request!.id);
    expect(body.ownerApproval?.status).toBe("pending");

    const listed = await call("/api/factory/owner-approvals?status=pending", "GET", {
      authorization: `Bearer ${token}`,
    });
    expect(listed.status).toBe(200);
    const rows = ((await listed.json()) as { requests: Array<{ id: string }> }).requests;
    expect(rows.some((row) => row.id === request!.id)).toBe(true);
  });

  test("the owner can approve with a note; the ledger records who, when, stage, project, request, decision, and note", async () => {
    const { floor, projectId } = specFloor();
    const request = ensureOwnerApprovalRequest(floor)!;
    const token = await ownerCookie();
    const before = getFloor(floor.id)!.stage;
    const res = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      note: "Spec looks complete",
      sha: headSha(floor.id),
    });
    expect(res.status).toBe(200);
    const decided = (await res.json()) as { request: { status: string; note?: string }; idempotent: boolean };
    expect(decided.request.status).toBe("approved");
    expect(decided.request.note).toBe("Spec looks complete");
    expect(decided.idempotent).toBe(false);

    const entry = readEntries(floor.id).filter((e) => e.kind === "owner_approval").at(-1)!;
    expect(entry.actor).toMatchObject({ type: "human", id: "homebase" });
    expect(entry.stage).toBe("spec1");
    expect(entry.data).toMatchObject({
      who: "homebase",
      stage: "spec1",
      project: projectId,
      requestId: request.id,
      decision: "approve",
      note: "Spec looks complete",
    });
    expect(typeof (entry.data as { when?: number }).when).toBe("number");
    expect(getFloor(floor.id)!.stage).toBe(before);
  });

  test("approving twice does not double-advance or write a second approval", async () => {
    const { floor } = specFloor();
    const request = ensureOwnerApprovalRequest(floor)!;
    const token = await ownerCookie();
    const sha = headSha(floor.id);
    const first = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      sha,
    });
    expect(first.status).toBe(200);
    const stageAfterFirst = getFloor(floor.id)!.stage;
    const approvals = () => readEntries(floor.id).filter((e) => e.kind === "owner_approval" && (e.data as { decision?: string }).decision === "approve");
    expect(approvals()).toHaveLength(1);

    const second = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
      note: "again",
      sha,
    });
    expect(second.status).toBe(200);
    const body = (await second.json()) as { idempotent: boolean; advanced: boolean };
    expect(body.idempotent).toBe(true);
    expect(body.advanced).toBe(false);
    expect(getFloor(floor.id)!.stage).toBe(stageAfterFirst);
    expect(approvals()).toHaveLength(1);
    expect(readEntries(floor.id).filter((e) => e.kind === "signoff" && (e.data as { role?: string }).role === "spec")).toHaveLength(1);
  });

  test("the owner can reject with a note; the Floor stays on spec1 and the ledger records the rejection", async () => {
    const { floor, projectId } = specFloor();
    const request = ensureOwnerApprovalRequest(floor)!;
    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "reject",
      note: "Acceptance criteria are vague",
      sha: headSha(floor.id),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { request: { status: string } }).request.status).toBe("rejected");
    expect(getFloor(floor.id)!.stage).toBe("spec1");
    expect(currentOwnerApproval(floor.id)?.status).toBe("rejected");
    const entry = readEntries(floor.id).filter((e) => e.kind === "owner_approval").at(-1)!;
    expect(entry.data).toMatchObject({
      who: "homebase",
      project: projectId,
      requestId: request.id,
      decision: "reject",
      note: "Acceptance criteria are vague",
    });
  });

  test("MCP tokens and non-owner sessions cannot decide; MCP can read the request status", async () => {
    const { floor } = specFloor();
    const request = ensureOwnerApprovalRequest(floor)!;
    const minted = mintMcpToken("owner-approval-reader");
    tokens.push(minted.id);

    const mcpDecide = await call(
      `/api/factory/owner-approvals/${request.id}/decide`,
      "POST",
      { authorization: `Bearer ${minted.token}`, origin: "http://127.0.0.1" },
      { decision: "approve" },
    );
    expect(mcpDecide.status).toBe(403);
    expect(currentOwnerApproval(floor.id)?.status).toBe("pending");

    const other = await ownerCookie("dan");
    const otherDecide = await call(
      `/api/factory/owner-approvals/${request.id}/decide`,
      "POST",
      ownerHeaders(other),
      { decision: "approve", sha: headSha(floor.id) },
    );
    expect(otherDecide.status).toBe(403);

    const state = await mcpCall(minted.token, "homebase_factory_floor_state", { floorId: floor.id });
    expect(state.isError).toBe(false);
    const payload = JSON.parse(state.text) as { ownerApproval?: { id: string; status: string } };
    expect(payload.ownerApproval?.id).toBe(request.id);
    expect(payload.ownerApproval?.status).toBe("pending");
  });

  test("approval uses the existing spec gate path", async () => {
    const { floor } = specFloor();
    const request = ensureOwnerApprovalRequest(floor)!;
    const token = await ownerCookie();
    expect((await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), { decision: "approve", sha: headSha(floor.id) })).status).toBe(200);
    const signoff = readEntries(floor.id).find((e) => e.kind === "signoff" && (e.data as { role?: string }).role === "spec");
    expect(signoff?.data).toMatchObject({ role: "spec", danGate: true });
    expect(signoff?.actor).toMatchObject({ type: "human", id: "homebase" });
    void owner;
  });
});
