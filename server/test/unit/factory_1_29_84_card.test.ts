/** 1.29.84 — every spec-gate signing path requires the shown SHA. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import { listPending, resolveApproval } from "../../src/approvals";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { ROOT, upsertProjectFromInput } from "../../src/config";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { readEntries, _resetLedgerForTests } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor, hasDanSignoff } from "../../src/factory/lifecycle";
import { _resetOperatorForTests } from "../../src/factory/operator";
import {
  applySpecApprovalCardDecision,
  currentOwnerApproval,
  ensureOwnerApprovalRequest,
  requestSpecApprovalCard,
  _resetOwnerApprovalsForTests,
} from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const dan = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const WRONG = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetOwnerApprovalsForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-1-29-84-card-1!");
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
  const dir = mkdtempSync(join(parent, "hb-card-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "owner@example.test"]);
  git(dir, ["config", "user.name", "Owner"]);
  mkdirSync(join(dir, "docs", "factory"), { recursive: true });
  writeFileSync(join(dir, "docs", "factory", "spec.md"), "# Spec\n\nPinned.\n");
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec gate"]);
  const gateSha = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  const projectId = `card${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  upsertProjectFromInput({ path: dir, id: projectId, name: "Spec card" });
  const floor = createFactoryFloor({
    projectId,
    title: "Card floor",
    brief: "Need a spec",
    actor: dan,
    executionMode: "external",
  });
  approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
  advanceFactoryFloor({ floorId: floor.id, actor: dan });
  const request = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
  return { floor: getFloor(floor.id)!, request, gateSha };
}

async function ownerCookie() {
  return (await auth.issueJwt({ kind: "session", subject: "homebase" })).token;
}

function ownerHeaders(token: string) {
  const csrf = "csrf-spec-card";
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

function specUnsigned(floorId: string) {
  expect(hasDanSignoff(floorId, "spec")).toBe(false);
  expect(currentOwnerApproval(floorId)?.status).not.toBe("approved");
}

describe("1.29.84 spec gate SHA on every signing path", () => {
  test("applySpecApprovalCardDecision with no sha returns 409 and leaves the gate unsigned", () => {
    const { floor, request } = specFloor();
    expect(() => applySpecApprovalCardDecision(floor.id, request.id, true, "", undefined)).toThrow(/spec sha required/);
    specUnsigned(floor.id);
  });

  test("applySpecApprovalCardDecision with the wrong sha returns 409 spec_changed and leaves the gate unsigned", () => {
    const { floor, request } = specFloor();
    try {
      applySpecApprovalCardDecision(floor.id, request.id, true, "", WRONG);
      throw new Error("expected spec_changed");
    } catch (err) {
      const detail = (err as { detail?: { code?: string } }).detail;
      expect(detail?.code).toBe("spec_changed");
    }
    specUnsigned(floor.id);
  });

  test("applySpecApprovalCardDecision with the matching sha signs the gate and the ledger records the sha", () => {
    const { floor, request, gateSha } = specFloor();
    applySpecApprovalCardDecision(floor.id, request.id, true, "", gateSha);
    expect(hasDanSignoff(floor.id, "spec")).toBe(true);
    const entry = readEntries(floor.id).filter((e) => e.kind === "owner_approval").at(-1)!;
    expect(entry.data).toMatchObject({ decision: "approve", sha: gateSha });
  });

  test("cursor approval card decide without sha returns 409 and leaves the gate unsigned", async () => {
    const { floor } = specFloor();
    const card = requestSpecApprovalCard({ floorId: floor.id });
    const token = await ownerCookie();
    const res = await call(`/api/cursor/approvals/${card.approvalId}/decide`, "POST", ownerHeaders(token), {
      allow: true,
    });
    expect(res.status).toBe(409);
    expect(codeOf((await res.json()) as { detail?: { code?: string } })).toBe("spec_sha_required");
    specUnsigned(floor.id);
    expect(listPending().some((row) => row.id === card.approvalId)).toBe(true);
  });

  test("cursor approval card decide with the wrong sha returns 409 spec_changed", async () => {
    const { floor } = specFloor();
    const card = requestSpecApprovalCard({ floorId: floor.id });
    const token = await ownerCookie();
    const res = await call(`/api/cursor/approvals/${card.approvalId}/decide`, "POST", ownerHeaders(token), {
      allow: true,
      sha: WRONG,
    });
    expect(res.status).toBe(409);
    expect(codeOf((await res.json()) as { detail?: { code?: string } })).toBe("spec_changed");
    specUnsigned(floor.id);
  });

  test("chat approve without sha does not sign the spec gate", () => {
    const { floor } = specFloor();
    const card = requestSpecApprovalCard({ floorId: floor.id });
    const resolved = resolveApproval(card.approvalId, true);
    expect(resolved.ok).toBe(false);
    expect(resolved.ok === false && resolved.error).toBe("spec_sha_required");
    specUnsigned(floor.id);
    expect(listPending().some((row) => row.id === card.approvalId)).toBe(true);
  });

  test("owner-approvals decide without sha returns 409 spec_sha_required", async () => {
    const { floor, request } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/owner-approvals/${request.id}/decide`, "POST", ownerHeaders(token), {
      decision: "approve",
    });
    expect(res.status).toBe(409);
    expect(codeOf((await res.json()) as { detail?: { code?: string } })).toBe("spec_sha_required");
    specUnsigned(floor.id);
  });

  test("legacy dan-gates spec without sha returns 409 and leaves the gate unsigned", async () => {
    const { floor } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/floors/${floor.id}/dan-gates/spec`, "POST", ownerHeaders(token), {});
    expect(res.status).toBe(409);
    expect(codeOf((await res.json()) as { detail?: { code?: string } })).toBe("spec_sha_required");
    specUnsigned(floor.id);
  });

  test("legacy dan-gates spec with the wrong sha returns 409 spec_changed", async () => {
    const { floor } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/floors/${floor.id}/dan-gates/spec`, "POST", ownerHeaders(token), { sha: WRONG });
    expect(res.status).toBe(409);
    expect(codeOf((await res.json()) as { detail?: { code?: string } })).toBe("spec_changed");
    specUnsigned(floor.id);
  });

  test("legacy dan-gates spec with the matching sha signs the gate", async () => {
    const { floor, gateSha } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/floors/${floor.id}/dan-gates/spec`, "POST", ownerHeaders(token), { sha: gateSha });
    expect(res.status).toBe(200);
    expect(hasDanSignoff(floor.id, "spec")).toBe(true);
  });

  test("signoffs with role spec without sha returns 409 and leaves the gate unsigned", async () => {
    const { floor } = specFloor();
    const token = await ownerCookie();
    const res = await call(`/api/factory/floors/${floor.id}/signoffs`, "POST", ownerHeaders(token), { role: "spec" });
    expect(res.status).toBe(409);
    expect(codeOf((await res.json()) as { detail?: { code?: string } })).toBe("spec_sha_required");
    specUnsigned(floor.id);
  });

  test("debug MCP spec approve without sha is refused and the gate stays unsigned", async () => {
    const { floor } = specFloor();
    const { setMcpDebugAccess } = await import("../../src/mcp_debug_access");
    const { mcpRequestContext } = await import("../../src/mcp_context");
    setMcpDebugAccess({ enabled: true, changedBy: "homebase" });
    const tools = (await import("../../src/mcp_debug_tools")).MCP_DEBUG_TOOLS;
    const specApprove = tools.homebase_factory_spec_approve;
    expect(specApprove).toBeDefined();
    let code = "";
    try {
      await mcpRequestContext.run({ actorId: "debug-spec", actorLabel: "debug" }, () =>
        specApprove!.def.execute({ floorId: floor.id }),
      );
    } catch (err) {
      const detail = (err as { detail?: { code?: string } }).detail;
      code = String(detail?.code || "");
    }
    setMcpDebugAccess({ enabled: false, changedBy: "homebase" });
    expect(code).toBe("spec_sha_required");
    specUnsigned(floor.id);
  });

  test("debug MCP spec approve with the wrong sha returns spec_changed", async () => {
    const { floor } = specFloor();
    const { setMcpDebugAccess } = await import("../../src/mcp_debug_access");
    const { mcpRequestContext } = await import("../../src/mcp_context");
    setMcpDebugAccess({ enabled: true, changedBy: "homebase" });
    const tools = (await import("../../src/mcp_debug_tools")).MCP_DEBUG_TOOLS;
    const specApprove = tools.homebase_factory_spec_approve;
    expect(specApprove).toBeDefined();
    let code = "";
    try {
      await mcpRequestContext.run({ actorId: "debug-spec", actorLabel: "debug" }, () =>
        specApprove!.def.execute({ floorId: floor.id, sha: WRONG }),
      );
    } catch (err) {
      const detail = (err as { detail?: { code?: string } }).detail;
      code = String(detail?.code || "");
    }
    setMcpDebugAccess({ enabled: false, changedBy: "homebase" });
    expect(code).toBe("spec_changed");
    specUnsigned(floor.id);
  });

  test("debug MCP spec approve with the matching sha signs the gate", async () => {
    const { floor, gateSha } = specFloor();
    const { setMcpDebugAccess } = await import("../../src/mcp_debug_access");
    const { mcpRequestContext } = await import("../../src/mcp_context");
    setMcpDebugAccess({ enabled: true, changedBy: "homebase" });
    const tools = (await import("../../src/mcp_debug_tools")).MCP_DEBUG_TOOLS;
    const specApprove = tools.homebase_factory_spec_approve;
    expect(specApprove).toBeDefined();
    const out = await mcpRequestContext.run({ actorId: "debug-spec", actorLabel: "debug" }, () =>
      specApprove!.def.execute({ floorId: floor.id, sha: gateSha }),
    );
    setMcpDebugAccess({ enabled: false, changedBy: "homebase" });
    expect(String(out)).toContain("spec");
    expect(hasDanSignoff(floor.id, "spec")).toBe(true);
  });
});
