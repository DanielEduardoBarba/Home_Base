/** 1.29.84 UI — owner spec review reads spec.md at the requested SHA. */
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
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, createFactoryFloor } from "../../src/factory/lifecycle";
import { _resetOperatorForTests } from "../../src/factory/operator";
import { ensureOwnerApprovalRequest, _resetOwnerApprovalsForTests } from "../../src/factory/owner_approval";
import { _resetProgressForTests } from "../../src/factory/progress";
import { MCP_FEATURE_DEFAULTS } from "../../src/homebase_tools";
import { mintMcpToken, revokeMcpToken, saveMcpServer } from "../../src/mcp_server";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const dan = { type: "human" as const, id: "dan" };
const dirs: string[] = [];
const tokens: string[] = [];
const SPEC_V1 = "# Spec at first commit\n\nBuild a lamp.\n";
const SPEC_V2 = "# Spec at second commit\n\nBuild a brighter lamp.\n<script>alert(1)</script>\n";

beforeEach(() => {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetOwnerApprovalsForTests();
  _setFactoryInstanceForTests(false);
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-1-29-84-ui-1!");
  saveMcpServer({ enabled: true, features: { ...MCP_FEATURE_DEFAULTS, factory: true } });
});

afterEach(() => {
  for (const id of tokens.splice(0)) revokeMcpToken(id);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const run = () =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  try {
    return run();
  } catch {
    return run();
  }
}

function projectWithSpec(): { projectId: string; dir: string; sha1: string; sha2: string } {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-ui-"));
  dirs.push(dir);
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "owner@example.test"]);
  git(dir, ["config", "user.name", "Owner"]);
  mkdirSync(join(dir, "docs", "factory"), { recursive: true });
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_V1);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec v1"]);
  const sha1 = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  writeFileSync(join(dir, "docs", "factory", "spec.md"), SPEC_V2);
  git(dir, ["add", "docs/factory/spec.md"]);
  git(dir, ["commit", "-m", "spec v2"]);
  const sha2 = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
  const projectId = `ui${Date.now().toString(36)}${Math.random().toString(16).slice(2, 8)}`;
  upsertProjectFromInput({ path: dir, id: projectId, name: "Spec review" });
  return { projectId, dir, sha1, sha2 };
}

function specFloor() {
  const repo = projectWithSpec();
  const floor = createFactoryFloor({
    projectId: repo.projectId,
    title: "Spec floor",
    brief: "Need a spec",
    actor: dan,
    executionMode: "external",
  });
  approveDanGate({ floorId: floor.id, gate: "brief", actor: dan });
  const moved = advanceFactoryFloor({ floorId: floor.id, actor: dan });
  expect(moved.status).toBe("advanced");
  expect(getFloor(floor.id)?.stage).toBe("spec1");
  const request = ensureOwnerApprovalRequest(getFloor(floor.id)!)!;
  return { ...repo, floor: getFloor(floor.id)!, request };
}

async function ownerCookie() {
  return (await auth.issueJwt({ kind: "session", subject: "homebase" })).token;
}

function sessionHeaders(token: string, extra?: Record<string, string>) {
  return {
    authorization: `Bearer ${token}`,
    origin: "http://127.0.0.1",
    ...(extra || {}),
  };
}

function call(path: string, headers?: Record<string, string>) {
  return app.request(
    new Request(`http://127.0.0.1${path}`, {
      method: "GET",
      headers: { ...(headers || {}) },
    }),
  );
}

describe("1.29.84 owner-approval spec detail", () => {
  test("returns spec.md at the requested SHA byte-for-byte plus stage, floor id, and requester", async () => {
    const { request, floor, sha1, sha2 } = specFloor();
    const token = await ownerCookie();
    const first = await call(
      `/api/factory/owner-approvals/${request.id}?sha=${sha1}`,
      sessionHeaders(token),
    );
    expect(first.status).toBe(200);
    const body1 = (await first.json()) as {
      spec: string;
      sha: string;
      stage: string;
      floorId: string;
      requester: string;
      specPath: string;
    };
    expect(body1.spec).toBe(SPEC_V1);
    expect(body1.sha).toBe(sha1);
    expect(body1.stage).toBe("spec1");
    expect(body1.floorId).toBe(floor.id);
    expect(body1.requester.length).toBeGreaterThan(0);
    expect(body1.specPath).toBe("docs/factory/spec.md");

    const second = await call(
      `/api/factory/owner-approvals/${request.id}?sha=${sha2}`,
      sessionHeaders(token),
    );
    expect(second.status).toBe(200);
    const body2 = (await second.json()) as { spec: string; sha: string };
    expect(body2.spec).toBe(SPEC_V2);
    expect(body2.sha).toBe(sha2);
    expect(body2.spec).not.toBe(SPEC_V1);
  }, 20_000);

  test("an unknown SHA or missing spec.md returns an error and never an empty spec", async () => {
    const { request, dir } = specFloor();
    const token = await ownerCookie();
    const unknown = await call(
      `/api/factory/owner-approvals/${request.id}?sha=${"ab".repeat(20)}`,
      sessionHeaders(token),
    );
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    const unknownBody = (await unknown.json()) as { spec?: string };
    expect(unknownBody.spec).toBeUndefined();

    git(dir, ["rm", "docs/factory/spec.md"]);
    git(dir, ["commit", "-m", "drop spec"]);
    const missingSha = git(dir, ["rev-parse", "HEAD"]).toLowerCase();
    const missing = await call(
      `/api/factory/owner-approvals/${request.id}?sha=${missingSha}`,
      sessionHeaders(token),
    );
    expect(missing.status).toBeGreaterThanOrEqual(400);
    const missingBody = (await missing.json()) as { spec?: string };
    expect(missingBody.spec).toBeUndefined();
  }, 20_000);

  test("refuses no session, MCP token, foreign Origin, bad SHA, and path traversal", async () => {
    const { request, sha2 } = specFloor();
    const token = await ownerCookie();
    const path = `/api/factory/owner-approvals/${request.id}?sha=${sha2}`;

    const noSession = await call(path, { origin: "http://127.0.0.1" });
    expect(noSession.status).toBe(401);

    const minted = mintMcpToken("spec-review-mcp");
    tokens.push(minted.id);
    const mcp = await call(path, {
      authorization: `Bearer ${minted.token}`,
      origin: "http://127.0.0.1",
    });
    expect(mcp.status).toBe(403);

    const foreign = await call(path, {
      authorization: `Bearer ${token}`,
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);

    const badSha = await call(
      `/api/factory/owner-approvals/${request.id}?sha=not-a-sha`,
      sessionHeaders(token),
    );
    expect(badSha.status).toBeGreaterThanOrEqual(400);
    expect(((await badSha.json()) as { spec?: string }).spec).toBeUndefined();

    const traversalSha = await call(
      `/api/factory/owner-approvals/${request.id}?sha=${encodeURIComponent("HEAD:../../etc/passwd")}`,
      sessionHeaders(token),
    );
    expect(traversalSha.status).toBeGreaterThanOrEqual(400);
    expect(((await traversalSha.json()) as { spec?: string }).spec).toBeUndefined();

    const traversalPath = await call(
      `/api/factory/owner-approvals/${request.id}?sha=${sha2}&path=${encodeURIComponent("../../etc/passwd")}`,
      sessionHeaders(token),
    );
    expect(traversalPath.status).toBeGreaterThanOrEqual(400);
    expect(((await traversalPath.json()) as { spec?: string }).spec).toBeUndefined();
  }, 20_000);

  test("a cookie session with matching Origin can read the spec", async () => {
    const { request, sha1 } = specFloor();
    const token = await ownerCookie();
    const csrf = "csrf-spec-review";
    const res = await app.request(
      new Request(`http://127.0.0.1/api/factory/owner-approvals/${request.id}?sha=${sha1}`, {
        method: "GET",
        headers: {
          cookie: `${SESSION_COOKIE}=${token}; ${CSRF_COOKIE}=${csrf}`,
          origin: "http://127.0.0.1",
          [CSRF_HEADER]: csrf,
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { spec: string }).spec).toBe(SPEC_V1);
  }, 20_000);
});
