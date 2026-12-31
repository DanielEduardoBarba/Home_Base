/**
 * 1.29.78 — Factory Floor producer identity, operator-token exclusion,
 * failed-evidence detection, and fail-closed attestation writes.
 * MCP calls go through /mcp with minted tokens.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../../src/app";
import * as auth from "../../src/auth";
import { _resetBotsStoreForTests } from "../../src/bots";
import { ROOT, RUNTIME_DIR, upsertProjectFromInput } from "../../src/config";
import { _resetCursorJobsForTests } from "../../src/cursor_jobs";
import { addFactoryBot, getFloorAuditor } from "../../src/factory/bots";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { getFloor, _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { createFactoryFloor } from "../../src/factory/lifecycle";
import { operatorSnapshot, _resetOperatorForTests } from "../../src/factory/operator";
import { getProgress, _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { loadMcpServer, mintMcpToken, revokeMcpToken, saveMcpServer } from "../../src/mcp_server";
import { CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE } from "../../src/session_cookie";

const dan = { type: "human" as const, id: "dan" };
const STORE = () => join(RUNTIME_DIR, "factory_operator.json");
const STORE_TMP = () => `${STORE()}.${process.pid}.tmp`;
const dirs: string[] = [];
const tokens: string[] = [];
let seq = 0;
let prevMcp: ReturnType<typeof loadMcpServer>;

type Token = { id: string; token: string };

function mint(label: string): Token {
  const minted = mintMcpToken(label);
  tokens.push(minted.id);
  return { id: minted.id, token: minted.token };
}

async function mcp(who: Token, name: string, args: Record<string, unknown>) {
  const res = await app.request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${who.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = String(body.result?.content?.[0]?.text || "");
  expect(text).not.toBe("");
  return { isError: body.result?.isError === true, data: JSON.parse(text) as Record<string, any> };
}

async function ok(who: Token, name: string, args: Record<string, unknown>) {
  const out = await mcp(who, name, args);
  expect(out.isError, JSON.stringify(out.data)).toBe(false);
  return out.data;
}

async function registerVerifier(floorId: string, tokenId: string, botId: string) {
  const session = await auth.issueJwt({ kind: "session", subject: "dan" });
  const csrf = "csrf-op-identity";
  return app.request(
    new Request(`http://127.0.0.1/api/factory/floors/${floorId}/verifier`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${session.token}; ${CSRF_COOKIE}=${csrf}`,
        origin: "http://127.0.0.1",
        [CSRF_HEADER]: csrf,
      },
      body: JSON.stringify({ tokenId, botId }),
    }),
  );
}

function readStoreFile() {
  return JSON.parse(readFileSync(STORE(), "utf8")) as { verifiers: Array<Record<string, unknown>> };
}

function project() {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-opid-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "readme.txt"), "base\n");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: dir });
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  const projectId = `opid${++seq}`;
  upsertProjectFromInput({ path: dir, id: projectId, name: "Identity" });
  return { projectId, sha };
}

function humanFloor() {
  const { projectId, sha } = project();
  const floor = createFactoryFloor({
    projectId,
    title: `Identity ${projectId}`,
    brief: "identity",
    actor: dan,
    executionMode: "external",
  });
  applySettingsPatch(floor.id, { qaAttestedVerify: true }, { actor: dan });
  return { floorId: floor.id, projectId, sha };
}

async function operatorFloor(operator: Token) {
  const { projectId, sha } = project();
  const created = await ok(operator, "homebase_factory_floor_create", {
    projectId,
    title: `Operator ${projectId}`,
    brief: "operator",
    executionMode: "external",
  });
  const floorId = String(created.floor.id);
  applySettingsPatch(floorId, { qaAttestedVerify: true }, { actor: dan });
  return { floorId, projectId, sha };
}

function registerItem(who: Token, floorId: string, id: string) {
  return ok(who, "homebase_factory_items_register", {
    floorId,
    producerId: "someone-else",
    items: [{ id, label: id, weight: 1, producerBotId: "someone-else" }],
  });
}

function evidence(who: Token, floorId: string, itemId: string, sha: string, logExcerpt = "pass 1") {
  return mcp(who, "homebase_factory_item_evidence", {
    floorId,
    itemId,
    commitSha: sha,
    testName: "boots.test.ts",
    logExcerpt,
    artifactLink: "https://example.test/item.log",
    submittedBy: "someone-else",
  });
}

function attest(who: Token, floorId: string, itemId: string) {
  return mcp(who, "homebase_factory_item_attest", { floorId, itemId });
}

function status(floorId: string, itemId: string) {
  return getProgress(floorId).items.find((i) => i.id === itemId)?.status;
}

async function qaVerifier(floorId: string) {
  const bot = await addFactoryBot(getFloor(floorId)!, "qa_tester", { name: "Floor QA" });
  const qa = mint("qa");
  expect((await registerVerifier(floorId, qa.id, bot.id)).status).toBe(200);
  return { qa, bot };
}

beforeEach(() => {
  rmSync(STORE_TMP(), { recursive: true, force: true });
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  _setFactoryInstanceForTests(false);
  prevMcp = loadMcpServer();
  saveMcpServer({ enabled: true, features: { factory: true } });
  if (!auth.passwordIsSet()) auth.bootstrapPassword("Factory-op-identity-1!");
});

afterEach(() => {
  rmSync(STORE_TMP(), { recursive: true, force: true });
  for (const id of tokens.splice(0)) revokeMcpToken(id);
  saveMcpServer({ enabled: prevMcp.enabled, features: prevMcp.features });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Factory Floor producer identity", () => {
  test("(a) a QA token cannot attest an item it registered and evidenced", async () => {
    const { floorId, sha } = humanFloor();
    const { qa } = await qaVerifier(floorId);
    const registered = await registerItem(qa, floorId, "C1");
    const submitted = await evidence(qa, floorId, "C1", sha);
    expect(submitted.isError).toBe(false);
    const out = await attest(qa, floorId, "C1");
    expect(out.isError).toBe(true);
    expect(String(out.data.error)).toMatch(/producer cannot verify its own claim/);
    expect(status(floorId, "C1")).toBe("open");
    expect(registered.items[0].producerBotId).toBe(qa.id);
    expect(submitted.data.evidence.submittedBy.id).toBe(qa.id);
  }, 20_000);

  test("(a2) the item producer and the evidence submitter are each refused on their own", async () => {
    const { floorId, sha } = humanFloor();
    const first = await qaVerifier(floorId);
    const auditor = getFloorAuditor(floorId)!;
    const second = mint("auditor");
    expect((await registerVerifier(floorId, second.id, auditor.id)).status).toBe(200);
    await registerItem(first.qa, floorId, "C2");
    expect((await evidence(second, floorId, "C2", sha)).isError).toBe(false);
    for (const who of [first.qa, second]) {
      const out = await attest(who, floorId, "C2");
      expect(out.isError).toBe(true);
      expect(String(out.data.error)).toMatch(/producer cannot verify its own claim/);
    }
    expect(status(floorId, "C2")).toBe("open");
  }, 20_000);
});

describe("Factory Floor operator token", () => {
  test("(b) the operator token cannot be registered as QA or Auditor", async () => {
    const operator = mint("driver");
    const { floorId } = await operatorFloor(operator);
    const qa = await addFactoryBot(getFloor(floorId)!, "qa_tester", { name: "Floor QA" });
    const auditor = getFloorAuditor(floorId)!;
    for (const botId of [qa.id, auditor.id]) {
      const res = await registerVerifier(floorId, operator.id, botId);
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/operator token/);
    }
    expect(readStoreFile().verifiers.some((v) => v.tokenId === operator.id)).toBe(false);
  }, 20_000);

  test("(c) the operator token cannot attest even with a pre-seeded registration", async () => {
    const operator = mint("driver");
    const { floorId, sha } = await operatorFloor(operator);
    const other = mint("other");
    await registerItem(other, floorId, "E1");
    expect((await evidence(other, floorId, "E1", sha)).isError).toBe(false);
    const qa = await addFactoryBot(getFloor(floorId)!, "qa_tester", { name: "Floor QA" });
    const store = readStoreFile();
    store.verifiers.push({
      floorId,
      tokenId: operator.id,
      botId: qa.id,
      role: "qa_tester",
      registeredBy: dan,
      registeredAt: Date.now(),
    });
    writeFileSync(STORE(), JSON.stringify(store), { mode: 0o600 });
    const out = await attest(operator, floorId, "E1");
    expect(out.isError).toBe(true);
    expect(String(out.data.error)).toMatch(/operator principal/);
    expect(status(floorId, "E1")).toBe("open");
  }, 20_000);
});

describe("Factory Floor failed evidence", () => {
  test("non-zero failures, non-zero exit codes, TAP not ok, and unsuccessful are refused", async () => {
    const { floorId, projectId, sha } = humanFloor();
    const operator = mint("driver");
    await registerItem(operator, floorId, "F1");
    for (const text of [
      "failures: 2",
      "failures=1",
      '{"failures": 3}',
      "2 failures",
      "exit code 1",
      "exit code: 2",
      "exit_code=-1",
      "ok 1 - boots\nnot ok 2 - calls",
      "run was unsuccessful",
    ]) {
      const item = await evidence(operator, floorId, "F1", sha, text);
      expect(item.isError, text).toBe(true);
      expect(String(item.data.error)).toMatch(/marked failed/);
      const stage = await mcp(operator, "homebase_factory_stage_evidence", {
        floorId,
        repo: projectId,
        branch: "main",
        commitSha: sha,
        testResults: text,
      });
      expect(stage.isError, text).toBe(true);
      expect(String(stage.data.error)).toMatch(/marked failed/);
    }
    expect(operatorSnapshot(floorId).itemEvidence).toHaveLength(0);
    expect(operatorSnapshot(floorId).stageEvidence).toHaveLength(0);
  }, 20_000);

  test("zero failures and exit code 0 are accepted", async () => {
    const { floorId, projectId, sha } = humanFloor();
    const operator = mint("driver");
    await registerItem(operator, floorId, "P1");
    for (const text of ["failures: 0", "exit code 0", "0 failures", '{"failures": 0}', "ok 1 - boots"]) {
      const item = await evidence(operator, floorId, "P1", sha, text);
      expect(item.isError, text).toBe(false);
      await ok(operator, "homebase_factory_stage_evidence", {
        floorId,
        repo: projectId,
        branch: "main",
        commitSha: sha,
        testResults: text,
      });
    }
  }, 20_000);
});

describe("Factory Floor attestation write", () => {
  test("a failed attestation write leaves the item unverified", async () => {
    const { floorId, sha } = humanFloor();
    const operator = mint("driver");
    await registerItem(operator, floorId, "W1");
    expect((await evidence(operator, floorId, "W1", sha)).isError).toBe(false);
    const { qa } = await qaVerifier(floorId);
    mkdirSync(STORE_TMP());
    const out = await attest(qa, floorId, "W1");
    rmSync(STORE_TMP(), { recursive: true, force: true });
    expect(out.isError).toBe(true);
    expect(status(floorId, "W1")).toBe("open");
    expect(operatorSnapshot(floorId).attestations).toHaveLength(0);
    const retry = await ok(qa, "homebase_factory_item_attest", { floorId, itemId: "W1" });
    expect(retry.item.status).toBe("verified");
  }, 20_000);
});
