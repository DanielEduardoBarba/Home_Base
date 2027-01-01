/** 1.29.79 — owner-only setup steps gated by MCP debug access, through /mcp. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { listActivity } from "../../src/activity_audit";
import * as creds from "../../src/expo_credentials";
import { addFactoryBot, getFloorAuditor } from "../../src/factory/bots";
import { getFloor } from "../../src/factory/floors";
import { readEntries } from "../../src/factory/ledger";
import { advanceFactoryFloor, approveDanGate, hasDanSignoff } from "../../src/factory/lifecycle";
import { registerFloorVerifier } from "../../src/factory/operator";
import { buildHomebaseTools, buildMcpTools } from "../../src/homebase_tools";
import { clearToggle, installOwner, readToggle, setToggle } from "../helpers/mcp_debug_fixture";
import {
  STORE, cleanupFloors, dan, evidenceArgs, humanFloor, itemStatus, mint, ok, operatorFloor,
  project, readStoreFile, refused, registerItem, resetFloors, stageArgs,
} from "../helpers/mcp_floor_fixture";

const REG = "homebase_factory_verifier_register";
const SPEC = "homebase_factory_spec_approve";
const CREDS = "homebase_expo_credentials_set";
const ALLOW = "homebase_expo_submit_allow_set";
const ATTEST = "homebase_factory_item_attest";
const EVIDENCE = "homebase_factory_item_evidence";
const OFF = /MCP debug access is off/;
const EXPO = "debugfixture-expo-value-123";
const P8 = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAoIBAQ\n-----END PRIVATE KEY-----";
const CRED_ARGS = { expoToken: EXPO, ascKeyId: "KEYID12345", ascIssuerId: "issuer-id-value", ascP8: P8 };

let restore: () => void;
const expoRoot = mkdtempSync(join(tmpdir(), "hb-dbg-expo-"));
const prevEnv = { t: process.env.HOMEBASE_EXPO_TEST, d: process.env.HOMEBASE_EXPO_DIR };

beforeAll(() => {
  restore = installOwner();
  process.env.HOMEBASE_EXPO_TEST = "1";
  process.env.HOMEBASE_EXPO_DIR = join(expoRoot, "expo");
});
afterAll(() => {
  restore();
  for (const [k, v] of [["HOMEBASE_EXPO_TEST", prevEnv.t], ["HOMEBASE_EXPO_DIR", prevEnv.d]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(expoRoot, { recursive: true, force: true });
});
beforeEach(() => {
  clearToggle();
  resetFloors();
  creds.clearExpoCredentialFilesForTests();
});
afterEach(() => {
  clearToggle();
  cleanupFloors();
  creds.clearExpoCredentialFilesForTests();
});

async function turnOn() {
  expect((await setToggle(true)).status).toBe(200);
}

function specFloor() {
  const f = humanFloor();
  approveDanGate({ floorId: f.floorId, gate: "brief", actor: dan });
  advanceFactoryFloor({ floorId: f.floorId, actor: dan });
  expect(getFloor(f.floorId)!.stage).toBe("spec1");
  return f;
}

function expoProject() {
  const p = project("expo");
  writeFileSync(join(p.dir, "eas.json"), "{}\n");
  return p.projectId;
}

async function expectAudit(actorId: string, action: string, target: string, result = "ok") {
  const row = (await readToggle()).audit!.find((a) => a.action === action && a.actorId === actorId);
  expect(row, action).toBeDefined();
  expect(row!.result).toBe(result);
  expect(String(row!.target)).toContain(target);
  expect(Number.isNaN(Date.parse(String(row!.timestamp)))).toBe(false);
  const logged = listActivity({ source: "mcp", limit: 50 }).events.find(
    (e) => e.kind === "mcp_debug_access_action" && e.detail?.action === action && e.actor === actorId,
  );
  expect(logged?.detail?.result).toBe(result);
}

describe("MCP debug access Settings guard", () => {
  test("setMcpDebugAccess refuses inside a real MCP request context", async () => {
    const { setMcpDebugAccess } = await import("../../src/mcp_debug_access");
    const { mcpRequestContext } = await import("../../src/mcp_context");
    await mcpRequestContext.run({ actorId: "mcp-guard", actorLabel: "mcp" }, () => {
      expect(() => setMcpDebugAccess({ enabled: true, changedBy: "homebase" })).toThrow(
        /MCP debug access can be changed only in Settings/,
      );
    });
    expect((await setToggle(true)).status).toBe(200);
    expect((await readToggle()).enabled).toBe(true);
  });
});

describe("MCP debug access off", () => {
  test("QA and Auditor registration is refused", async () => {
    const { floorId } = humanFloor();
    const who = mint("off");
    const qa = await addFactoryBot(getFloor(floorId)!, "qa_tester", { name: "QA" });
    for (const botId of [qa.id, getFloorAuditor(floorId)!.id]) {
      await refused(who, REG, { floorId, botId }, OFF);
    }
    expect(readStoreFile().verifiers).toHaveLength(0);
  });

  test("spec approval is refused", async () => {
    const { floorId } = specFloor();
    await refused(mint("off"), SPEC, { floorId }, OFF);
    expect(hasDanSignoff(floorId, "spec")).toBe(false);
  });

  test("credential and submit setting writes are refused", async () => {
    const who = mint("off");
    const projectId = expoProject();
    await refused(who, CREDS, CRED_ARGS, OFF);
    await refused(who, ALLOW, { projectId, allowed: true }, OFF);
    expect(creds.expoCredentialSavedFlags()).toEqual({ expoSaved: false, appleSaved: false });
    expect(creds.mcpSubmitAllowed(projectId)).toBe(false);
  });
});

describe("MCP debug access on", () => {
  test("registers itself and another token as QA or Auditor, audited", async () => {
    await turnOn();
    const { floorId, sha } = humanFloor();
    const who = mint("qa-self");
    const other = mint("auditor-other");
    const self = await ok(who, REG, { floorId, role: "qa_tester" });
    expect(self.verifier).toMatchObject({ tokenId: who.id, role: "qa_tester", registeredBy: { type: "system", id: who.id } });
    await expectAudit(who.id, "factory.verifier.register", `${floorId} verifier ${who.id}`);
    const second = await ok(other, REG, { floorId, role: "auditor" });
    expect(second.verifier).toMatchObject({ tokenId: other.id, role: "auditor" });
    await expectAudit(other.id, "factory.verifier.register", `verifier ${other.id}`);

    const producer = mint("producer");
    await registerItem(producer, floorId, "A1");
    await ok(producer, EVIDENCE, evidenceArgs(floorId, "A1", sha));
    expect((await ok(who, ATTEST, { floorId, itemId: "A1" })).item.status).toBe("verified");
  }, 30_000);

  test("approves the spec gate only, audited", async () => {
    await turnOn();
    const { floorId, projectId, sha } = specFloor();
    const who = mint("spec");
    await refused(who, SPEC, { floorId }, /spec_sha_required|spec sha required|sha/i);
    expect(hasDanSignoff(floorId, "spec")).toBe(false);
    await refused(who, SPEC, { floorId, sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, /spec_changed|spec changed/);
    expect(hasDanSignoff(floorId, "spec")).toBe(false);
    expect(await ok(who, SPEC, { floorId, sha })).toMatchObject({ ok: true, gate: "spec" });
    expect(hasDanSignoff(floorId, "spec")).toBe(true);
    const entry = readEntries(floorId).filter((e) => e.kind === "signoff").at(-1)!;
    expect(entry.actor).toMatchObject({ type: "system", id: who.id });
    await expectAudit(who.id, "factory.spec.approve", floorId);
    await refused(who, SPEC, { floorId, sha }, /already approved/);
    await expectAudit(who.id, "factory.spec.approve", floorId, "error");
    expect(() => approveDanGate({ floorId, gate: "usage", actor: { type: "system", id: who.id } })).toThrow(/human session/);
    await ok(who, "homebase_factory_stage_evidence", stageArgs(floorId, projectId, sha));
    expect((await ok(who, "homebase_factory_floor_advance", { floorId })).to).toBe("spec2");
  }, 30_000);

  test("saves Expo and ASC credentials and the submit setting, audited without secrets", async () => {
    await turnOn();
    const who = mint("expo");
    const projectId = expoProject();
    const saved = await ok(who, CREDS, CRED_ARGS);
    expect(saved).toMatchObject({ ok: true, expoSaved: true, appleSaved: true });
    await expectAudit(who.id, "expo.credentials.set", "expoToken, appleAsc");
    await ok(who, ALLOW, { projectId, allowed: true });
    expect(creds.mcpSubmitAllowed(projectId)).toBe(true);
    await expectAudit(who.id, "expo.submit_allow.set", projectId);
    const seen = JSON.stringify([saved, await readToggle(), listActivity({ limit: 100 }).events]);
    for (const secret of [EXPO, "KEYID12345", "issuer-id-value", "MIIBVgIBADAN"]) expect(seen).not.toContain(secret);
  });

  test("handlers re-check the gate and stay off the chat surface", async () => {
    await turnOn();
    const { floorId } = specFloor();
    const held = buildMcpTools();
    expect(held[SPEC]).toBeDefined();
    const chat = buildHomebaseTools("p", false, {}, "cursor");
    for (const name of [REG, SPEC, CREDS, ALLOW]) expect(chat[name]).toBeUndefined();
    await expect(Promise.resolve(held[SPEC]!.execute({ floorId }))).rejects.toThrow(/MCP principal required/);
    const who = mint("held");
    expect(() => registerFloorVerifier({ floorId, tokenId: who.id, botId: "x", actor: { type: "system", id: who.id } })).toThrow(/human session/);
    expect((await setToggle(false)).status).toBe(200);
    await refused(who, SPEC, { floorId }, OFF);
    const { mcpRequestContext } = await import("../../src/mcp_context");
    await expect(
      mcpRequestContext.run({ actorId: who.id, actorLabel: "held" }, async () => held[SPEC]!.execute({ floorId })),
    ).rejects.toThrow(OFF);
  }, 30_000);
});

describe("PR 19 guards with MCP debug access on", () => {
  test("a self-registered QA token cannot verify its own items or evidence", async () => {
    await turnOn();
    const { floorId, sha } = humanFloor();
    const producer = mint("self-producer");
    const submitter = mint("self-submitter");
    await ok(producer, REG, { floorId, role: "qa_tester" });
    await ok(submitter, REG, { floorId, role: "auditor" });
    await registerItem(producer, floorId, "S1");
    await ok(submitter, EVIDENCE, evidenceArgs(floorId, "S1", sha));
    for (const who of [producer, submitter]) {
      await refused(who, ATTEST, { floorId, itemId: "S1" }, /producer cannot verify its own claim/);
    }
    expect(itemStatus(floorId, "S1")).toBe("open");
  }, 30_000);

  test("the operator token cannot attest", async () => {
    await turnOn();
    const operator = mint("driver");
    const { floorId, sha } = await operatorFloor(operator);
    await refused(operator, REG, { floorId, role: "qa_tester" }, /operator token cannot be registered/);
    await expectAudit(operator.id, "factory.verifier.register", floorId, "error");
    const other = mint("other");
    await registerItem(other, floorId, "O1");
    await ok(other, EVIDENCE, evidenceArgs(floorId, "O1", sha));
    const qa = await addFactoryBot(getFloor(floorId)!, "qa_tester", { name: "QA" });
    const store = readStoreFile();
    store.verifiers.push({
      floorId, tokenId: operator.id, botId: qa.id, role: "qa_tester",
      registeredBy: { type: "system", id: operator.id }, registeredAt: Date.now(),
    });
    writeFileSync(STORE, JSON.stringify(store), { mode: 0o600 });
    await refused(operator, ATTEST, { floorId, itemId: "O1" }, /operator principal/);
    expect(itemStatus(floorId, "O1")).toBe("open");
  }, 30_000);
});
